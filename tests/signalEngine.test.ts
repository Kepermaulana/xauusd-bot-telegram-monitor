import { describe, expect, it } from 'vitest';
import { buildLiveAdvisory, SignalEngine } from '../src/engine/SignalEngine.js';
import { calculateEMA } from '../src/indicators/technical.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';

function buildTrendingCandles(
  count: number,
  startPrice: number,
  stepPerBar: number,
  tfMs: number
): Candle[] {
  const baseTime = 1_760_000_000_000;
  return Array.from({ length: count }, (_, i) => {
    const open = startPrice + i * stepPerBar;
    const close = open + stepPerBar * 0.8;
    const high = Math.max(open, close) + 1.2;
    const low = Math.min(open, close) - 1.2;
    return {
      timeMs: baseTime + i * tfMs,
      open,
      high,
      low,
      close,
      volume: 500,
    };
  });
}

function buildBullishPullbackM15(): Candle[] {
  const tfMs = TIMEFRAME_MS.M15;
  const candles = buildTrendingCandles(220, 2600, 0.25, tfMs);

  // Compute EMA50 up to index 216 so we can place a clean pullback + Bullish Engulfing at index 218 (last closed)
  const closes = candles.slice(0, 217).map((c) => c.close);
  const ema50List = calculateEMA(closes, 50);
  const ema50 = ema50List[ema50List.length - 1]!;

  // Index 217: bearish pullback candle touching EMA50
  candles[217] = {
    timeMs: candles[217].timeMs,
    open: ema50 + 2.2,
    high: ema50 + 2.5,
    low: ema50 - 0.2,
    close: ema50 + 0.3,
    volume: 600,
  };

  // Index 218 (latest closed candle): bullish engulfing off EMA50
  candles[218] = {
    timeMs: candles[218].timeMs,
    open: ema50 + 0.1,
    high: ema50 + 3.2,
    low: ema50 - 0.3,
    close: ema50 + 2.9,
    volume: 950,
  };

  // Index 219: currently forming candle (must be ignored by anti-repainting engine)
  candles[219] = {
    timeMs: candles[219].timeMs,
    open: ema50 + 2.9,
    high: ema50 + 3.1,
    low: ema50 + 2.5,
    close: ema50 + 2.7,
    volume: 100,
  };

  return candles;
}

function buildBearishPullbackM15(): Candle[] {
  const tfMs = TIMEFRAME_MS.M15;
  const candles = buildTrendingCandles(220, 2720, -0.25, tfMs);

  const closes = candles.slice(0, 217).map((c) => c.close);
  const ema50List = calculateEMA(closes, 50);
  const ema50 = ema50List[ema50List.length - 1]!;

  // Index 217: bullish pullback candle up to EMA50
  candles[217] = {
    timeMs: candles[217].timeMs,
    open: ema50 - 2.2,
    high: ema50 + 0.2,
    low: ema50 - 2.5,
    close: ema50 - 0.3,
    volume: 600,
  };

  // Index 218 (latest closed candle): bearish engulfing off EMA50
  candles[218] = {
    timeMs: candles[218].timeMs,
    open: ema50 - 0.1,
    high: ema50 + 0.3,
    low: ema50 - 3.2,
    close: ema50 - 2.9,
    volume: 950,
  };

  // Index 219: forming candle
  candles[219] = {
    timeMs: candles[219].timeMs,
    open: ema50 - 2.9,
    high: ema50 - 2.5,
    low: ema50 - 3.1,
    close: ema50 - 2.7,
    volume: 100,
  };

  return candles;
}

describe('SignalEngine (Multi-Timeframe Confluence & Deduplication)', () => {
  const baseTick: MarketTick = {
    symbol: 'XAUUSD',
    bid: 2652.0,
    ask: 2652.25,
    spreadPoints: 25,
    timestampMs: 1_760_100_000_000,
  };

  it('emits BUY signal when H4/H1 uptrend aligns with M15 pullback + Bullish Engulfing', () => {
    const engine = new SignalEngine({ cooldownMinutes: 30 });
    const h4 = buildTrendingCandles(220, 2520, 0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    const res = engine.evaluate({
      symbol: 'XAUUSD',
      tick: baseTick,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: 1_760_100_000_000,
    });

    expect(res.signal).not.toBeNull();
    expect(res.signal!.side).toBe('BUY');
    expect(res.signal!.stopLoss).toBeLessThan(res.signal!.entry);
    expect(res.signal!.takeProfit1).toBeGreaterThan(res.signal!.entry);
    expect(res.signal!.takeProfit2).toBeGreaterThan(res.signal!.takeProfit1);
    expect(res.signal!.rrr).toBeGreaterThanOrEqual(1.5);
  });

  it('emits SELL signal when H4/H1 downtrend aligns with M15 pullback + Bearish Engulfing', () => {
    const engine = new SignalEngine({ cooldownMinutes: 30 });
    const h4 = buildTrendingCandles(220, 2820, -0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2760, -0.35, TIMEFRAME_MS.H1);
    const m15 = buildBearishPullbackM15();

    const res = engine.evaluate({
      symbol: 'XAUUSD',
      tick: { ...baseTick, bid: 2668.0, ask: 2668.25 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: 1_760_100_000_000,
    });

    expect(res.signal).not.toBeNull();
    expect(res.signal!.side).toBe('SELL');
    expect(res.signal!.stopLoss).toBeGreaterThan(res.signal!.entry);
    expect(res.signal!.takeProfit1).toBeLessThan(res.signal!.entry);
  });

  it('blocks signal when spread exceeds MAX_SPREAD_POINTS', () => {
    const engine = new SignalEngine({ cooldownMinutes: 30 });
    const h4 = buildTrendingCandles(220, 2520, 0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    const res = engine.evaluate({
      symbol: 'XAUUSD',
      tick: { ...baseTick, spreadPoints: 80 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
    });

    expect(res.signal).toBeNull();
    expect(res.rejectedReason).toMatch(/Spread terlalu lebar/);
  });

  it('deduplicates repeated evaluations on the same closed candle and respects cooldown', () => {
    const engine = new SignalEngine({ cooldownMinutes: 30 });
    const h4 = buildTrendingCandles(220, 2520, 0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    const first = engine.evaluate({
      symbol: 'XAUUSD',
      tick: baseTick,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: 1_760_100_000_000,
    });
    expect(first.signal).not.toBeNull();

    // Same closed candle -> rejected by deduplication
    const second = engine.evaluate({
      symbol: 'XAUUSD',
      tick: baseTick,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: 1_760_100_005_000,
    });
    expect(second.signal).toBeNull();
    expect(second.rejectedReason).toMatch(/dedup/);

    // Next candle within 15 minutes (< 30 min cooldown) -> rejected by cooldown
    const nextM15 = [...m15, { ...m15[m15.length - 1], timeMs: m15[m15.length - 1].timeMs + TIMEFRAME_MS.M15 }];
    const third = engine.evaluate({
      symbol: 'XAUUSD',
      tick: baseTick,
      m15Candles: nextM15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: 1_760_100_900_000, // +15 min
    });
    expect(third.signal).toBeNull();
    expect(third.rejectedReason).toMatch(/cooldown/);
  });

  it('produces actionable BUY live advisory with trade plan when confluence aligns', () => {
    const h4 = buildTrendingCandles(220, 2520, 0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    const advisory = buildLiveAdvisory({
      tick: baseTick,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
    });

    expect(advisory.action).toBe('BUY');
    expect(advisory.plan).not.toBeNull();
    expect(advisory.plan!.stopLoss).toBeLessThan(advisory.plan!.entry);
  });
});
