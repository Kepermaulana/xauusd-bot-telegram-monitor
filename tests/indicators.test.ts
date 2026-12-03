import { describe, expect, it } from 'vitest';
import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  detectPriceAction,
  detectSupportResistance,
  getLatestDefined,
} from '../src/indicators/technical.js';
import { Candle } from '../src/providers/IMarketDataProvider.js';

function makeCandle(
  timeMs: number,
  open: number,
  high: number,
  low: number,
  close: number
): Candle {
  return { timeMs, open, high, low, close, volume: 100 };
}

describe('Technical Indicators', () => {
  it('calculates EMA accurately with initial SMA seed', () => {
    const values = [10, 11, 12, 13, 14, 15];
    const ema3 = calculateEMA(values, 3);

    expect(ema3[0]).toBeNull();
    expect(ema3[1]).toBeNull();
    expect(ema3[2]).toBeCloseTo(11, 5); // (10+11+12)/3
    expect(ema3[3]).toBeCloseTo(12, 5); // 13*0.5 + 11*0.5
    expect(ema3[4]).toBeCloseTo(13, 5); // 14*0.5 + 12*0.5
    expect(ema3[5]).toBeCloseTo(14, 5);
  });

  it('calculates RSI(14) near 100 on monotonic uptrend and near 0 on monotonic downtrend', () => {
    const rising = Array.from({ length: 30 }, (_, i) => 2600 + i * 2);
    const falling = Array.from({ length: 30 }, (_, i) => 2700 - i * 2);

    const rsiUp = getLatestDefined(calculateRSI(rising, 14));
    const rsiDown = getLatestDefined(calculateRSI(falling, 14));

    expect(rsiUp).toBe(100);
    expect(rsiDown).toBe(0);
  });

  it('calculates ATR(14) properly across candles', () => {
    const candles: Candle[] = Array.from({ length: 20 }, (_, i) => {
      const base = 2640 + i;
      return makeCandle(i * 60_000, base, base + 3, base - 1, base + 1);
    });

    const atr = calculateATR(candles, 14);
    expect(atr[12]).toBeNull();
    expect(atr[13]).not.toBeNull();
    expect(getLatestDefined(atr)!).toBeCloseTo(4, 1);
  });

  it('detects bullish engulfing and bullish pin bar price action', () => {
    const prevBear = makeCandle(1, 2652, 2653, 2649, 2650);
    const currBullEngulf = makeCandle(2, 2649.5, 2654, 2649, 2653.5);
    const engulfResult = detectPriceAction(prevBear, currBullEngulf);
    expect(engulfResult.bullishEngulfing).toBe(true);

    const pinBar = makeCandle(3, 2651, 2651.5, 2644, 2651.4);
    const pinResult = detectPriceAction(prevBear, pinBar);
    expect(pinResult.bullishPinBar).toBe(true);
  });

  it('detects nearest support and resistance levels from pivots', () => {
    const candles: Candle[] = [
      makeCandle(1, 2645, 2646, 2644, 2645),
      makeCandle(2, 2645, 2646, 2640, 2641), // pivot low 2640
      makeCandle(3, 2641, 2648, 2641, 2647),
      makeCandle(4, 2647, 2658, 2647, 2655), // pivot high 2658
      makeCandle(5, 2655, 2656, 2648, 2650),
      makeCandle(6, 2650, 2652, 2649, 2651),
    ];

    const sr = detectSupportResistance(candles);
    expect(sr.nearestSupport).toBe(2640);
    expect(sr.nearestResistance).toBe(2658);
  });
});
