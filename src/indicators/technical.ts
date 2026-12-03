import { Candle, roundPrice } from '../providers/IMarketDataProvider.js';

export interface SupportResistanceLevels {
  supports: number[];
  resistances: number[];
  nearestSupport: number | null;
  nearestResistance: number | null;
}

export interface PriceActionSignal {
  bullishEngulfing: boolean;
  bearishEngulfing: boolean;
  bullishPinBar: boolean;
  bearishPinBar: boolean;
  hammer: boolean;
  shootingStar: boolean;
}

/**
 * Computes Exponential Moving Average (EMA) aligned with input array length.
 * Indices prior to (period - 1) return null.
 */
export function calculateEMA(values: number[], period: number): (number | null)[] {
  if (period <= 0) {
    throw new Error('EMA period must be positive');
  }
  const result: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) {
    return result;
  }

  let sum = 0;
  for (let i = 0; i < period; i++) {
    sum += values[i];
  }
  let ema = sum / period;
  result[period - 1] = ema;

  const k = 2 / (period + 1);
  for (let i = period; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
    result[i] = ema;
  }

  return result;
}

/**
 * Computes Wilder's Relative Strength Index (RSI) aligned with input array length.
 */
export function calculateRSI(closes: number[], period = 14): (number | null)[] {
  if (period <= 0) {
    throw new Error('RSI period must be positive');
  }
  const result: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) {
    return result;
  }

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) {
      gainSum += diff;
    } else {
      lossSum += Math.abs(diff);
    }
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;

  result[period] = computeRsiValue(avgGain, avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;

    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = computeRsiValue(avgGain, avgLoss);
  }

  return result;
}

function computeRsiValue(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0 && avgGain === 0) {
    return 50;
  }
  if (avgLoss === 0) {
    return 100;
  }
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

/**
 * Computes Wilder's Average True Range (ATR) aligned with candles length.
 */
export function calculateATR(candles: Candle[], period = 14): (number | null)[] {
  if (period <= 0) {
    throw new Error('ATR period must be positive');
  }
  const result: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length < period) {
    return result;
  }

  const trueRanges: number[] = candles.map((c, idx) => {
    if (idx === 0) {
      return c.high - c.low;
    }
    const prevClose = candles[idx - 1].close;
    return Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose)
    );
  });

  let trSum = 0;
  for (let i = 0; i < period; i++) {
    trSum += trueRanges[i];
  }
  let atr = trSum / period;
  result[period - 1] = atr;

  for (let i = period; i < candles.length; i++) {
    atr = (atr * (period - 1) + trueRanges[i]) / period;
    result[i] = atr;
  }

  return result;
}

/**
 * Detects nearest Support & Resistance zones from recent pivot highs/lows.
 */
export function detectSupportResistance(
  candles: Candle[],
  lookback = 80,
  clusterThresholdUsd = 2.0
): SupportResistanceLevels {
  if (candles.length < 5) {
    return {
      supports: [],
      resistances: [],
      nearestSupport: null,
      nearestResistance: null,
    };
  }

  const slice = candles.slice(Math.max(0, candles.length - lookback));
  const currentPrice = slice[slice.length - 1].close;

  const rawHighs: number[] = [];
  const rawLows: number[] = [];

  for (let i = 1; i < slice.length - 1; i++) {
    if (slice[i].high > slice[i - 1].high && slice[i].high > slice[i + 1].high) {
      rawHighs.push(slice[i].high);
    }
    if (slice[i].low < slice[i - 1].low && slice[i].low < slice[i + 1].low) {
      rawLows.push(slice[i].low);
    }
  }

  const clusterLevels = (levels: number[]): number[] => {
    const sorted = [...levels].sort((a, b) => a - b);
    const clustered: number[] = [];
    for (const lvl of sorted) {
      const last = clustered[clustered.length - 1];
      if (last === undefined || Math.abs(lvl - last) > clusterThresholdUsd) {
        clustered.push(roundPrice(lvl));
      } else {
        clustered[clustered.length - 1] = roundPrice((last + lvl) / 2);
      }
    }
    return clustered;
  };

  const supports = clusterLevels(rawLows.filter((l) => l < currentPrice)).sort((a, b) => b - a);
  const resistances = clusterLevels(rawHighs.filter((h) => h > currentPrice)).sort((a, b) => a - b);

  return {
    supports: supports.slice(0, 3),
    resistances: resistances.slice(0, 3),
    nearestSupport: supports[0] ?? null,
    nearestResistance: resistances[0] ?? null,
  };
}

/**
 * Evaluates classic Price Action candlestick triggers on a closed candle.
 */
export function detectPriceAction(prev: Candle, current: Candle): PriceActionSignal {
  const prevBodyLow = Math.min(prev.open, prev.close);
  const prevBodyHigh = Math.max(prev.open, prev.close);
  const currBodyLow = Math.min(current.open, current.close);
  const currBodyHigh = Math.max(current.open, current.close);

  const isPrevBearish = prev.close < prev.open;
  const isPrevBullish = prev.close > prev.open;
  const isCurrBullish = current.close > current.open;
  const isCurrBearish = current.close < current.open;

  const bullishEngulfing =
    isPrevBearish &&
    isCurrBullish &&
    currBodyLow <= prevBodyLow &&
    currBodyHigh >= prevBodyHigh &&
    currBodyHigh - currBodyLow > prevBodyHigh - prevBodyLow;

  const bearishEngulfing =
    isPrevBullish &&
    isCurrBearish &&
    currBodyLow <= prevBodyLow &&
    currBodyHigh >= prevBodyHigh &&
    currBodyHigh - currBodyLow > prevBodyHigh - prevBodyLow;

  const totalRange = current.high - current.low;
  const bodySize = Math.abs(current.close - current.open);
  const upperWick = current.high - currBodyHigh;
  const lowerWick = currBodyLow - current.low;

  const hasValidRange = totalRange > 0;
  const smallBody = hasValidRange && bodySize <= totalRange * 0.35;

  const bullishPinBar =
    smallBody &&
    lowerWick >= bodySize * 2 &&
    lowerWick >= totalRange * 0.55 &&
    upperWick <= totalRange * 0.25;

  const bearishPinBar =
    smallBody &&
    upperWick >= bodySize * 2 &&
    upperWick >= totalRange * 0.55 &&
    lowerWick <= totalRange * 0.25;

  const hammer = bullishPinBar;
  const shootingStar = bearishPinBar;

  return {
    bullishEngulfing,
    bearishEngulfing,
    bullishPinBar,
    bearishPinBar,
    hammer,
    shootingStar,
  };
}

export function describeBullishPattern(pa: PriceActionSignal): string | null {
  if (pa.bullishEngulfing) return 'Bullish Engulfing';
  if (pa.hammer || pa.bullishPinBar) return 'Hammer / Bullish Pin Bar';
  return null;
}

export function describeBearishPattern(pa: PriceActionSignal): string | null {
  if (pa.bearishEngulfing) return 'Bearish Engulfing';
  if (pa.shootingStar || pa.bearishPinBar) return 'Shooting Star';
  return null;
}

export function getLatestDefined(values: (number | null)[]): number | null {
  for (let i = values.length - 1; i >= 0; i--) {
    const val = values[i];
    if (val !== null) {
      return val;
    }
  }
  return null;
}
