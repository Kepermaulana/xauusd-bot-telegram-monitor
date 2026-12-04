import { describe, expect, it } from 'vitest';
import {
  buildLiveAdvisory,
  buildMarketOverview,
  classifyTrend,
} from '../src/engine/liveAdvisory.js';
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

  const closes = candles.slice(0, 217).map((c) => c.close);
  const ema50List = calculateEMA(closes, 50);
  const ema50 = ema50List[ema50List.length - 1]!;

  candles[217] = {
    timeMs: candles[217].timeMs,
    open: ema50 + 2.2,
    high: ema50 + 2.5,
    low: ema50 - 0.2,
    close: ema50 + 0.3,
    volume: 600,
  };

  candles[218] = {
    timeMs: candles[218].timeMs,
    open: ema50 + 0.1,
    high: ema50 + 3.2,
    low: ema50 - 0.3,
    close: ema50 + 2.9,
    volume: 950,
  };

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

  candles[217] = {
    timeMs: candles[217].timeMs,
    open: ema50 - 2.2,
    high: ema50 + 0.2,
    low: ema50 - 2.5,
    close: ema50 - 0.3,
    volume: 600,
  };

  candles[218] = {
    timeMs: candles[218].timeMs,
    open: ema50 - 0.1,
    high: ema50 + 0.3,
    low: ema50 - 3.2,
    close: ema50 - 2.9,
    volume: 950,
  };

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

describe('LiveAdvisory & MarketOverview (Unified S/R & RiskEngine)', () => {
  const baseTick: MarketTick = {
    symbol: 'XAUUSD',
    bid: 2652.0,
    ask: 2652.25,
    spreadPoints: 25,
    timestampMs: 1_760_100_000_000,
  };

  it('produces actionable BUY live advisory when H4/H1 uptrend aligns with M15 pullback + Bullish Engulfing', () => {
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
    expect(advisory.plan!.takeProfit1).toBeGreaterThan(advisory.plan!.entry);
    expect(advisory.plan!.rrr).toBeGreaterThanOrEqual(1.5);
  });

  it('produces actionable SELL live advisory when H4/H1 downtrend aligns with M15 pullback + Bearish Engulfing', () => {
    const h4 = buildTrendingCandles(220, 2820, -0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2760, -0.35, TIMEFRAME_MS.H1);
    const m15 = buildBearishPullbackM15();

    const advisory = buildLiveAdvisory({
      tick: { ...baseTick, bid: 2668.0, ask: 2668.25 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
    });

    expect(advisory.action).toBe('SELL');
    expect(advisory.plan).not.toBeNull();
    expect(advisory.plan!.stopLoss).toBeGreaterThan(advisory.plan!.entry);
    expect(advisory.plan!.takeProfit1).toBeLessThan(advisory.plan!.entry);
  });

  it('blocks advisory action with WAIT when spread exceeds MAX_SPREAD_POINTS', () => {
    const h4 = buildTrendingCandles(220, 2520, 0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    const advisory = buildLiveAdvisory({
      tick: { ...baseTick, spreadPoints: 80 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
    });

    expect(advisory.action).toBe('WAIT');
    expect(advisory.spreadOk).toBe(false);
    expect(advisory.headline).toMatch(/Spread terlalu lebar/);
  });

  it('returns WAIT & SEE when H4 and H1 trends are not aligned', () => {
    const h4 = buildTrendingCandles(220, 2820, -0.6, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 2580, 0.35, TIMEFRAME_MS.H1);
    const m15 = buildBullishPullbackM15();

    expect(classifyTrend(h4)).toBe('BEARISH');
    expect(classifyTrend(h1)).toBe('BULLISH');

    const overview = buildMarketOverview(baseTick, m15, h1, h4);
    expect(overview.bias).toBe('WAIT & SEE');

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
    expect(advisory.action).toBe('WAIT');
    expect(advisory.plan).toBeNull();
  });
});
