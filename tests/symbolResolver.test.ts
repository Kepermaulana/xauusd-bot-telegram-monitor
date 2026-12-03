import { describe, expect, it } from 'vitest';
import {
  MetaApiClientLike,
  MetaApiMarketDataProvider,
} from '../src/providers/MetaApiMarketDataProvider.js';
import { resolveGoldSymbol } from '../src/providers/symbolResolver.js';

describe('FBS Gold Symbol Auto-Discovery & MetaApi Adapter', () => {
  it('resolves exact symbol or auto-discovers FBS variants (XAUUSDc, XAUUSDm, XAUUSD.p, GOLD)', () => {
    expect(resolveGoldSymbol('XAUUSD', ['EURUSD', 'XAUUSD', 'GBPUSD'])).toEqual({
      symbol: 'XAUUSD',
      autoDiscovered: false,
      matchedFromRequested: true,
    });

    expect(resolveGoldSymbol('XAUUSD', ['EURUSDc', 'XAUUSDc', 'USDJPYc'])).toEqual({
      symbol: 'XAUUSDc',
      autoDiscovered: true,
      matchedFromRequested: false,
    });

    expect(resolveGoldSymbol('XAUUSD', ['EURUSDm', 'XAUUSDm'])).toEqual({
      symbol: 'XAUUSDm',
      autoDiscovered: true,
      matchedFromRequested: false,
    });

    expect(resolveGoldSymbol('XAUUSD', ['EURUSD.p', 'XAUUSD.p'])).toEqual({
      symbol: 'XAUUSD.p',
      autoDiscovered: true,
      matchedFromRequested: false,
    });

    expect(resolveGoldSymbol('XAUUSD', ['EURUSD', 'GOLD'])).toEqual({
      symbol: 'GOLD',
      autoDiscovered: true,
      matchedFromRequested: false,
    });

    expect(() => resolveGoldSymbol('XAUUSD', ['EURUSD', 'GBPUSD'])).toThrow(/tidak ditemukan/);
  });

  it('connects MetaApiMarketDataProvider with auto-discovered symbol, broker spec, and exponential backoff reconnect', async () => {
    let connectCalls = 0;
    let priceCalls = 0;

    const fakeClient: MetaApiClientLike = {
      metatraderAccountApi: {
        async getAccount() {
          connectCalls++;
          if (connectCalls === 1) {
            throw new Error('Temporary WebSocket timeout');
          }
          return {
            state: 'DEPLOYED',
            async deploy() {},
            async waitConnected() {},
            getRPCConnection() {
              return {
                async connect() {},
                async waitSynchronized() {},
                async close() {},
                async getSymbols() {
                  return ['EURUSDc', 'XAUUSDc', 'GBPUSDc'];
                },
                async getSymbolSpecification(sym: string) {
                  expect(sym).toBe('XAUUSDc');
                  return {
                    symbol: 'XAUUSDc',
                    tickSize: 0.01,
                    digits: 2,
                    contractSize: 1, // Cent account 1 oz/lot
                    minVolume: 0.01,
                    maxVolume: 100,
                    volumeStep: 0.01,
                  };
                },
                async getSymbolPrice(sym: string) {
                  priceCalls++;
                  if (priceCalls === 1) {
                    throw new Error('WebSocket disconnected');
                  }
                  return { bid: 3723.15, ask: 3723.45, time: new Date().toISOString() };
                },
                async getAccountInformation() {
                  return {
                    balance: 5000,
                    equity: 5000,
                    currency: 'USC',
                    leverage: 500,
                    server: 'FBS-Real-4',
                    broker: 'FBS Markets Inc.',
                    type: 'ACCOUNT_TRADE_MODE_REAL',
                    login: 12345678,
                    investorMode: true,
                  };
                },
              };
            },
            async getHistoricalCandles() {
              return [
                { time: new Date().toISOString(), open: 3720, high: 3725, low: 3718, close: 3723 },
              ];
            },
          };
        },
      },
    };

    const sleepDelays: number[] = [];
    const provider = new MetaApiMarketDataProvider({
      token: 'test-token',
      accountId: 'acc-1',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      reconnectBaseDelayMs: 100,
      reconnectMaxAttempts: 3,
      clientFactory: () => fakeClient,
      sleepFn: async (ms) => {
        sleepDelays.push(ms);
      },
    });

    await provider.connect();
    expect(provider.isHealthy()).toBe(true);
    expect(provider.getActiveSymbol()).toBe('XAUUSDc');
    expect(provider.getSymbolSpecification().contractSize).toBe(1);
    expect(sleepDelays).toEqual([100]); // 1 retry backoff on initial connect

    // First getTick triggers WebSocket disconnect -> auto-reconnect -> second call succeeds
    const tick = await provider.getTick();
    expect(tick.symbol).toBe('XAUUSDc');
    expect(tick.bid).toBe(3723.15);
    expect(tick.ask).toBe(3723.45);
    expect(tick.spreadPoints).toBe(30);

    const account = await provider.getAccountInfo();
    expect(account.accountType).toBe('REAL');
    expect(account.server).toBe('FBS-Real-4');
    expect(account.investorMode).toBe(true);
  });
});
