import { describe, expect, it } from 'vitest';
import { formatFeedStatusMessage } from '../src/bot/formatters.js';
import { loadConfig } from '../src/config/env.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import {
  MetaApiAccountHandle,
  MetaApiClientLike,
  MetaApiMarketDataProvider,
  MetaApiSynchronizationListener,
  isWithinWeekendUndeployWindowWib,
} from '../src/providers/MetaApiMarketDataProvider.js';
import {
  MetaApiRateLimitExceededError,
  MetaApiResourceLimiter,
} from '../src/providers/metaApiResourceLimiter.js';

describe('MetaApi Resource Limiter & Free Trial Safeguards', () => {
  it('serializes historical requests (concurrency = 1), enforces spacing, and respects per-minute/hour/day limits', async () => {
    let nowMs = Date.parse('2026-12-08T07:00:00Z');
    const sleepCalls: number[] = [];
    const limiter = new MetaApiResourceLimiter({
      maxRestCallsPerMinute: 3,
      maxRestCallsPerHour: 5,
      maxRestCallsPerDay: 6,
      minRequestGapMs: 350,
      nowFn: () => nowMs,
      sleepFn: async (ms) => {
        sleepCalls.push(ms);
        nowMs += ms;
      },
    });

    let activeInFlight = 0;
    let maxInFlight = 0;

    const results = await Promise.all([
      limiter.runHistorical(async () => {
        activeInFlight++;
        maxInFlight = Math.max(maxInFlight, activeInFlight);
        await new Promise((r) => setTimeout(r, 15));
        activeInFlight--;
        return 'a';
      }),
      limiter.runHistorical(async () => {
        activeInFlight++;
        maxInFlight = Math.max(maxInFlight, activeInFlight);
        await new Promise((r) => setTimeout(r, 15));
        activeInFlight--;
        return 'b';
      }),
      limiter.runHistorical(async () => {
        activeInFlight++;
        maxInFlight = Math.max(maxInFlight, activeInFlight);
        activeInFlight--;
        return 'c';
      }),
    ]);

    expect(results).toEqual(['a', 'b', 'c']);
    expect(maxInFlight).toBe(1);
    expect(sleepCalls).toEqual([350, 350]);

    // 4th call within same minute exceeds maxRestCallsPerMinute (3)
    await expect(limiter.runHistorical(async () => 'd')).rejects.toMatchObject({
      name: 'MetaApiRateLimitExceededError',
      scope: 'PER_MINUTE',
    });

    // Advance 61s -> minute bucket clears, 4th & 5th succeed, 6th hits PER_HOUR (5)
    nowMs += 61_000;
    await expect(limiter.runHistorical(async () => 'd')).resolves.toBe('d');
    await expect(limiter.runHistorical(async () => 'e')).resolves.toBe('e');
    await expect(limiter.runHistorical(async () => 'f')).rejects.toMatchObject({
      scope: 'PER_HOUR',
    });

    // Advance 61m -> hour bucket clears, 6th succeeds, 7th hits PER_DAY (6)
    nowMs += 61 * 60_000;
    await expect(limiter.runHistorical(async () => 'f')).resolves.toBe('f');
    await expect(limiter.runHistorical(async () => 'g')).rejects.toMatchObject({
      scope: 'PER_DAY',
    });

    // Advance to next UTC day -> daily budget resets
    nowMs += 24 * 60 * 60_000;
    await expect(limiter.runHistorical(async () => 'next-day')).resolves.toBe('next-day');
  });

  it('activates cooldown from HTTP 429 TooManyRequestsError recommendedRetryTime', async () => {
    let nowMs = Date.parse('2026-12-08T07:00:00Z');
    const limiter = new MetaApiResourceLimiter({
      maxRestCallsPerMinute: 20,
      minRequestGapMs: 0,
      nowFn: () => nowMs,
    });

    const err429 = Object.assign(new Error('Too many requests'), {
      name: 'TooManyRequestsError',
      status: 429,
      metadata: {
        recommendedRetryTime: new Date(nowMs + 45_000).toISOString(),
      },
    });

    await expect(
      limiter.runHistorical(async () => {
        throw err429;
      })
    ).rejects.toThrow(/Too many requests/);

    await expect(limiter.runHistorical(async () => 'blocked')).rejects.toBeInstanceOf(
      MetaApiRateLimitExceededError
    );
    const snap = limiter.getSnapshot({ mode: 'STREAMING + CACHE' });
    expect(snap.total429Count).toBe(1);
    expect(snap.cooldownRemainingSec).toBe(45);

    // After 45s cooldown elapses, calls resume
    nowMs += 45_000;
    await expect(limiter.runHistorical(async () => 'ok')).resolves.toBe('ok');
  });

  it('uses Streaming quotes & account state with 0 per-poll RPC calls and bar-close incremental candle cache', async () => {
    // 14:10 WIB = 07:10 UTC (mid-M15 bar 14:00..14:15 WIB)
    let nowMs = Date.parse('2026-12-08T07:10:00Z');
    let listenerRef: MetaApiSynchronizationListener | null = null;
    let subscribeCalls: unknown[] = [];
    let rpcGetPriceCalls = 0;
    let rpcGetAccountCalls = 0;
    const historicalCalls: Array<{ symbol: string; tf: string; limit?: number }> = [];

    const m15Bar1345 = Date.parse('2026-12-08T06:45:00Z');
    const m15Bar1400 = Date.parse('2026-12-08T07:00:00Z');
    const m15Bar1415 = Date.parse('2026-12-08T07:15:00Z');

    const fakeAccount: MetaApiAccountHandle = {
      state: 'DEPLOYED',
      async deploy() {},
      async waitConnected() {},
      getRPCConnection() {
        return {
          async connect() {},
          async waitSynchronized() {},
          async close() {},
          async getSymbols() {
            return ['XAUUSDm'];
          },
          async getSymbolSpecification() {
            return { symbol: 'XAUUSDm', contractSize: 100, tickSize: 0.01, digits: 2 };
          },
          async getSymbolPrice() {
            rpcGetPriceCalls++;
            return { bid: 2650, ask: 2650.25 };
          },
          async getAccountInformation() {
            rpcGetAccountCalls++;
            return { balance: 1000, equity: 1000, currency: 'USD' };
          },
        };
      },
      getStreamingConnection(_storage, historyStartTime) {
        expect(historyStartTime).toBeInstanceOf(Date);
        return {
          async connect() {},
          async close() {},
          async waitSynchronized() {},
          addSynchronizationListener(listener) {
            listenerRef = listener;
          },
          removeSynchronizationListener() {
            listenerRef = null;
          },
          async subscribeToMarketData(symbol, subs) {
            subscribeCalls.push({ symbol, subs });
          },
          terminalState: {
            connected: true,
            connectedToBroker: true,
            specifications: [
              {
                symbol: 'XAUUSDm',
                tickSize: 0.01,
                digits: 2,
                contractSize: 100,
                minVolume: 0.01,
                maxVolume: 50,
                volumeStep: 0.01,
              },
            ],
            specification(sym) {
              return sym === 'XAUUSDm' ? this.specifications![0] : undefined;
            },
            price(sym) {
              return sym === 'XAUUSDm'
                ? { symbol: 'XAUUSDm', bid: 2660.1, ask: 2660.35, time: new Date(nowMs) }
                : undefined;
            },
            accountInformation: {
              balance: 1500,
              equity: 1510,
              currency: 'USD',
              leverage: 500,
              server: 'FBS-Real-4',
              broker: 'FBS',
              type: 'ACCOUNT_TRADE_MODE_REAL',
              login: 998877,
              investorMode: true,
            },
          },
        };
      },
      async getHistoricalCandles(symbol, timeframe, _startTime, limit) {
        historicalCalls.push({ symbol, tf: timeframe, limit });
        if (timeframe === '1h') {
          return [
            { time: new Date(m15Bar1345), open: 2655, high: 2662, low: 2654, close: 2660, tickVolume: 100 },
          ];
        }
        if (timeframe === '15m') {
          if (nowMs < m15Bar1415) {
            return [
              { time: new Date(m15Bar1345), open: 2655, high: 2659, low: 2654, close: 2658, tickVolume: 50 },
              { time: new Date(m15Bar1400), open: 2658, high: 2661, low: 2657, close: 2659.5, tickVolume: 40 },
            ];
          }
          return [
            { time: new Date(m15Bar1400), open: 2658, high: 2663, low: 2657, close: 2662, tickVolume: 80 },
            { time: new Date(m15Bar1415), open: 2662, high: 2664, low: 2661, close: 2663.5, tickVolume: 12 },
          ];
        }
        if (timeframe === '1m' && (limit ?? 0) === 1000) {
          // Return 1000 bars for pagination test
          return Array.from({ length: 1000 }, (_, idx) => ({
            time: new Date(nowMs - (1000 - idx) * 60_000),
            open: 2650,
            high: 2652,
            low: 2649,
            close: 2651,
          }));
        }
        if (timeframe === '1m' && (limit ?? 0) === 500) {
          return Array.from({ length: 500 }, (_, idx) => ({
            time: new Date(nowMs - (1500 - idx) * 60_000),
            open: 2648,
            high: 2650,
            low: 2647,
            close: 2649,
          }));
        }
        return [];
      },
    };

    const client: MetaApiClientLike = {
      metatraderAccountApi: {
        async getAccount() {
          return fakeAccount;
        },
      },
    };

    const provider = new MetaApiMarketDataProvider({
      token: 'tok',
      accountId: 'acc-stream',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      quoteIntervalMs: 5000,
      minRequestGapMs: 0,
      clientFactory: () => client,
      nowFn: () => nowMs,
    });

    await provider.connect();
    expect(provider.isHealthy()).toBe(true);
    expect(provider.getActiveSymbol()).toBe('XAUUSDm');
    expect(subscribeCalls).toEqual([
      { symbol: 'XAUUSDm', subs: [{ type: 'quotes', intervalInMilliseconds: 5000 }] },
    ]);

    // Streaming quotes & account updates work with 0 RPC calls
    const tick1 = await provider.getTick();
    expect(tick1.bid).toBe(2660.1);
    expect(tick1.dailyOpen).toBe(2655);
    expect(rpcGetPriceCalls).toBe(0);

    // Push live quote update via listener -> reflected without RPC
    await listenerRef?.onSymbolPriceUpdated?.('0', {
      symbol: 'XAUUSDm',
      bid: 2662.4,
      ask: 2662.65,
      time: new Date(nowMs + 5000),
    });
    const tick2 = await provider.getTick();
    expect(tick2.bid).toBe(2662.4);
    expect(rpcGetPriceCalls).toBe(0);

    const acc = await provider.getAccountInfo();
    expect(acc.equity).toBe(1510);
    expect(rpcGetAccountCalls).toBe(0);

    // DXY not in broker symbols -> skipped immediately with 0 API calls
    await expect(provider.getExternalCandles('DXY', 'H1', 30)).rejects.toThrow(
      /tidak tersedia di broker/
    );

    // Initial M15 fetch (count 240)
    const m15First = await provider.getCandles('M15', 240);
    expect(m15First).toHaveLength(2);
    expect(m15First[1].close).toBe(2662.4); // Live forming bar updated from quote
    expect(historicalCalls.filter((c) => c.tf === '15m')).toHaveLength(1);

    // Repeated calls inside same 15m bar hit cache -> 0 new historical calls
    nowMs += 60_000;
    await provider.getCandles('M15', 240);
    await provider.getCandles('M15', 240);
    expect(historicalCalls.filter((c) => c.tf === '15m')).toHaveLength(1);
    expect(provider.getResourceUsage().cacheHits).toBeGreaterThanOrEqual(2);

    // Cross bar close boundary (14:15:05 WIB) -> 1 incremental fetch with limit=6
    nowMs = m15Bar1415 + 5_000;
    const m15Refreshed = await provider.getCandles('M15', 240);
    const m15Calls = historicalCalls.filter((c) => c.tf === '15m');
    expect(m15Calls).toHaveLength(2);
    expect(m15Calls[1].limit).toBe(6);
    expect(m15Refreshed).toHaveLength(3);

    // Requesting 1500 M1 candles paginates cleanly in 2 calls (1000 + 500)
    const m1Forensic = await provider.getCandles('M1', 1500);
    expect(m1Forensic).toHaveLength(1500);
    const m1Calls = historicalCalls.filter((c) => c.tf === '1m');
    expect(m1Calls.map((c) => c.limit)).toEqual([1000, 500]);
  });

  it('serves cached candles gracefully when 429 TooManyRequestsError or budget cap hits without reconnecting', async () => {
    let nowMs = Date.parse('2026-12-08T07:10:00Z');
    let getAccountCalls = 0;
    let shouldFail429 = false;
    const m15Bar1345 = Date.parse('2026-12-08T06:45:00Z');
    const m15Bar1400 = Date.parse('2026-12-08T07:00:00Z');

    const fakeAccount: MetaApiAccountHandle = {
      state: 'DEPLOYED',
      async deploy() {},
      async waitConnected() {},
      getRPCConnection() {
        return {
          async connect() {},
          async waitSynchronized() {},
          async close() {},
          async getSymbols() {
            return ['XAUUSD'];
          },
          async getSymbolSpecification() {
            return { symbol: 'XAUUSD', contractSize: 100, tickSize: 0.01, digits: 2 };
          },
          async getSymbolPrice() {
            return { bid: 2650, ask: 2650.25 };
          },
          async getAccountInformation() {
            return { balance: 1000, equity: 1000, currency: 'USD' };
          },
        };
      },
      async getHistoricalCandles(_sym, _tf) {
        if (shouldFail429) {
          throw Object.assign(new Error('TooManyRequests'), {
            name: 'TooManyRequestsError',
            status: 429,
            metadata: { recommendedRetryTime: new Date(nowMs + 30_000) },
          });
        }
        return [
          { time: new Date(m15Bar1345), open: 2650, high: 2652, low: 2649, close: 2651 },
          { time: new Date(m15Bar1400), open: 2651, high: 2653, low: 2650, close: 2652 },
        ];
      },
    };

    const provider = new MetaApiMarketDataProvider({
      token: 'tok',
      accountId: 'acc-429',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      minRequestGapMs: 0,
      clientFactory: () => ({
        metatraderAccountApi: {
          async getAccount() {
            getAccountCalls++;
            return fakeAccount;
          },
        },
      }),
      nowFn: () => nowMs,
    });

    await provider.connect();
    expect(getAccountCalls).toBe(1);

    const initial = await provider.getCandles('M15', 100);
    expect(initial).toHaveLength(2);

    // Advance past bar close and simulate 429 -> must NOT reconnect and MUST return cached candles
    nowMs = m15Bar1400 + 30 * 60_000 + 5000;
    shouldFail429 = true;
    const fallback = await provider.getCandles('M15', 100);
    expect(fallback).toHaveLength(2);
    expect(getAccountCalls).toBe(1);
    expect(provider.getResourceUsage().total429Count).toBe(1);
    expect(provider.getResourceUsage().cooldownRemainingSec).toBe(30);
  });

  it('handles weekend undeploy & Monday redeploy schedule safely when undeployOnWeekend=true', async () => {
    // Saturday 05:14 WIB (2026-12-05T22:14:00Z is Sun; let's use exact Sat 05:14 WIB = Fri 22:14 UTC)
    expect(isWithinWeekendUndeployWindowWib(Date.parse('2026-12-04T22:14:00Z'))).toBe(false);
    // Saturday 05:15 WIB = Fri 22:15 UTC -> inside undeploy window
    expect(isWithinWeekendUndeployWindowWib(Date.parse('2026-12-04T22:15:00Z'))).toBe(true);
    // Sunday -> inside undeploy window
    expect(isWithinWeekendUndeployWindowWib(Date.parse('2026-12-06T08:00:00Z'))).toBe(true);
    // Monday 04:44 WIB = Sun 21:44 UTC -> inside undeploy window
    expect(isWithinWeekendUndeployWindowWib(Date.parse('2026-12-06T21:44:00Z'))).toBe(true);
    // Monday 04:45 WIB = Sun 21:45 UTC -> outside (ready to redeploy 15m before open)
    expect(isWithinWeekendUndeployWindowWib(Date.parse('2026-12-06T21:45:00Z'))).toBe(false);

    let nowMs = Date.parse('2026-12-04T22:10:00Z'); // Sat 05:10 WIB
    let deployCalls = 0;
    let undeployCalls = 0;
    let accountState = 'DEPLOYED';

    const account: MetaApiAccountHandle = {
      get state() {
        return accountState;
      },
      async deploy() {
        deployCalls++;
        accountState = 'DEPLOYED';
      },
      async undeploy() {
        undeployCalls++;
        accountState = 'UNDEPLOYED';
      },
      async waitConnected() {},
      getRPCConnection() {
        return {
          async connect() {},
          async waitSynchronized() {},
          async close() {},
          async getSymbols() {
            return ['XAUUSD'];
          },
          async getSymbolSpecification() {
            return { symbol: 'XAUUSD', contractSize: 100, tickSize: 0.01, digits: 2 };
          },
          async getSymbolPrice() {
            return { bid: 2650, ask: 2650.2 };
          },
          async getAccountInformation() {
            return { balance: 1000, equity: 1000, currency: 'USD' };
          },
        };
      },
      async getHistoricalCandles() {
        return [];
      },
    };

    const provider = new MetaApiMarketDataProvider({
      token: 'tok',
      accountId: 'acc-wknd',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      minRequestGapMs: 0,
      undeployOnWeekend: true,
      clientFactory: () => ({
        metatraderAccountApi: {
          async getAccount() {
            return account;
          },
        },
      }),
      nowFn: () => nowMs,
    });

    await provider.connect();
    expect(provider.isHealthy()).toBe(true);
    expect(undeployCalls).toBe(0);

    // Move into weekend undeploy window (Sat 05:16 WIB)
    nowMs = Date.parse('2026-12-04T22:16:00Z');
    await provider.onMarketScheduleCheck(nowMs);
    expect(undeployCalls).toBe(1);
    expect(provider.isHealthy()).toBe(false);
    expect(provider.getResourceUsage().weekendUndeployed).toBe(true);

    // Move to Monday 04:46 WIB -> triggers deploy & reconnect
    nowMs = Date.parse('2026-12-06T21:46:00Z');
    await provider.onMarketScheduleCheck(nowMs);
    expect(deployCalls).toBe(1);
    expect(provider.isHealthy()).toBe(true);
    expect(provider.getResourceUsage().weekendUndeployed).toBe(false);
  });

  it('loads MetaApi limit env defaults and formats resource usage in /feed', () => {
    const cfg = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'metaapi',
      METAAPI_TOKEN: 'test-tok',
      METAAPI_ACCOUNT_ID: 'test-acc',
      TELEGRAM_BOT_TOKEN: 'tg-tok',
      ALLOWED_TELEGRAM_CHAT_ID: '12345',
    });

    expect(cfg.metaApiUseStreaming).toBe(true);
    expect(cfg.metaApiQuoteIntervalMs).toBe(5000);
    expect(cfg.metaApiMaxRestCallsPerMinute).toBe(15);
    expect(cfg.metaApiMaxRestCallsPerHour).toBe(180);
    expect(cfg.metaApiMaxRestCallsPerDay).toBe(1500);
    expect(cfg.metaApiMinRequestGapMs).toBe(350);
    expect(cfg.metaApiAccountCacheSeconds).toBe(300);
    expect(cfg.metaApiAutoDeploy).toBe(true);
    expect(cfg.metaApiUndeployOnWeekend).toBe(false);

    const monitor = new FeedHealthMonitor({
      providerName: 'metaapi',
      symbol: 'XAUUSDm',
    });
    const text = formatFeedStatusMessage(monitor.getSnapshot(), undefined, {
      mode: 'STREAMING + CACHE',
      callsLastMinute: 2,
      maxCallsPerMinute: 15,
      callsLastHour: 14,
      maxCallsPerHour: 180,
      callsToday: 42,
      maxCallsPerDay: 1500,
      cacheHits: 120,
      cooldownRemainingSec: 0,
      total429Count: 0,
    });
    expect(text).toContain('Proteksi Resource &amp; Kuota API');
    expect(text).toContain('STREAMING + CACHE');
    expect(text).toContain('2/15');
    expect(text).toContain('14/180');
    expect(text).toContain('42/1500');
    expect(text).toContain('120x');
  });
});
