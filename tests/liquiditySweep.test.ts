import { describe, expect, it } from 'vitest';
import {
  detectLiquiditySweep,
  evaluateCandleConviction,
  evaluateVolatilityRegime,
} from '../src/engine/technicalAnalyzer.js';
import { Candle } from '../src/providers/IMarketDataProvider.js';

describe('Liquidity Sweep Detector, Candle Conviction & Volatility Regime', () => {
  it('detects Bullish Liquidity Sweep when lower wick sweeps support by 0.15-0.65x ATR and closes above', () => {
    const atr14 = 4.0; // sweep range: 0.60 - 2.60 USD
    const candles: Candle[] = [
      {
        timeMs: 1_760_100_000_000,
        open: 3741.5,
        high: 3743.0,
        low: 3738.8, // sweeps 3740.0 support by $1.20 (= 0.30 * ATR)
        close: 3742.2, // closes back above 3740.0
        volume: 800,
      },
    ];

    const res = detectLiquiditySweep({
      candles,
      atr14,
      supportLevels: [3740.0],
      resistanceLevels: [3760.0],
    });

    expect(res.confirmed).toBe(true);
    expect(res.side).toBe('BUY');
    expect(res.sweptLevel).toBe(3740.0);
    expect(res.penetrationUsd).toBe(1.2);
  });

  it('detects Bearish Liquidity Sweep when upper wick sweeps resistance by 0.15-0.65x ATR and closes below', () => {
    const atr14 = 4.0;
    const candles: Candle[] = [
      {
        timeMs: 1_760_100_000_000,
        open: 3758.5,
        high: 3761.6, // sweeps 3760.0 resistance by $1.60 (= 0.40 * ATR)
        low: 3757.5,
        close: 3758.0, // closes back below 3760.0
        volume: 850,
      },
    ];

    const res = detectLiquiditySweep({
      candles,
      atr14,
      supportLevels: [3740.0],
      resistanceLevels: [3760.0],
    });

    expect(res.confirmed).toBe(true);
    expect(res.side).toBe('SELL');
    expect(res.sweptLevel).toBe(3760.0);
    expect(res.penetrationUsd).toBe(1.6);
  });

  it('enforces Candle Conviction ratios (body >= 0.55 for Engulfing, wick >= 0.60 for Pin Bar)', () => {
    const prevBear: Candle = { timeMs: 1, open: 3751, high: 3752, low: 3749, close: 3750, volume: 100 };

    // Weak engulfing (huge wicks, body only 2.0 / 10.0 = 0.20 < 0.55) -> rejected
    const weakEngulf: Candle = {
      timeMs: 2,
      open: 3749.5,
      high: 3757.0,
      low: 3747.0,
      close: 3751.5,
      volume: 200,
    };
    expect(evaluateCandleConviction(prevBear, weakEngulf).bullishPattern).toBeNull();

    // Strong engulfing (body 3.5 / 4.5 = 0.78 >= 0.55) -> accepted
    const strongEngulf: Candle = {
      timeMs: 2,
      open: 3749.5,
      high: 3753.5,
      low: 3749.0,
      close: 3753.0,
      volume: 400,
    };
    expect(evaluateCandleConviction(prevBear, strongEngulf).bullishPattern).toBe('Bullish Engulfing');

    // Borderline pin bar (lower wick 5.6 / 10.0 = 0.56 < 0.60) -> rejected by stricter conviction filter
    const weakPin: Candle = {
      timeMs: 3,
      open: 3748.6,
      high: 3753.0,
      low: 3743.0,
      close: 3751.0,
      volume: 200,
    };
    expect(evaluateCandleConviction(prevBear, weakPin).bullishPattern).toBeNull();

    // Strong pin bar (lower wick 7.0 / 10.0 = 0.70 >= 0.60) -> accepted
    const strongPin: Candle = {
      timeMs: 3,
      open: 3750.5,
      high: 3753.0,
      low: 3743.0,
      close: 3752.2,
      volume: 300,
    };
    expect(evaluateCandleConviction(prevBear, strongPin).bullishPattern).toBe(
      'Hammer / Bullish Pin Bar'
    );
  });

  it('flags dead/quiet market when ATR(14) falls below 0.70 * SMA(ATR(14), 50)', () => {
    const atrSeries: (number | null)[] = [
      ...new Array(13).fill(null),
      ...new Array(49).fill(6.0),
      3.5, // 3.5 < 0.70 * 5.95 (= 4.165) -> dead market
    ];

    const regime = evaluateVolatilityRegime(atrSeries, 3.5);
    expect(regime.isDeadMarket).toBe(true);
    expect(regime.atrSma50).not.toBeNull();
    expect(regime.detail).toMatch(/terlalu sepi/);

    const healthy = evaluateVolatilityRegime([...new Array(50).fill(5.0)], 4.8);
    expect(healthy.isDeadMarket).toBe(false);
  });

  it('rejects stale post-crash recovery bars and heavily directional breakdown candles as false Liquidity Sweeps', () => {
    const atr14 = 4.6;
    const support = 3642.82;

    // Post-crash recovery: 20:35 already crashed & closed below 3642.82, then 20:40 opened below and recovered above
    const recoveryAfterCrash: Candle[] = [
      { timeMs: 1_797_600_900_000, open: 3638.42, high: 3641.99, low: 3634.57, close: 3641.56, volume: 0 },
      { timeMs: 1_797_601_200_000, open: 3641.71, high: 3645.69, low: 3641.11, close: 3644.55, volume: 0 },
    ];
    expect(
      detectLiquiditySweep({
        candles: recoveryAfterCrash,
        atr14,
        supportLevels: [support],
        resistanceLevels: [],
        lookbackBars: 2,
      }).confirmed
    ).toBe(false);

    // Heavy bearish breakdown candle later breached further beyond maxPen must not be flagged as Bullish Sweep
    const heavyCrashThenDeeperLow: Candle[] = [
      { timeMs: 1_797_600_600_000, open: 3650.98, high: 3651.46, low: 3636.83, close: 3638.33, volume: 0 },
      { timeMs: 1_797_600_900_000, open: 3638.42, high: 3641.99, low: 3634.57, close: 3641.56, volume: 0 },
    ];
    expect(
      detectLiquiditySweep({
        candles: heavyCrashThenDeeperLow,
        atr14,
        supportLevels: [3638.09],
        resistanceLevels: [],
        lookbackBars: 2,
      }).confirmed
    ).toBe(false);
  });
});
