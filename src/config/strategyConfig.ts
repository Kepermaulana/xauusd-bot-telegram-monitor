/**
 * Centralized trading strategy & operational thresholds.
 * Keeps indicator periods, RSI zones, RRR targets, and timeouts in one place.
 */
export const STRATEGY_CONFIG = {
  indicators: {
    emaFastPeriod: 50,
    emaSlowPeriod: 200,
    rsiPeriod: 14,
    atrPeriod: 14,
  },
  minCandles: {
    m15: 205,
    h1: 200,
    h4: 200,
  },
  advisory: {
    rsiMin: 35,
    rsiMax: 65,
    pullbackAtrMultiplier: 1.25,
    minPullbackUsd: 2.5,
    recentSwingLookback: 12,
  },
  rsiFilter: {
    buyMax: 70,
    buyHealthyMin: 35,
    buyHealthyMax: 55,
    buyOversoldExitMax: 60,
    sellMin: 30,
    sellHealthyMin: 45,
    sellHealthyMax: 65,
    sellOverboughtExitMin: 40,
  },
  impulse: {
    lookbackBars: 16,
    atrMultiplier: 1.2,
  },
  sr: {
    zoneToleranceAtrMultiplier: 0.35,
    minZoneToleranceUsd: 0.25,
    minClusterRadiusUsd: 1.5,
    h4Lookback: 100,
    h1Lookback: 120,
    maxLevelsReturned: 4,
  },
  risk: {
    tier1MinRrr: 2.0,
    tier2MinRrr: 1.5,
    tier2RiskMultiplier: 0.5,
    tp2RrrMultiplier: 3.0,
    slAtrBufferMultiplier: 0.5,
    slMinBufferUsd: 0.5,
    slFallbackAtrMultiplier: 1.5,
    slFallbackMinUsd: 2.0,
  },
  retest: {
    fibLow: 0.382,
    fibHigh: 0.618,
    proximityAtrMultiplier: 1.25,
  },
  confluence: {
    minScore: 60,
    strongScore: 75,
    maxTrendAndMacroScore: 35,
    maxLocationAndBosScore: 35,
    maxTriggerAndRsiScore: 30,
  },
  operations: {
    feedAlertCooldownMinutes: 15,
    calendarCacheTtlMs: 4 * 60 * 60 * 1000,
    calendarFetchTimeoutMs: 4500,
    quickChartTimeoutMs: 8000,
    quickChartDisplayCandles: 55,
  },
} as const;
