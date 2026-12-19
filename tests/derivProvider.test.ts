import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import {
  DEFAULT_DERIV_PUBLIC_WS_URL,
  DerivMarketDataProvider,
  DerivWebSocketLike,
  resolveDerivGoldSymbol,
} from '../src/providers/DerivMarketDataProvider.js';
import { createMarketDataProvider } from '../src/providers/createMarketDataProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';

class MockDerivSocket implements DerivWebSocketLike {
  public readyState = 0;
  public onopen: ((event: unknown) => void) | null = null;
  public onmessage: ((event: { data: unknown }) => void) | null = null;
  public onerror: ((event: unknown) => void) | null = null;
  public onclose: ((event: unknown) => void) | null = null;

  private readonly onRequest: (
    payload: Record<string, unknown>,
    socket: MockDerivSocket
  ) => void;

  constructor(
    onRequest: (payload: Record<string, unknown>, socket: MockDerivSocket) => void
  ) {
    this.onRequest = onRequest;
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  public send(data: string): void {
    const parsed = JSON.parse(data) as Record<string, unknown>;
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

describe('Deriv WebSocket v3 Provider', () => {
  it('resolves frxXAUUSD across symbol and underlying_symbol fields', () => {
    expect(
      resolveDerivGoldSymbol('frxXAUUSD', [
        { symbol: 'frxEURUSD', pip: 0.0001 },
        { symbol: 'frxXAUUSD', pip: 0.01 },
      ]).symbol
    ).toBe('frxXAUUSD');

    expect(
      resolveDerivGoldSymbol('XAUUSD', [
        { underlying_symbol: 'frxEURUSD', pip_size: 5 },
        { underlying_symbol: 'frxXAUUSD', pip_size: 2 },
      ]).symbol
    ).toBe('frxXAUUSD');
  });

  it('streams live Bid/Ask ticks, fetches OHLC candles with bar-close cache, and uses defaultEquityUsd', async () => {
    let nowMs = Date.parse('2026-12-08T07:10:00Z'); // 14:10 WIB
    const bar1345Sec = Math.floor(Date.parse('2026-12-08T06:45:00Z') / 1000);
    const bar1400Sec = Math.floor(Date.parse('2026-12-08T07:00:00Z') / 1000);
    const bar1415Sec = Math.floor(Date.parse('2026-12-08T07:15:00Z') / 1000);

    let activeSocket: MockDerivSocket | null = null;
    const candleRequests: Array<{ granularity: number; count: number }> = [];

    const provider = new DerivMarketDataProvider({
      appId: '1089',
      symbol: 'frxXAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      minRequestGapMs: 0,
      nowFn: () => nowMs,
      wsFactory: (url) => {
        expect(url).toBe(DEFAULT_DERIV_PUBLIC_WS_URL);
        activeSocket = new MockDerivSocket((req, sock) => {
          const reqId = req.req_id;
          if (req.active_symbols) {
            sock.emitServerMessage({
              req_id: reqId,
              msg_type: 'active_symbols',
              active_symbols: [
                { symbol: 'frxEURUSD', pip: 0.0001 },
                { symbol: 'frxXAUUSD', pip: 0.01 },
              ],
            });
            return;
          }
          if (req.ticks === 'frxXAUUSD') {
            sock.emitServerMessage({
              req_id: reqId,
              msg_type: 'tick',
              tick: {
                symbol: 'frxXAUUSD',
                bid: 2661.15,
                ask: 2661.55,
                quote: 2661.35,
                epoch: Math.floor(nowMs / 1000),
                pip_size: 2,
              },
            });
            return;
          }
          if (req.ticks_history === 'frxXAUUSD') {
            const granularity = Number(req.granularity);
            const count = Number(req.count);
            candleRequests.push({ granularity, count });
            const candles =
              nowMs < bar1415Sec * 1000
                ? [
                    { epoch: bar1345Sec, open: 2658, high: 2660, low: 2657, close: 2659 },
                    { epoch: bar1400Sec, open: 2659, high: 2662, low: 2658.5, close: 2660.5 },
                  ]
                : [
                    { epoch: bar1400Sec, open: 2659, high: 2663, low: 2658.5, close: 2662.2 },
                    { epoch: bar1415Sec, open: 2662.2, high: 2664, low: 2661, close: 2663.1 },
                  ];
            sock.emitServerMessage({
              req_id: reqId,
              msg_type: 'candles',
              candles,
            });
          }
        });
        return activeSocket;
      },
    });

    await provider.connect();
    expect(provider.isHealthy()).toBe(true);
    expect(provider.getActiveSymbol()).toBe('frxXAUUSD');

    const tick1 = await provider.getTick();
    expect(tick1.bid).toBe(2661.15);
    expect(tick1.ask).toBe(2661.55);
    expect(tick1.spreadPoints).toBe(40);
    expect(tick1.dailyOpen).toBe(2658);

    // Emit quote-only tick (no bid/ask) -> handled cleanly
    activeSocket!.emitServerMessage({
      msg_type: 'tick',
      tick: {
        symbol: 'frxXAUUSD',
        quote: 2662.25,
        epoch: Math.floor(nowMs / 1000) + 2,
      },
    });
    const tick2 = await provider.getTick();
    expect(tick2.bid).toBe(2662.25);
    expect(tick2.ask).toBe(2662.25);

    const account = await provider.getAccountInfo();
    expect(account.balance).toBe(1000);
    expect(account.equity).toBe(1000);
    expect(account.isReadOnly).toBe(true);

    // Initial M15 candles fetch
    const m15A = await provider.getCandles('M15', 240);
    expect(m15A).toHaveLength(2);
    expect(m15A[1].close).toBe(2662.25);
    expect(candleRequests.filter((r) => r.granularity === 900)).toEqual([
      { granularity: 900, count: 240 },
    ]);

    // Cache hit inside same 15m bar
    nowMs += 60_000;
    await provider.getCandles('M15', 240);
    expect(candleRequests.filter((r) => r.granularity === 900)).toHaveLength(1);

    // Cross bar close -> 1 incremental fetch (count=6)
    nowMs = bar1415Sec * 1000 + 5000;
    const m15B = await provider.getCandles('M15', 240);
    expect(candleRequests.filter((r) => r.granularity === 900)).toEqual([
      { granularity: 900, count: 240 },
      { granularity: 900, count: 6 },
    ]);
    expect(m15B).toHaveLength(3);

    // Absent external symbol skips network immediately
    await expect(provider.getExternalCandles('DXY', 'H1', 30)).rejects.toThrow(
      /tidak tersedia di feed Deriv/
    );

    // Preserve last WS tick arrival time so FeedHealthMonitor detects silent stream freezes
    const lastTickTs = tick2.timestampMs;
    nowMs += 75_000;
    const staleCheckTick = await provider.getTick();
    expect(staleCheckTick.timestampMs).toBe(lastTickTs);
    const staleMonitor = new FeedHealthMonitor({
      providerName: 'deriv',
      symbol: 'frxXAUUSD',
      staleSeconds: 60,
    });
    staleMonitor.recordTick({ timestampMs: staleCheckTick.timestampMs, symbol: staleCheckTick.symbol });
    expect(staleMonitor.evaluate(nowMs).status).toBe('STALE_DISCONNECTED');

    // Simulate unexpected WS close -> reconnectIfNeeded recovers seamlessly
    activeSocket!.close();
    expect(provider.isHealthy()).toBe(false);
    const recovered = await provider.reconnectIfNeeded();
    expect(recovered).toBe(true);
    expect(provider.isHealthy()).toBe(true);
    const resumedTick = await provider.getTick();
    expect(resumedTick.bid).toBe(2661.15);

    await provider.disconnect();
    expect(provider.isHealthy()).toBe(false);
  });

  it('loads Deriv defaults, creates provider via factory, and maps FeedHealthMonitor source', () => {
    const cfg = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'deriv',
      TELEGRAM_BOT_TOKEN: 'tg-tok',
      ALLOWED_TELEGRAM_CHAT_ID: '12345',
    });

    expect(cfg.dataProvider).toBe('deriv');
    expect(cfg.derivAppId).toBe('1089');
    expect(cfg.derivSymbol).toBe('frxXAUUSD');

    const created = createMarketDataProvider(cfg);
    expect(created.name).toBe('deriv');

    const monitor = new FeedHealthMonitor({
      providerName: 'deriv',
      symbol: 'frxXAUUSD',
    });
    expect(monitor.getSnapshot().source).toBe('DERIV_LIVE');
  });
});
