import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { Candle, roundPrice } from '../providers/IMarketDataProvider.js';

export interface SRDetectionResult {
  supports: number[];
  resistances: number[];
  nearestSupport: number | null;
  nearestResistance: number | null;
  zoneTolerance: number;
  isAtSupport: boolean;
  isAtResistance: boolean;
}

function extractPivotLevels(candles: Candle[]): { highs: number[]; lows: number[] } {
  const highs: number[] = [];
  const lows: number[] = [];

  if (candles.length < 5) {
    return { highs, lows };
  }

  for (let i = 2; i < candles.length - 2; i++) {
    const c = candles[i];
    if (
      c.high > candles[i - 1].high &&
      c.high >= candles[i - 2].high &&
      c.high > candles[i + 1].high &&
      c.high >= candles[i + 2].high
    ) {
      highs.push(c.high);
    }
    if (
      c.low < candles[i - 1].low &&
      c.low <= candles[i - 2].low &&
      c.low < candles[i + 1].low &&
      c.low <= candles[i + 2].low
    ) {
      lows.push(c.low);
    }
  }

  return { highs, lows };
}

export function clusterPivotLevels(levels: number[], clusterThreshold: number): number[] {
  const sorted = [...levels].sort((a, b) => a - b);
  const clustered: number[] = [];
  for (const level of sorted) {
    const prev = clustered[clustered.length - 1];
    if (prev === undefined || Math.abs(level - prev) > clusterThreshold) {
      clustered.push(roundPrice(level, 2));
    } else {
      clustered[clustered.length - 1] = roundPrice((prev + level) / 2, 2);
    }
  }
  return clustered;
}

/**
 * Detects Support & Resistance zones from H4 and H1 pivot clusters
 * using zone tolerance = ATR(14) * 0.35.
 */
export function detectH4H1SupportResistance(params: {
  h4Candles: Candle[];
  h1Candles: Candle[];
  referencePrice: number;
  atr14: number;
  probeCandle?: Candle | null;
}): SRDetectionResult {
  const zoneTolerance = roundPrice(
    Math.max(
      STRATEGY_CONFIG.sr.minZoneToleranceUsd,
      params.atr14 * STRATEGY_CONFIG.sr.zoneToleranceAtrMultiplier
    ),
    2
  );
  const clusterRadius = Math.max(zoneTolerance, STRATEGY_CONFIG.sr.minClusterRadiusUsd);

  const h4Slice = params.h4Candles.slice(-STRATEGY_CONFIG.sr.h4Lookback);
  const h1Slice = params.h1Candles.slice(-STRATEGY_CONFIG.sr.h1Lookback);

  const h4Pivots = extractPivotLevels(h4Slice);
  const h1Pivots = extractPivotLevels(h1Slice);

  const allHighs = [...h4Pivots.highs, ...h1Pivots.highs];
  const allLows = [...h4Pivots.lows, ...h1Pivots.lows];

  const clusteredSupports = clusterPivotLevels(
    allLows.filter((lvl) => lvl <= params.referencePrice),
    clusterRadius
  )
    .filter((lvl) => lvl <= params.referencePrice)
    .sort((a, b) => b - a);

  const clusteredResistances = clusterPivotLevels(
    allHighs.filter((lvl) => lvl >= params.referencePrice),
    clusterRadius
  )
    .filter((lvl) => lvl >= params.referencePrice)
    .sort((a, b) => a - b);

  const nearestSupport = clusteredSupports[0] ?? null;
  const nearestResistance = clusteredResistances[0] ?? null;

  const candleLow = params.probeCandle
    ? Math.min(params.probeCandle.low, params.referencePrice)
    : params.referencePrice;
  const candleHigh = params.probeCandle
    ? Math.max(params.probeCandle.high, params.referencePrice)
    : params.referencePrice;

  const isAtSupport =
    nearestSupport !== null &&
    ((candleLow <= nearestSupport + zoneTolerance &&
      candleHigh >= nearestSupport - zoneTolerance) ||
      Math.abs(params.referencePrice - nearestSupport) <= zoneTolerance);

  const isAtResistance =
    nearestResistance !== null &&
    ((candleHigh >= nearestResistance - zoneTolerance &&
      candleLow <= nearestResistance + zoneTolerance) ||
      Math.abs(params.referencePrice - nearestResistance) <= zoneTolerance);

  return {
    supports: clusteredSupports.slice(0, STRATEGY_CONFIG.sr.maxLevelsReturned),
    resistances: clusteredResistances.slice(0, STRATEGY_CONFIG.sr.maxLevelsReturned),
    nearestSupport,
    nearestResistance,
    zoneTolerance,
    isAtSupport,
    isAtResistance,
  };
}
