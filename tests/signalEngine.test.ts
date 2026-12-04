import { describe, expect, it } from 'vitest';
import { formatLiveMonitorMessage } from '../src/bot/formatters.js';
import {
  buildLiveAdvisory,
  buildMarketOverview,
  classifyTrend,
} from '../src/engine/liveAdvisory.js';
import { evaluateBlackoutWindow } from '../src/engine/economicCalendar.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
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

  it('syncs /live advisory with NEWS_BLACKOUT, OVEREXTENDED, and POST-NEWS MOMENTUM guards', () => {
    const h4 = buildTrendingCandles(220, 3500, 0.5, TIMEFRAME_MS.H4);
    const h1 = buildTrendingCandles(220, 3550, 0.35, TIMEFRAME_MS.H1);
    const releaseMs = Date.parse('2026-12-04T13:30:00Z'); // 20:30 WIB
    const m15Base = Date.parse('2026-12-04T06:00:00Z');
    const m15: Candle[] = Array.from({ length: 32 }, (_, i) => ({
      timeMs: m15Base + i * TIMEFRAME_MS.M15,
      open: 3638,
      high: 3641,
      low: 3636,
      close: 3639,
      volume: 500,
    }));

    const events = [
      {
        id: 'nfp-1',
        title: 'Non-Farm Employment Change',
        country: 'USD',
        impact: 'High' as const,
        timeMs: releaseMs,
        timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
      },
    ];

    // 1. Phase 1 News Blackout (20:25 WIB)
    const blackoutCal = evaluateBlackoutWindow(events, releaseMs - 5 * 60_000);
    const blackoutAdv = buildLiveAdvisory({
      tick: { ...baseTick, bid: 3639.5, ask: 3639.7, timestampMs: releaseMs - 5 * 60_000 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      quantContext: { calendar: blackoutCal, nowMs: releaseMs - 5 * 60_000 },
    });
    expect(blackoutAdv.action).toBe('WAIT');
    expect(blackoutAdv.quantMeta?.guardTag).toBe('NEWS_BLACKOUT');
    expect(formatLiveMonitorMessage(blackoutAdv, 5)).toContain('NEWS BLACKOUT');

    // 2. Overextended > 2.5x H1 ATR from VWAP (3696 vs VWAP ~3638.5, H1 ATR ~2.68)
    const ovAdv = buildLiveAdvisory({
      tick: { ...baseTick, bid: 3696.0, ask: 3696.2, timestampMs: releaseMs + 40 * 60_000 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      quantContext: { nowMs: releaseMs + 40 * 60_000 },
    });
    expect(ovAdv.action).toBe('WAIT');
    expect(ovAdv.quantMeta?.guardTag).toBe('OVEREXTENDED');
    expect(formatLiveMonitorMessage(ovAdv, 5)).toContain('OVEREXTENDED');

    // 3. Phase 2 Post-News Momentum at 20:36 WIB with closed M5 breakout & safe extension
    const t2036 = releaseMs + 6 * 60_000;
    const m5: Candle[] = [
      ...Array.from({ length: 16 }, (_, i) => ({
        timeMs: releaseMs - (16 - i) * TIMEFRAME_MS.M5,
        open: 3638.5,
        high: 3640.5,
        low: 3636.5,
        close: 3639.0,
        volume: 450,
      })),
      {
        timeMs: releaseMs,
        open: 3639.2,
        high: 3643.2,
        low: 3638.8,
        close: 3642.8,
        volume: 1600,
      },
    ];
    const micro = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      micro.recordTick({
        bid: 3642.5 + i * 0.05,
        ask: 3642.7 + i * 0.05,
        spreadPoints: 20,
        timestampMs: t2036 - (6 - i) * 30_000,
      });
    }
    const postCal = evaluateBlackoutWindow(events, t2036);
    const postAdv = buildLiveAdvisory({
      tick: { ...baseTick, bid: 3642.8, ask: 3643.0, spreadPoints: 20, timestampMs: t2036 },
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      quantContext: {
        m5Candles: m5,
        calendar: postCal,
        tickMicrostructure: micro.analyze({ maxSpreadPoints: 45, nowMs: t2036 }),
        nowMs: t2036,
      },
    });
    expect(postAdv.action).toBe('BUY');
    expect(postAdv.quantMeta?.guardTag).toBe('POST_NEWS_MOMENTUM');
    expect(formatLiveMonitorMessage(postAdv, 5)).toContain('POST-NEWS MOMENTUM BUY');
  });
});
