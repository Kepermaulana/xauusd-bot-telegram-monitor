/**
 * Tier-1 XAU-sensitive USD news keywords.
 * Any USD event with impact === 'High' OR impact === 'Medium' matching these keywords
 * is promoted to TIER1_HIGH and triggers the full 4-Phase Asymmetric News Guard.
 */
export const TIER1_USD_NEWS_KEYWORDS: readonly string[] = [
  'Non-Farm',
  'Nonfarm',
  'NFP',
  'Payroll',
  'Core PCE',
  'PCE Price',
  'CPI',
  'Consumer Price',
  'PPI',
  'Producer Price',
  'Retail Sales',
  'GDP',
  'Gross Domestic Product',
  'Initial Jobless Claims',
  'Jobless Claims',
  'Unemployment Claims',
  'Unemployment Rate',
  'FOMC',
  'Federal Funds Rate',
  'Fed Chair',
  'Powell',
  'ISM Manufacturing',
  'ISM Services',
] as const;

/**
 * Tier-2 XAU-sensitive USD news keywords.
 * USD events with impact === 'Medium' matching these keywords are promoted to TIER2_MODERATE
 * and trigger Compact News Guard (strict T-10m..T+5m block + post-release spread check).
 */
export const TIER2_USD_NEWS_KEYWORDS: readonly string[] = [
  'UoM',
  'Michigan Consumer Sentiment',
  'Consumer Sentiment',
  'Inflation Expectations',
  'CB Consumer Confidence',
  'JOLTS',
  'ADP',
] as const;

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
  tickMicrostructure: {
    maxBufferSize: 300,
    recentWindowMs: 60_000,
    baselineWindowMs: 15 * 60_000,
    minSamplesForSpreadAnomaly: 5,
    spreadAnomalyMedianMultiplier: 1.8,
    activeVelocityRatio: 1.2,
    bullishPressureThreshold: 0.2,
    bearishPressureThreshold: -0.2,
    opposingPressureThreshold: 0.45,
    microConfirmationBonusPoints: 5,
  },
  sessions: {
    asianBalancedScoreMin: 70,
    asianStrictScoreMin: 82,
    lateNyPenaltyPoints: 5,
  },
  vwap: {
    opposingDayLevelAtrMultiplier: 0.5,
    vwapBonusPoints: 4,
    opposingDayLevelPenaltyPoints: 20,
  },
  liquiditySweep: {
    minSweepAtrMultiplier: 0.15,
    maxSweepAtrMultiplier: 0.65,
    sweepBonusPoints: 10,
  },
  conviction: {
    volatilityRegimeAtrSmaPeriod: 50,
    minAtrRegimeRatio: 0.7,
    minImpulsiveBodyRatio: 0.55,
    minPinBarDominantWickRatio: 0.6,
  },
  earlyImpulse: {
    minBodyEfficiency: 0.68,
    minAtrMultiplier: 1.3,
    maxAtrMultiplier: 2.2,
    minTickVelocityRatio: 1.5,
    minNetTickPressure: 0.3,
    slAtrMultiplier: 1.0,
    minRequiredRrr: 2.0,
    riskPercent: 0.5,
    compressionLookbackBars: 6,
    compressionMaxAtrRatio: 0.9,
    maxFundamentalOpposingScore: 2,
    maxDxyOpposingChangePercent: 0.35,
  },
  overextension: {
    maxH1AtrFromVwapOrSessionOpen: 2.5,
  },
  newsGuard: {
    tier1Keywords: TIER1_USD_NEWS_KEYWORDS,
    tier2Keywords: TIER2_USD_NEWS_KEYWORDS,
    preNewsStartMinutes: 180,
    preNewsCutoffMinutes: 45,
    preReleaseBlackoutMinutes: 15,
    postReleaseBlackoutMinutes: 5,
    postNewsWindowEndMinutes: 30,
    tier2PreReleaseBlackoutMinutes: 10,
    tier2PostReleaseBlackoutMinutes: 5,
    tier2PostSpreadWindowMinutes: 15,
    preNewsRiskPercent: 0.5,
    preNewsMinRrr: 2.0,
    preNewsMaxMedianSpreadRatio: 1.5,
    preNewsReminderStartMinutes: 15,
    preNewsReminderEndMinutes: 5,
    postNewsMinBodyEfficiency: 0.65,
    postNewsMaxMedianSpreadRatio: 1.5,
    postNewsMaxH1AtrExtension: 2.2,
    postNewsRiskPercent: 0.5,
  },
  time: {
    mt5ServerUtcOffsetHours: 2,
  },
} as const;
