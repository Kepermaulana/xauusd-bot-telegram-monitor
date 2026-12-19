import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  CTraderMarketDataProvider,
  CTraderWebSocketLike,
  resolveCTraderGoldSymbol,
} from '../src/providers/CTraderMarketDataProvider.js';
import { createMarketDataProvider } from '../src/providers/createMarketDataProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

class MockCTraderSocket implements CTraderWebSocketLike {
  public readyState = 0;
  public onopen: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onclose: ((event: unknown) => void) | null = null;
  public sentFrames: Array<{ clientMsgId?: string; payloadType: number; payload?: Record<string, unknown> }> = [];

  private readonly onRequest: (
    frame: { clientMsgId?: string; payloadType: number; payload?: Record<string, unknown> },
    socket: MockCTraderSocket
  ) => void;

  constructor(
    onRequest: (
      frame: { clientMsgId?: string; payloadType: number; payload?: Record<string, unknown> },
      socket: MockCTraderSocket
    ) => void
  ) {
    this.onRequest = onRequest;
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  public send(data: string): void {
    const parsed = JSON.parse(data) as {
      clientMsgId?: string;
      payloadType: number;
      payload?: Record<string, unknown>;
    };
    this.sentFrames.push(parsed);
    queueMicrotask(() => this.onRequest(parsed, this));
  }

  public emitServerMessage(msg: Record<string, unknown>): void {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }

  public close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

describe('cTrader Open API Provider', () => {
  it('resolves gold symbol variants including XAU/USD while skipping disabled symbols', () => {
    expect(
      resolveCTraderGoldSymbol('XAUUSD', [
        { symbolId: 1, symbolName: 'EURUSD', enabled: true },
        { symbolId: 2, symbolName: 'XAUUSD', enabled: false },
        { symbolId: 3, symbolName: 'XAU/USD', enabled: true },
      ])
    ).toEqual({ symbolId: 3, symbolName: 'XAU/USD', enabled: true });

    expect(
      resolveCTraderGoldSymbol('XAUUSD', [
        { symbolId: 10, symbolName: 'GOLD', enabled: true },
      ])
    ).toEqual({ symbolId: 10, symbolName: 'GOLD', enabled: true });

    expect(() =>
      resolveCTraderGoldSymbol('XAUUSD', [{ symbolId: 1, symbolName: 'EURUSD', enabled: true }])
    ).toThrow(/tidak ditemukan/);
  });

  it('connects via JSON WebSocket (5036), auto-discovers demo account, handles delta spots, and caches trendbars', async () => {
    let nowMs = Date.parse('2026-12-08T07:10:00Z'); // 14:10 WIB
    const m15Bar1345Min = Math.floor(Date.parse('2026-12-08T06:45:00Z') / 60_000);
    const m15Bar1400Min = Math.floor(Date.parse('2026-12-08T07:00:00Z') / 60_000);
    const m15Bar1415Min = Math.floor(Date.parse('2026-12-08T07:15:00Z') / 60_000);

    let activeSocket: MockCTraderSocket | null = null;
    const trendbarRequests: Array<{ period: number; count: number }> = [];

    const provider = new CTraderMarketDataProvider({
      clientId: 'client-1',
      clientSecret: 'secret-1',
      accessToken: 'access-1',
      environment: 'demo',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      minRequestGapMs: 0,
      nowFn: () => nowMs,
      wsFactory: (url) => {
        expect(url).toBe('wss://demo.ctraderapi.com:5036');
        activeSocket = new MockCTraderSocket((frame, sock) => {
          const id = frame.clientMsgId;
          switch (frame.payloadType) {
            case 2100: // APPLICATION_AUTH_REQ
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2101, payload: {} });
              break;
            case 2149: // GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2150,
                payload: {
                  ctidTraderAccount: [
                    { ctidTraderAccountId: 111, isLive: true, traderLogin: 5001, brokerName: 'Pepperstone' },
                    { ctidTraderAccountId: 222, isLive: false, traderLogin: 6002, brokerName: 'Spotware Demo' },
                  ],
                },
              });
              break;
            case 2102: // ACCOUNT_AUTH_REQ
              expect(frame.payload?.ctidTraderAccountId).toBe(222);
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2103, payload: {} });
              break;
            case 2112: // ASSET_LIST_REQ
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2113,
                payload: { asset: [{ assetId: 1, name: 'USD' }] },
              });
              break;
            case 2121: // TRADER_REQ
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2122,
                payload: {
                  trader: {
                    ctidTraderAccountId: 222,
                    depositAssetId: 1,
                    balance: 1000000, // 10,000.00 USD (moneyDigits=2)
                    moneyDigits: 2,
                    leverageInCents: 50000, // 1:500
                    brokerName: 'Spotware Demo',
                    traderLogin: 6002,
                  },
                },
              });
              break;
            case 2114: // SYMBOLS_LIST_REQ
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2115,
                payload: {
                  symbol: [
                    { symbolId: 1, symbolName: 'EURUSD', enabled: true },
                    { symbolId: 41, symbolName: 'XAU/USD', enabled: true },
                  ],
                },
              });
              break;
            case 2116: // SYMBOL_BY_ID_REQ
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2117,
                payload: {
                  symbol: [
                    {
                      symbolId: 41,
                      digits: 2,
                      pipPosition: 1,
                      lotSize: 10000, // 100 oz/lot
                      minVolume: 100, // 0.01 lot
                      maxVolume: 500000, // 50 lots
                      stepVolume: 100, // 0.01 lot
                    },
                  ],
                },
              });
              break;
            case 2127: // SUBSCRIBE_SPOTS_REQ
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2128, payload: {} });
              sock.emitServerMessage({
                payloadType: 2131,
                payload: {
                  ctidTraderAccountId: 222,
                  symbolId: 41,
                  bid: 266012000, // 2660.12
                  ask: 266037000, // 2660.37
                  sessionClose: 265000000, // 2650.00
                  timestamp: nowMs,
                },
              });
              break;
            case 2137: { // GET_TRENDBARS_REQ
              const period = Number(frame.payload?.period);
              const count = Number(frame.payload?.count ?? 100);
              trendbarRequests.push({ period, count });
              const bars =
                nowMs < m15Bar1415Min * 60_000
                  ? [
                      {
                        utcTimestampInMinutes: m15Bar1345Min,
                        low: 265800000,
                        deltaOpen: 50000,
                        deltaHigh: 250000,
                        deltaClose: 150000,
                        volume: 42,
                      },
                      {
                        utcTimestampInMinutes: m15Bar1400Min,
                        low: 265900000,
                        deltaOpen: 50000,
                        deltaHigh: 200000,
                        deltaClose: 100000,
                        volume: 25,
                      },
                    ]
                  : [
                      {
                        utcTimestampInMinutes: m15Bar1400Min,
                        low: 265900000,
                        deltaOpen: 50000,
                        deltaHigh: 300000,
                        deltaClose: 250000,
                        volume: 60,
                      },
                      {
                        utcTimestampInMinutes: m15Bar1415Min,
                        low: 266100000,
                        deltaOpen: 50000,
                        deltaHigh: 150000,
                        deltaClose: 100000,
                        volume: 10,
                      },
                    ];
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2138,
                payload: { trendbar: bars },
              });
              break;
            }
          }
        });
        return activeSocket;
      },
    });

    await provider.connect();
    expect(provider.isHealthy()).toBe(true);
    expect(provider.getActiveSymbol()).toBe('XAU/USD');
    expect(provider.getSymbolSpecification()).toEqual({
      symbol: 'XAU/USD',
      contractSize: 100,
      digits: 2,
      pointSize: 0.01,
      minVolume: 0.01,
      maxVolume: 50,
      volumeStep: 0.01,
    });

    const account = await provider.getAccountInfo();
    expect(account.balance).toBe(10000);
    expect(account.currency).toBe('USD');
    expect(account.leverage).toBe(500);
    expect(account.accountType).toBe('DEMO');
    expect(account.isReadOnly).toBe(true);

    const tick1 = await provider.getTick();
    expect(tick1.bid).toBe(2660.12);
    expect(tick1.ask).toBe(2660.37);
    expect(tick1.spreadPoints).toBe(25);
    expect(tick1.dailyOpen).toBe(2650);

    // Delta spot event with ONLY bid -> ask carries forward cleanly
    activeSocket!.emitServerMessage({
      payloadType: 2131,
      payload: {
        ctidTraderAccountId: 222,
        symbolId: 41,
        bid: 266020000, // 2660.20
        timestamp: nowMs + 2000,
      },
    });
    const tick2 = await provider.getTick();
    expect(tick2.bid).toBe(2660.2);
    expect(tick2.ask).toBe(2660.37);
    expect(tick2.spreadPoints).toBe(17);

    // Initial M15 candles fetch
    const m15A = await provider.getCandles('M15', 240);
    expect(m15A).toHaveLength(2);
    expect(m15A[0].open).toBe(2658.5);
    expect(m15A[0].high).toBe(2660.5);
    expect(m15A[0].low).toBe(2658);
    expect(m15A[0].close).toBe(2659.5);
    expect(m15A[1].close).toBe(2660.2); // Live streaming bid applied to forming bar
    expect(trendbarRequests).toEqual([{ period: 7, count: 240 }]);

    // Repeated call inside same 15m bar hits cache -> 0 new trendbar requests
    nowMs += 60_000;
    await provider.getCandles('M15', 240);
    expect(trendbarRequests).toHaveLength(1);

    // Cross bar close -> 1 incremental request (count=6)
    nowMs = m15Bar1415Min * 60_000 + 5000;
    const m15B = await provider.getCandles('M15', 240);
    expect(trendbarRequests).toEqual([
      { period: 7, count: 240 },
      { period: 7, count: 6 },
    ]);
    expect(m15B).toHaveLength(3);

    // Absent external symbol skips network immediately
    await expect(provider.getExternalCandles('DXY', 'H1', 30)).rejects.toThrow(
      /tidak tersedia di akun cTrader/
    );

    await provider.disconnect();
    expect(provider.isHealthy()).toBe(false);
  });

  it('automatically refreshes expired accessToken via refreshToken and persists rotated tokens in SQLite', async () => {
    const store = new SqliteStateStore(':memory:');
    const seenAccessTokens: string[] = [];

    const provider = new CTraderMarketDataProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      accessToken: 'expired-token',
      refreshToken: 'refresh-old',
      accountId: 999,
      environment: 'demo',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      minRequestGapMs: 0,
      stateStore: store,
      wsFactory: () =>
        new MockCTraderSocket((frame, sock) => {
          const id = frame.clientMsgId;
          switch (frame.payloadType) {
            case 2100:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2101, payload: {} });
              break;
            case 2149: {
              const tok = String(frame.payload?.accessToken ?? '');
              seenAccessTokens.push(tok);
              if (tok === 'expired-token') {
                sock.emitServerMessage({
                  clientMsgId: id,
                  payloadType: 2142,
                  payload: { errorCode: 'OA_AUTH_TOKEN_EXPIRED', description: 'Token expired' },
                });
              } else {
                sock.emitServerMessage({
                  clientMsgId: id,
                  payloadType: 2150,
                  payload: {
                    ctidTraderAccount: [{ ctidTraderAccountId: 999, isLive: false }],
                  },
                });
              }
              break;
            }
            case 2173:
              expect(frame.payload?.refreshToken).toBe('refresh-old');
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2174,
                payload: {
                  accessToken: 'fresh-token',
                  refreshToken: 'refresh-new',
                  expiresIn: 2628000,
                },
              });
              break;
            case 2102:
              expect(frame.payload?.accessToken).toBe('fresh-token');
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2103, payload: {} });
              break;
            case 2112:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2113, payload: { asset: [] } });
              break;
            case 2121:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2122, payload: { trader: {} } });
              break;
            case 2114:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2115,
                payload: { symbol: [{ symbolId: 1, symbolName: 'XAUUSD', enabled: true }] },
              });
              break;
            case 2116:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2117,
                payload: { symbol: [{ symbolId: 1, digits: 2, lotSize: 10000 }] },
              });
              break;
            case 2127:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2128, payload: {} });
              break;
          }
        }),
    });

    await provider.connect();
    expect(seenAccessTokens).toEqual(['expired-token', 'fresh-token']);
    const saved = store.getJson<{ accessToken: string; refreshToken: string }>('ctrader_tokens');
    expect(saved?.accessToken).toBe('fresh-token');
    expect(saved?.refreshToken).toBe('refresh-new');
    await provider.disconnect();
    store.close();
  });

  it('validates cTrader config, factory creation, and FeedHealthMonitor source mapping', () => {
    expect(() =>
      loadConfig({
        BOT_MODE: 'READ_ONLY',
        DATA_PROVIDER: 'ctrader',
        TELEGRAM_BOT_TOKEN: 'tg-tok',
        ALLOWED_TELEGRAM_CHAT_ID: '12345',
      })
    ).toThrow(/CTRADER_CLIENT_ID/);

    const cfg = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'ctrader',
      CTRADER_CLIENT_ID: 'cid',
      CTRADER_CLIENT_SECRET: 'csec',
      CTRADER_ACCESS_TOKEN: 'ctok',
      CTRADER_ENVIRONMENT: 'demo',
      TELEGRAM_BOT_TOKEN: 'tg-tok',
      ALLOWED_TELEGRAM_CHAT_ID: '12345',
    });

    expect(cfg.dataProvider).toBe('ctrader');
    expect(cfg.ctraderAccountId).toBeUndefined();
    expect(cfg.ctraderUseDefaultEquity).toBe(true);

    const created = createMarketDataProvider(cfg);
    expect(created.name).toBe('ctrader');

    const monitor = new FeedHealthMonitor({
      providerName: 'ctrader',
      symbol: 'XAUUSD',
    });
    expect(monitor.getSnapshot().source).toBe('CTRADER_LIVE');
  });

  it('uses defaultEquityUsd instead of virtual demo balance when useDefaultEquity=true', async () => {
    const provider = new CTraderMarketDataProvider({
      clientId: 'cid',
      clientSecret: 'csec',
      accessToken: 'tok',
      accountId: 777,
      environment: 'demo',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 350,
      useDefaultEquity: true,
      minRequestGapMs: 0,
      wsFactory: () =>
        new MockCTraderSocket((frame, sock) => {
          const id = frame.clientMsgId;
          switch (frame.payloadType) {
            case 2100:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2101, payload: {} });
              break;
            case 2149:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2150,
                payload: { ctidTraderAccount: [{ ctidTraderAccountId: 777, isLive: false }] },
              });
              break;
            case 2102:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2103, payload: {} });
              break;
            case 2112:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2113, payload: { asset: [] } });
              break;
            case 2121:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2122,
                payload: { trader: { balance: 1000000, moneyDigits: 2 } },
              });
              break;
            case 2114:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2115,
                payload: { symbol: [{ symbolId: 1, symbolName: 'XAUUSD', enabled: true }] },
              });
              break;
            case 2116:
              sock.emitServerMessage({
                clientMsgId: id,
                payloadType: 2117,
                payload: { symbol: [{ symbolId: 1, digits: 2, lotSize: 10000 }] },
              });
              break;
            case 2127:
              sock.emitServerMessage({ clientMsgId: id, payloadType: 2128, payload: {} });
              break;
          }
        }),
    });

    await provider.connect();
    const account = await provider.getAccountInfo();
    expect(account.balance).toBe(350);
    expect(account.equity).toBe(350);
    expect(account.accountType).toBe('DEMO');
    await provider.disconnect();
  });
});
