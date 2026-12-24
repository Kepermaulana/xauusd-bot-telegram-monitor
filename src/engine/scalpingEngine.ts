import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { detectH4H1SupportResistance } from '../indicators/srDetector.js';
import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  getLatestDefined,
} from '../indicators/technical.js';
import {
  computeIntradayVwapContext,
  evaluateVwapLocation,
  getServerTradingDayKey,
} from '../indicators/vwapCalculator.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { isGoldMarketClosedWib } from '../providers/feedHealthMonitor.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  MarketTick,
  normalizeSpreadToStandardPoints,
  roundPrice,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { deriveDigitsFromPoint } from '../providers/symbolResolver.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getWibDateParts } from '../utils/time.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';
import {
  CalendarCheckResult,
  EconomicCalendarService,
} from './economicCalendar.js';
import { evaluateFundamental, FundamentalAnalysisResult } from './fundamentalAnalyzer.js';
import {
  computeCandleBodyEfficiency,
  evaluateOverextensionGuard,
  OverextensionGuardResult,
} from './impulseBreakout.js';
import { MacroContextStore } from './macroContextStore.js';
import { calculateLotSize, XAUUSD_CONTRACT_SIZE_OZ } from './RiskCalculator.js';
import { ScalpingConfigStore } from './scalpingConfigStore.js';
import { evaluateTradingSession, SessionEvaluation } from './sessionFilter.js';
import {
  classifyMarketStructure,
  detectBreakOfStructure,
  detectLiquiditySweep,
  detectSwingPoints,
  evaluateCandleConviction,
  evaluateVolatilityRegime,
  StructureTrend,
  SwingPoint,
} from './technicalAnalyzer.js';
import {
  TickMicrostructureAnalyzer,
  TickMicrostructureSnapshot,
} from './tickMicrostructureAnalyzer.js';
import { SignalSide, TradeSignal } from './TradeSignal.js';

export type ScalpingDecision = 'BUY' | 'SELL' | 'WAIT';
export type ScalpingDecisionLabel = 'SCALPING BUY' | 'SCALPING SELL' | 'WAIT & SEE';

export interface ScalpingScoreBreakdown {
  total: number;
  trendScore: number; // max 30
  triggerScore: number; // max 30
  momentumScore: number; // max 15
  structureAndFlowScore: number; // max 25
  minRequiredScore: number;
}

export interface ScalpingMetricsSnapshot {
  m5Ema9: number | null;
  m5Ema21: number | null;
  m5Ema50: number | null;
  m5Rsi14: number;
  m5Atr14: number;
  m15Rsi14: number;
  m15Atr14: number;
  h1Atr14: number;
  m1Trend: StructureTrend;
  m5Trend: StructureTrend;
  m15Trend: StructureTrend;
  h1Trend: StructureTrend;
  vwap: number | null;
  nearestSupport: number | null;
  nearestResistance: number | null;
  headroomUsd: number | null;
  m5Pattern: string | null;
  m5Bos: string;
}

export interface ScalpingProtectionSummary {
  marketOpenOk: boolean;
  spreadOk: boolean;
  newsOk: boolean;
  sessionOk: boolean;
  volatilityOk: boolean;
  overextensionOk: boolean;
  rsiOk: boolean;
  headroomOk: boolean;
  tickFlowOk: boolean;
  blockers: string[];
}

export interface PriceZoneBand {
  low: number;
  high: number;
  confluence: string[];
}

export interface ScalpingZonesSnapshot {
  buyNearZone: PriceZoneBand | null;
  buyMainZone: PriceZoneBand | null;
  sellNearZone: PriceZoneBand | null;
  sellMajorZone: PriceZoneBand | null;
  invalidationSide: SignalSide | null;
  invalidationLevel: number | null;
  invalidationLabel: string | null;
}

export interface ScalpingValidationResult {
  decision: ScalpingDecision;
  decisionLabel: ScalpingDecisionLabel;
  potentialDirection: 'UP' | 'DOWN' | 'NEUTRAL';
  confidenceScore: ScalpingScoreBreakdown;
  tpUsd: number;
  slUsd: number;
  rrr: number;
  entry: number | null;
  takeProfit: number | null;
  stopLoss: number | null;
  tpPoints: number;
  slPoints: number;
  recommendedLot: number;
  projectedProfitUsd: number;
  projectedLossUsd: number;
  minLotClamped: boolean;
  actualRiskPercent: number;
  effectiveRiskPercent: number;
  contractSize: number;
  digits: number;
  spreadPoints: number;
  maxSpreadPoints: number;
  tick: MarketTick;
  session: SessionEvaluation;
  calendar: CalendarCheckResult;
  fundamental: FundamentalAnalysisResult;
  tickMicrostructure: TickMicrostructureSnapshot;
  overextension: OverextensionGuardResult;
  metrics: ScalpingMetricsSnapshot;
  protections: ScalpingProtectionSummary;
  zones?: ScalpingZonesSnapshot;
  reasons: string[];
  signal: TradeSignal | null;
  candleTimeMs: number | null;
  timestampWib: string;
  isSimulation?: boolean;
}

export interface ScalpingInput {
  symbol: string;
  tick: MarketTick;
  m1Candles?: Candle[];
  m5Candles: Candle[];
  m15Candles: Candle[];
  h1Candles: Candle[];
  h4Candles: Candle[];
  d1Candles?: Candle[];
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  digits?: number;
  maxSpreadPoints: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  tpUsd?: number;
  slUsd?: number;
  tickMicrostructure?: TickMicrostructureSnapshot;
  calendar?: CalendarCheckResult;
  fundamental?: FundamentalAnalysisResult;
  nowMs?: number;
}

export interface AutoScalpingCheckResult {
  validation: ScalpingValidationResult;
  emittedSignal: TradeSignal | null;
  suppressedReason?: string;
}

interface SideEvaluation {
  side: SignalSide;
  totalScore: number;
  trendScore: number;
  triggerScore: number;
  momentumScore: number;
  structureAndFlowScore: number;
  hasChartTrigger: boolean;
  rsiOk: boolean;
  headroomOk: boolean;
  tickFlowOk: boolean;
  overextensionOk: boolean;
  slVolatilityOk: boolean;
  headroomUsd: number | null;
  blockers: string[];
  reasons: string[];
}

interface PersistedScalpGuardState {
  lastEvaluatedCandleTimeMs: number | null;
  lastSignalSide: SignalSide | null;
  lastSignalEmittedAtMs: number | null;
}

const SCALP_GUARD_KEY = 'scalp_guard';

function classifyM1Trend(closedM1: Candle[]): {
  trend: StructureTrend;
  ema9: number | null;
  lastClose: number | null;
  lastOpen: number | null;
  consecutiveAgainstBuy: boolean;
  consecutiveAgainstSell: boolean;
} {
  if (closedM1.length < 15) {
    return {
      trend: 'SIDEWAYS',
      ema9: null,
      lastClose: null,
      lastOpen: null,
      consecutiveAgainstBuy: false,
      consecutiveAgainstSell: false,
    };
  }
  const closes = closedM1.map((c) => c.close);
  const ema9 = getLatestDefined(calculateEMA(closes, STRATEGY_CONFIG.scalping.m1EmaPeriod));
  const last = closedM1[closedM1.length - 1];
  const recent3 = closedM1.slice(-3);

  const consecutiveAgainstBuy =
    recent3.length === 3 &&
    ema9 !== null &&
    recent3.every((b) => b.close < b.open) &&
    last.close < ema9;
  const consecutiveAgainstSell =
    recent3.length === 3 &&
    ema9 !== null &&
    recent3.every((b) => b.close > b.open) &&
    last.close > ema9;

  let trend: StructureTrend = 'SIDEWAYS';
  if (ema9 !== null) {
    if (last.close > ema9) {
      trend = 'UPTREND';
    } else if (last.close < ema9) {
      trend = 'DOWNTREND';
    }
  }

  return {
    trend,
    ema9,
    lastClose: last.close,
    lastOpen: last.open,
    consecutiveAgainstBuy,
    consecutiveAgainstSell,
  };
}

interface M1SurgeResult {
  side: SignalSide | null;
  displacementUsd: number;
  bodyEfficiency: number;
  barsCount: number;
  originOpen: number | null;
  lastClose: number | null;
  detail: string | null;
}

/**
 * Detects an intra-M5 directional price surge on closed M1 bars (2-4 bars)
 * breaking recent M1 structure so rapid spikes/drops are captured before M5 closes.
 */
function detectM1Surge(params: {
  closedM1: Candle[];
  m1Ema9: number | null;
  m5Atr14: number;
  m5LastTimeMs: number | null;
}): M1SurgeResult {
  const empty: M1SurgeResult = {
    side: null,
    displacementUsd: 0,
    bodyEfficiency: 0,
    barsCount: 0,
    originOpen: null,
    lastClose: null,
    detail: null,
  };
  const { closedM1, m1Ema9, m5Atr14, m5LastTimeMs } = params;
  if (closedM1.length < 15 || m1Ema9 === null || m5Atr14 <= 0 || m5LastTimeMs === null) {
    return empty;
  }

  const lastM1 = closedM1[closedM1.length - 1];
  if (lastM1.timeMs < m5LastTimeMs + TIMEFRAME_MS.M5) {
    return empty;
  }

  const side: SignalSide | null =
    lastM1.close > lastM1.open && lastM1.close > m1Ema9
      ? 'BUY'
      : lastM1.close < lastM1.open && lastM1.close < m1Ema9
        ? 'SELL'
        : null;
  if (!side) {
    return empty;
  }

  const cfg = STRATEGY_CONFIG.scalping;
  const minMove = Math.max(cfg.surgeM1MinNetUsd, m5Atr14 * cfg.surgeM1MinAtrRatio);
  const maxMove = Math.max(minMove + 1, m5Atr14 * cfg.surgeM1MaxAtrRatio);

  for (const barsCount of [2, 3, 4]) {
    if (closedM1.length < barsCount + 3) {
      continue;
    }
    const slice = closedM1.slice(-barsCount);
    const prior = closedM1.slice(Math.max(0, closedM1.length - 15), closedM1.length - barsCount);
    if (prior.length < 3) {
      continue;
    }

    const firstOpen = slice[0].open;
    const netMove = side === 'BUY' ? lastM1.close - firstOpen : firstOpen - lastM1.close;
    const windowHigh = Math.max(...slice.map((c) => c.high));
    const windowLow = Math.min(...slice.map((c) => c.low));
    const windowRange = windowHigh - windowLow;
    const efficiency = windowRange > 0 ? netMove / windowRange : 0;

    const brokeStructure =
      side === 'BUY'
        ? lastM1.close > Math.max(...prior.map((c) => c.high))
        : lastM1.close < Math.min(...prior.map((c) => c.low));

    if (
      brokeStructure &&
      netMove >= minMove &&
      netMove <= maxMove &&
      efficiency >= cfg.surgeM1MinBodyEfficiency
    ) {
      const disp = roundPrice(netMove, 2);
      const eff = roundPrice(efficiency, 2);
      return {
        side,
        displacementUsd: disp,
        bodyEfficiency: eff,
        barsCount,
        originOpen: firstOpen,
        lastClose: lastM1.close,
        detail: `${barsCount} candle M1 ${side === 'BUY' ? 'melonjak' : 'turun tajam'} ${side === 'BUY' ? '+' : '-'}$${disp.toFixed(2)} (efisiensi ${(eff * 100).toFixed(0)}%)`,
      };
    }
  }

  return empty;
}

function detectM5PullbackBounce(params: {
  side: SignalSide;
  prev: Candle | null;
  last: Candle;
  ema9: number | null;
  ema21: number | null;
  atr14: number;
}): boolean {
  const { side, prev, last, ema9, ema21, atr14 } = params;
  if (!prev || ema9 === null) {
    return false;
  }
  const eff = computeCandleBodyEfficiency(last);
  if (eff < STRATEGY_CONFIG.scalping.minBodyEfficiency) {
    return false;
  }
  const touchZone = Math.max(0.25, atr14 * 0.35);
  const anchor = ema21 ?? ema9;

  if (side === 'BUY') {
    const touchedZone = last.low <= anchor + touchZone;
    return (
      touchedZone &&
      last.close > last.open &&
      last.close > ema9 &&
      last.close > prev.close
    );
  }

  const touchedZone = last.high >= anchor - touchZone;
  return (
    touchedZone &&
    last.close < last.open &&
    last.close < ema9 &&
    last.close < prev.close
  );
}

/**
 * Detects a deep M5 pullback into the HTF channel (M5 EMA50 / M15 EMA20)
 * reclaiming M5 EMA9 back into an aligned H1 + M15 trend before M5 EMA9/21 crosses.
 */
function detectHtfChannelBounce(params: {
  side: SignalSide;
  last: Candle;
  m5Ema9: number | null;
  m5Ema50: number | null;
  m15Ema20: number | null;
  m15Ema50: number | null;
  h1Ema50: number | null;
  m5Atr14: number;
  patternAligned: string | null;
}): boolean {
  const {
    side,
    last,
    m5Ema9,
    m5Ema50,
    m15Ema20,
    m15Ema50,
    h1Ema50,
    m5Atr14,
    patternAligned,
  } = params;
  if (m5Ema9 === null || m5Ema50 === null || m15Ema20 === null || m15Ema50 === null || h1Ema50 === null) {
    return false;
  }
  const eff = computeCandleBodyEfficiency(last);
  if (!patternAligned && eff < STRATEGY_CONFIG.scalping.htfBounceBodyEfficiency) {
    return false;
  }
  const zone = Math.max(0.25, m5Atr14 * 0.35);

  if (side === 'BUY') {
    const channelTop = Math.max(m5Ema50, m15Ema20);
    return (
      last.low <= channelTop + zone &&
      last.high >= m5Ema9 &&
      last.close > m5Ema9 &&
      last.close > last.open &&
      last.close > m15Ema50 &&
      last.close > h1Ema50
    );
  }

  const channelBottom = Math.min(m5Ema50, m15Ema20);
  return (
    last.high >= channelBottom - zone &&
    last.low <= m5Ema9 &&
    last.close < m5Ema9 &&
    last.close < last.open &&
    last.close < m15Ema50 &&
    last.close < h1Ema50
  );
}

/**
 * Extracts unconfirmed fresh local extremes from the last 2 closed H1 bars
 * (which fractal pivot detection with rightBars=2 cannot see yet).
 */
function detectRecentUnconfirmedH1Levels(closedH1: Candle[]): {
  supports: number[];
  resistances: number[];
} {
  if (closedH1.length < 4) {
    return { supports: [], resistances: [] };
  }
  const supports: number[] = [];
  const resistances: number[] = [];
  const startIdx = Math.max(2, closedH1.length - 2);

  for (let i = startIdx; i < closedH1.length; i++) {
    const bar = closedH1[i];
    const prev1 = closedH1[i - 1];
    const prev2 = closedH1[i - 2];
    const newerBar = i < closedH1.length - 1 ? closedH1[i + 1] : null;

    if (bar.low < prev1.low && bar.low <= prev2.low && (!newerBar || bar.low <= newerBar.low)) {
      supports.push(roundPrice(bar.low, 2));
    }
    if (
      bar.high > prev1.high &&
      bar.high >= prev2.high &&
      (!newerBar || bar.high >= newerBar.high)
    ) {
      resistances.push(roundPrice(bar.high, 2));
    }
  }

  return { supports, resistances };
}

function detectRecentUnconfirmedH1Extremes(
  closedH1: Candle[],
  referencePrice: number
): { support: number | null; resistance: number | null } {
  const levels = detectRecentUnconfirmedH1Levels(closedH1);
  const supports = levels.supports.filter((lvl) => lvl < referencePrice);
  const resistances = levels.resistances.filter((lvl) => lvl > referencePrice);

  return {
    support: supports.length > 0 ? Math.max(...supports) : null,
    resistance: resistances.length > 0 ? Math.min(...resistances) : null,
  };
}

/**
 * Checks whether the configured scalping SL has adequate room after spread
 * relative to current M5/M15 ATR and is not trapped inside nearby pullback magnets.
 */
function evaluateScalpingSlSafety(params: {
  side: SignalSide;
  entryPrice: number;
  slUsd: number;
  spreadUsd: number;
  m5Atr14: number;
  m15Atr14: number;
  m5Swings: { swingHighs: SwingPoint[]; swingLows: SwingPoint[] };
  vwap: number | null;
  m5Ema50: number | null;
  digits: number;
}): {
  slVolatilityOk: boolean;
  slStructureOk: boolean;
  blockers: string[];
} {
  const cfg = STRATEGY_CONFIG.scalping;
  const blockers: string[] = [];
  const isBuy = params.side === 'BUY';
  const slDirSign = isBuy ? -1 : 1;
  const effectiveSlBufferUsd = roundPrice(Math.max(0, params.slUsd - params.spreadUsd), 2);

  const minM5Sl = roundPrice(params.m5Atr14 * cfg.minSlToM5AtrRatio, 2);
  const minM15Sl = roundPrice(params.m15Atr14 * cfg.minSlToM15AtrRatio, 2);
  const slVolatilityOk =
    effectiveSlBufferUsd >= minM5Sl && effectiveSlBufferUsd >= minM15Sl;
  if (!slVolatilityOk) {
    const requiredSl = Math.max(minM5Sl, minM15Sl);
    blockers.push(
      `Jarak SL efektif ($${effectiveSlBufferUsd.toFixed(2)} setelah spread) terlalu sempit vs volatilitas (ATR M5 $${params.m5Atr14.toFixed(2)}, M15 $${params.m15Atr14.toFixed(2)} — butuh SL min ~$${requiredSl.toFixed(2)})`
    );
  }

  const effectiveSlTriggerRef = roundPrice(
    params.entryPrice + slDirSign * effectiveSlBufferUsd,
    params.digits
  );
  const maxMagnetDist = params.slUsd * cfg.slMagnetZoneMultiplier;
  const clearanceBuffer = roundPrice(Math.min(1.5, Math.max(0.25, params.m5Atr14 * 0.2)), 2);

  const swingCandidates = isBuy ? params.m5Swings.swingLows : params.m5Swings.swingHighs;
  const nearestM5Swing = [...swingCandidates]
    .reverse()
    .find((s) => (s.price - params.entryPrice) * slDirSign > 0)?.price ?? null;

  const magnets: Array<{ label: string; price: number | null }> = [
    { label: isBuy ? 'Swing Low M5' : 'Swing High M5', price: nearestM5Swing },
    { label: 'Intraday VWAP', price: params.vwap },
    { label: 'EMA 50 M5', price: params.m5Ema50 },
  ];

  const trappedLabels: string[] = [];
  for (const m of magnets) {
    if (m.price === null) {
      continue;
    }
    const directedDist = (m.price - params.entryPrice) * slDirSign;
    const clearance = (effectiveSlTriggerRef - m.price) * slDirSign;
    if (directedDist > 0 && directedDist <= maxMagnetDist && clearance < clearanceBuffer) {
      trappedLabels.push(`${m.label} ${m.price.toFixed(params.digits)}`);
    }
  }

  const slStructureOk = trappedLabels.length === 0;
  if (!slStructureOk) {
    const slPrice = roundPrice(params.entryPrice + slDirSign * params.slUsd, params.digits);
    blockers.push(
      `SL ${params.side} (${slPrice.toFixed(params.digits)}, batas efektif ${effectiveSlTriggerRef.toFixed(params.digits)}) berada di dalam zona retest ${trappedLabels.join(' / ')} — rawan tersapu pullback`
    );
  }

  return { slVolatilityOk, slStructureOk, blockers };
}

function evaluateSideCandidate(params: {
  side: SignalSide;
  entryPrice: number;
  bidPrice: number;
  tpUsd: number;
  slUsd: number;
  spreadUsd: number;
  closedM5: Candle[];
  m5Last: Candle;
  m5Prev: Candle | null;
  m5Ema9: number | null;
  m5Ema21: number | null;
  m5Ema50: number | null;
  m5Swings: { swingHighs: SwingPoint[]; swingLows: SwingPoint[] };
  m5Rsi14: number;
  prevM5Rsi: number | null;
  m5Atr14: number;
  m5BosDirection: SignalSide | null;
  m5BosBrokenLevel: number | null;
  m5BosDetail: string;
  m5BullishPattern: string | null;
  m5BearishPattern: string | null;
  m5Trend: StructureTrend;
  m15Trend: StructureTrend;
  m15Last: Candle | null;
  m15Prev: Candle | null;
  m15Close: number | null;
  m15Ema9: number | null;
  prevM15Ema9: number | null;
  m15Ema20: number | null;
  prevM15Ema20: number | null;
  m15Ema50: number | null;
  m15Rsi14: number;
  m15Atr14: number;
  h1Trend: StructureTrend;
  h1Close: number | null;
  h1Ema20: number | null;
  h1Ema50: number | null;
  h1Ema200: number | null;
  h1Rsi14: number;
  h1Atr14: number;
  vwap: number | null;
  vwapBlocked: boolean;
  vwapReason: string | null;
  nearestSupport: number | null;
  nearestResistance: number | null;
  recentH1Support: number | null;
  recentH1Resistance: number | null;
  recentH1BreakSupports: number[];
  recentH1BreakResistances: number[];
  isAtSupport: boolean;
  isAtResistance: boolean;
  h4MajorWallPrice: number | null;
  pdh: number | null;
  pdl: number | null;
  asianHigh: number | null;
  asianLow: number | null;
  isAsianSession: boolean;
  isKillzoneSession: boolean;
  wibHour: number;
  sweepConfirmed: boolean;
  sweepSide: SignalSide | null;
  sweepSweptLevel: number | null;
  sweepDetail: string;
  m5SweepConfirmed: boolean;
  m5SweepSide: SignalSide | null;
  m5SweepSweptLevel: number | null;
  m1Info: ReturnType<typeof classifyM1Trend>;
  m1Surge: M1SurgeResult;
  currentFormingM1: Candle | null;
  tickMicro: TickMicrostructureSnapshot;
  tickOpposed: boolean;
  tickConfirmed: boolean;
  tickOpposedReason: string | null;
  overextension: OverextensionGuardResult;
  fundamental: FundamentalAnalysisResult;
  digits: number;
}): SideEvaluation {
  const cfg = STRATEGY_CONFIG.scalping;
  const { side } = params;
  const isBuy = side === 'BUY';
  const blockers: string[] = [];
  const reasons: string[] = [];

  // 1. Multi-Timeframe Trend & EMA Alignment (M5 + M15 + H1, max 30)
  let trendScore = 0;
  const {
    m5Ema9,
    m5Ema21,
    m5Ema50,
    m5Last,
    m15Last,
    m15Prev,
    m15Close,
    m15Ema9,
    prevM15Ema9,
    m15Ema20,
    prevM15Ema20,
    m15Ema50,
    h1Close,
    h1Ema20,
    h1Ema50,
    h1Ema200,
  } = params;

  const m5RibbonAligned =
    m5Ema9 !== null &&
    m5Ema21 !== null &&
    m5Ema50 !== null &&
    (isBuy
      ? m5Last.close > m5Ema9 && m5Ema9 > m5Ema21 && m5Ema21 > m5Ema50
      : m5Last.close < m5Ema9 && m5Ema9 < m5Ema21 && m5Ema21 < m5Ema50);
  const m5FastRibbonAligned =
    m5Ema9 !== null &&
    m5Ema21 !== null &&
    (isBuy
      ? m5Last.close > m5Ema9 && m5Ema9 > m5Ema21 && (m5Ema50 === null || m5Last.close > m5Ema50)
      : m5Last.close < m5Ema9 && m5Ema9 < m5Ema21 && (m5Ema50 === null || m5Last.close < m5Ema50));
  const m5BreakThroughEmaAligned =
    m5Ema9 !== null &&
    m5Ema21 !== null &&
    (isBuy
      ? m5Last.close > m5Ema9 && m5Last.close > m5Ema21 && m5Last.close > m5Last.open
      : m5Last.close < m5Ema9 && m5Last.close < m5Ema21 && m5Last.close < m5Last.open);

  if (m5Ema9 !== null && m5Ema21 !== null) {
    if (isBuy) {
      if (m5Last.close > m5Ema9 && m5Ema9 > m5Ema21) {
        trendScore += 12;
        if (m5Ema50 !== null && m5Ema21 > m5Ema50) {
          trendScore += 6;
          reasons.push('Ribbon EMA M5 (9 > 21 > 50) selaras UPTREND');
        } else {
          reasons.push('EMA M5 (9 > 21) mengarah naik');
        }
      } else if (m5Last.close > m5Ema9 && m5Last.close > m5Ema21) {
        trendScore += 8;
        reasons.push('Harga M5 menembus ke atas EMA 9 & 21');
      }
    } else {
      if (m5Last.close < m5Ema9 && m5Ema9 < m5Ema21) {
        trendScore += 12;
        if (m5Ema50 !== null && m5Ema21 < m5Ema50) {
          trendScore += 6;
          reasons.push('Ribbon EMA M5 (9 < 21 < 50) selaras DOWNTREND');
        } else {
          reasons.push('EMA M5 (9 < 21) mengarah turun');
        }
      } else if (m5Last.close < m5Ema9 && m5Last.close < m5Ema21) {
        trendScore += 8;
        reasons.push('Harga M5 menembus ke bawah EMA 9 & 21');
      }
    }
  }

  // H1 effective bias combines EMA(20/50) with swing structure so steep H1 moves never lag as SIDEWAYS
  const h1EmaBullish =
    h1Close !== null &&
    h1Ema20 !== null &&
    h1Ema50 !== null &&
    h1Close > h1Ema20 &&
    h1Ema20 > h1Ema50;
  const h1EmaBearish =
    h1Close !== null &&
    h1Ema20 !== null &&
    h1Ema50 !== null &&
    h1Close < h1Ema20 &&
    h1Ema20 < h1Ema50;
  const h1Aligned = isBuy
    ? h1EmaBullish || (params.h1Trend === 'UPTREND' && !h1EmaBearish)
    : h1EmaBearish || (params.h1Trend === 'DOWNTREND' && !h1EmaBullish);
  const isCounterH1 = isBuy
    ? h1EmaBearish ||
      (params.h1Trend === 'DOWNTREND' &&
        !h1EmaBullish &&
        (h1Ema50 === null || (h1Close !== null && h1Close < h1Ema50)))
    : h1EmaBullish ||
      (params.h1Trend === 'UPTREND' &&
        !h1EmaBearish &&
        (h1Ema50 === null || (h1Close !== null && h1Close > h1Ema50)));

  const m15EmaSlopeAligned =
    m15Ema20 !== null &&
    m15Ema50 !== null &&
    (isBuy ? m15Ema20 > m15Ema50 : m15Ema20 < m15Ema50);
  const m15FullAligned =
    m15Close !== null &&
    m15EmaSlopeAligned &&
    (isBuy ? m15Close > m15Ema20! : m15Close < m15Ema20!);
  const m15Ema20Turning =
    m15Ema20 !== null &&
    prevM15Ema20 !== null &&
    (isBuy ? m15Ema20 > prevM15Ema20 : m15Ema20 < prevM15Ema20);
  const m15Ema9Turning =
    m15Ema9 !== null &&
    prevM15Ema9 !== null &&
    (isBuy ? m15Ema9 > prevM15Ema9 : m15Ema9 < prevM15Ema9);
  const m15MediumTurnAligned =
    !isCounterH1 &&
    m15Close !== null &&
    m15Ema20 !== null &&
    (isBuy ? m15Close > m15Ema20 : m15Close < m15Ema20) &&
    (m15Ema20Turning ||
      (m15Last !== null &&
        m15Prev !== null &&
        (isBuy ? m15Last.close > m15Prev.high : m15Last.close < m15Prev.low)));
  const m15FastTurnAligned =
    !isCounterH1 &&
    m15Close !== null &&
    m15Ema9 !== null &&
    m15Ema9Turning &&
    (isBuy ? m15Close > m15Ema9 : m15Close < m15Ema9);
  const m15EffectiveAligned =
    m15FullAligned || m15MediumTurnAligned || m15FastTurnAligned;
  const m15Opposing =
    m15Ema20 !== null &&
    m15Ema50 !== null &&
    (isBuy ? m15Ema20 < m15Ema50 : m15Ema20 > m15Ema50);
  const insideM15Channel =
    m15Ema50 === null || (isBuy ? m5Last.close > m15Ema50 : m5Last.close < m15Ema50);

  if (m15Close !== null && m15Ema20 !== null && m15Ema50 !== null) {
    if (isBuy) {
      if (m15Close > m15Ema20 && m15Ema20 > m15Ema50) {
        trendScore += 12;
        reasons.push('Trend M15 (EMA 20 > 50) mendukung BUY');
      } else if (m15Ema20 > m15Ema50 && m15Close > m15Ema50) {
        trendScore += 6;
      } else if (m15MediumTurnAligned) {
        trendScore += 9;
        reasons.push('Trend M15 berbalik naik melewati EMA 20 M15');
      } else if (m15FastTurnAligned) {
        trendScore += 6;
        reasons.push('Momentum M15 awal mengarah naik di atas EMA 9 M15');
      }
    } else {
      if (m15Close < m15Ema20 && m15Ema20 < m15Ema50) {
        trendScore += 12;
        reasons.push('Trend M15 (EMA 20 < 50) mendukung SELL');
      } else if (m15Ema20 < m15Ema50 && m15Close < m15Ema50) {
        trendScore += 6;
      } else if (m15MediumTurnAligned) {
        trendScore += 9;
        reasons.push('Trend M15 berbalik turun menembus EMA 20 M15');
      } else if (m15FastTurnAligned) {
        trendScore += 6;
        reasons.push('Momentum M15 awal mengarah turun di bawah EMA 9 M15');
      }
    }
  }

  const m5BodyEff = computeCandleBodyEfficiency(m5Last);
  const m5Range = m5Last.high - m5Last.low;
  const m5DirectionalColor = isBuy ? m5Last.close > m5Last.open : m5Last.close < m5Last.open;
  const strongImpulseClose =
    m5DirectionalColor &&
    m5BodyEff >= cfg.strongCandleBodyEfficiency &&
    params.m5Atr14 > 0 &&
    m5Range >= params.m5Atr14 * cfg.strongCandleMinAtrRatio;

  const maxSweepDistance = Math.max(1.5, params.m5Atr14 * cfg.maxSweepEntryDistanceAtr);
  const maxReversalSweepDistance = Math.max(
    2.0,
    params.m5Atr14 * cfg.maxReversalSweepDistanceAtr
  );
  const isSweepLevelNearEntry = (sweptLevel: number | null): boolean =>
    sweptLevel === null ||
    (isBuy
      ? params.entryPrice >= sweptLevel && params.entryPrice - sweptLevel <= maxSweepDistance
      : params.entryPrice <= sweptLevel && sweptLevel - params.entryPrice <= maxSweepDistance);
  const isSweepLevelNearReversal = (sweptLevel: number | null): boolean => {
    if (sweptLevel === null) {
      return true;
    }
    const barOrigin = m5Last.open;
    const withinExpandedEntry = isBuy
      ? params.entryPrice >= sweptLevel &&
        params.entryPrice - sweptLevel <= maxReversalSweepDistance
      : params.entryPrice <= sweptLevel &&
        sweptLevel - params.entryPrice <= maxReversalSweepDistance;
    const originatedNearSweep = isBuy
      ? params.entryPrice >= sweptLevel &&
        barOrigin >= sweptLevel - params.m5Atr14 * 0.5 &&
        barOrigin - sweptLevel <= maxSweepDistance
      : params.entryPrice <= sweptLevel &&
        barOrigin <= sweptLevel + params.m5Atr14 * 0.5 &&
        sweptLevel - barOrigin <= maxSweepDistance;
    return withinExpandedEntry || originatedNearSweep;
  };
  const sweepAligned =
    params.sweepConfirmed && params.sweepSide === side && isSweepLevelNearEntry(params.sweepSweptLevel);
  const reversalSweepLevel =
    params.m5SweepConfirmed && params.m5SweepSide === side
      ? params.m5SweepSweptLevel
      : params.sweepConfirmed && params.sweepSide === side
        ? params.sweepSweptLevel
        : null;
  const reversalSweepConfirmed =
    (params.m5SweepConfirmed && params.m5SweepSide === side) ||
    (params.sweepConfirmed && params.sweepSide === side);
  const reversalSweepAligned =
    reversalSweepConfirmed && isSweepLevelNearReversal(reversalSweepLevel);
  const patternAligned = isBuy ? params.m5BullishPattern : params.m5BearishPattern;
  const maxBosExtension = Math.max(1.0, params.m5Atr14 * cfg.maxBosExtensionAtr);
  const bosAligned =
    params.m5BosDirection === side &&
    params.m5BosBrokenLevel !== null &&
    Math.abs(params.entryPrice - params.m5BosBrokenLevel) <= maxBosExtension;

  const m1Aligned =
    params.m1Info.ema9 !== null &&
    params.m1Info.lastClose !== null &&
    params.m1Info.lastOpen !== null &&
    (isBuy
      ? params.m1Info.lastClose > params.m1Info.ema9 &&
        params.m1Info.lastClose > params.m1Info.lastOpen
      : params.m1Info.lastClose < params.m1Info.ema9 &&
        params.m1Info.lastClose < params.m1Info.lastOpen);
  const m1NotActivelyAgainst =
    params.m1Info.ema9 === null ||
    (isBuy ? !params.m1Info.consecutiveAgainstBuy : !params.m1Info.consecutiveAgainstSell);

  // Sweep Reversal checks: genuine rejection candle closing back near/past EMA9 with clear EMA wall + VWAP room
  const isRejectionPattern = Boolean(
    patternAligned &&
      (isBuy
        ? patternAligned.includes('Hammer') ||
          patternAligned.includes('Pin') ||
          patternAligned.includes('Engulfing')
        : patternAligned.includes('Shooting') ||
          patternAligned.includes('Pin') ||
          patternAligned.includes('Engulfing'))
  );
  const closedPastOrNearEma9 =
    m5Ema9 === null ||
    (isBuy
      ? m5Last.close >= m5Ema9 - cfg.reversalMaxCloseFromEma9Atr * params.m5Atr14
      : m5Last.close <= m5Ema9 + cfg.reversalMaxCloseFromEma9Atr * params.m5Atr14);
  // Trend-continuation triggers (M5 Ribbon Pullback, HTF Channel Bounce, Aligned BoS, Aligned M1 Surge)
  const vwapTrendAligned =
    params.vwap === null ||
    (isBuy ? params.entryPrice >= params.vwap : params.entryPrice <= params.vwap);
  const vwapOriginOk =
    params.vwap !== null &&
    (isBuy
      ? m5Last.open <= params.vwap + params.m5Atr14 * 0.5
      : m5Last.open >= params.vwap - params.m5Atr14 * 0.5);
  const isVwapBreakoutSweep =
    params.vwap !== null &&
    vwapTrendAligned &&
    vwapOriginOk &&
    m5DirectionalColor &&
    m5BodyEff >= cfg.strongCandleBodyEfficiency &&
    !isCounterH1;
  const vwapReversionRoom =
    params.vwap !== null
      ? isBuy
        ? params.vwap - params.entryPrice
        : params.entryPrice - params.vwap
      : 0;
  const vwapReversionRoomOk =
    (params.vwap !== null && vwapReversionRoom >= params.tpUsd * cfg.reversalMinVwapRoomTpRatio) ||
    isVwapBreakoutSweep;
  const minEmaWallClearance = Math.max(
    cfg.reversalMinEmaWallRoomUsd,
    params.tpUsd * cfg.reversalMinEmaWallRoomRatio
  );
  const dirSign = isBuy ? 1 : -1;
  const m5Ema50Room =
    m5Ema50 === null
      ? Infinity
      : Math.min(dirSign * (m5Ema50 - params.entryPrice), dirSign * (m5Ema50 - m5Last.close));
  const m15Ema20Room =
    m15Ema20 === null
      ? Infinity
      : Math.min(dirSign * (m15Ema20 - params.entryPrice), dirSign * (m15Ema20 - m5Last.close));
  const emaWallRoomOk = m5Ema50Room >= minEmaWallClearance && m15Ema20Room >= minEmaWallClearance;
  const reversalRsiOk = isBuy
    ? params.m5Rsi14 <= cfg.reversalBuyMaxRsi && params.m5Rsi14 >= cfg.rsiSellMin
    : params.m5Rsi14 >= cfg.reversalSellMinRsi && params.m5Rsi14 <= cfg.rsiBuyMax;
  const extremeH1Blocked = isBuy
    ? params.h1Rsi14 < cfg.reversalExtremeH1BuyMaxRsi && h1EmaBearish && !m15FullAligned
    : params.h1Rsi14 > cfg.reversalExtremeH1SellMinRsi && h1EmaBullish && !m15FullAligned;
  const asianSweepExhaustionOk =
    !params.isAsianSession ||
    (params.wibHour >= cfg.asianMatureLevelMinHourWib &&
      (isBuy
        ? params.m5Rsi14 <= cfg.reversalAsianBuyMaxRsi ||
          (isVwapBreakoutSweep &&
            params.prevM5Rsi !== null &&
            params.prevM5Rsi <= cfg.reversalAsianBuyMaxRsi)
        : params.m5Rsi14 >= cfg.reversalAsianSellMinRsi ||
          (isVwapBreakoutSweep &&
            params.prevM5Rsi !== null &&
            params.prevM5Rsi >= cfg.reversalAsianSellMinRsi)));
  const notDriftingAgainstM5Close =
    params.m5Atr14 <= 0 ||
    (isBuy
      ? params.bidPrice >= m5Last.close - params.m5Atr14 * 0.15
      : params.bidPrice <= m5Last.close + params.m5Atr14 * 0.15);

  const isSweepReversal =
    reversalSweepAligned &&
    isRejectionPattern &&
    closedPastOrNearEma9 &&
    vwapReversionRoomOk &&
    emaWallRoomOk &&
    reversalRsiOk &&
    !extremeH1Blocked &&
    asianSweepExhaustionOk &&
    m1NotActivelyAgainst &&
    (!m15Opposing || notDriftingAgainstM5Close || isVwapBreakoutSweep);

  const trendSessionOk =
    params.isKillzoneSession ||
    (params.isAsianSession && !isCounterH1 && params.wibHour >= cfg.asianTrendMinHourWib);

  const isAlignedTrendSweep =
    trendSessionOk &&
    sweepAligned &&
    isRejectionPattern &&
    closedPastOrNearEma9 &&
    m15EffectiveAligned &&
    vwapTrendAligned &&
    !isCounterH1 &&
    !extremeH1Blocked;

  const pullbackBounce = detectM5PullbackBounce({
    side,
    prev: params.m5Prev,
    last: m5Last,
    ema9: m5Ema9,
    ema21: m5Ema21,
    atr14: params.m5Atr14,
  });
  const isRibbonPullback =
    trendSessionOk &&
    (m5RibbonAligned || m5FastRibbonAligned || (m5BreakThroughEmaAligned && strongImpulseClose)) &&
    m15EffectiveAligned &&
    !isCounterH1 &&
    vwapTrendAligned &&
    pullbackBounce;

  const htfChannelBounce = detectHtfChannelBounce({
    side,
    last: m5Last,
    m5Ema9,
    m5Ema50,
    m15Ema20,
    m15Ema50,
    h1Ema50,
    m5Atr14: params.m5Atr14,
    patternAligned,
  });
  const isHtfChannelBounce =
    trendSessionOk &&
    (h1Aligned || (!isCounterH1 && m5FastRibbonAligned)) &&
    (m15EmaSlopeAligned || m15MediumTurnAligned) &&
    (insideM15Channel || m15MediumTurnAligned) &&
    vwapTrendAligned &&
    htfChannelBounce;

  const isAlignedTrendBos =
    trendSessionOk &&
    (m5RibbonAligned || m5FastRibbonAligned || (m5BreakThroughEmaAligned && strongImpulseClose)) &&
    m15EffectiveAligned &&
    !isCounterH1 &&
    vwapTrendAligned &&
    bosAligned &&
    (Boolean(patternAligned) || strongImpulseClose);

  const checkAsianRangeBoundaryForBreak =
    !params.isAsianSession || params.wibHour >= cfg.asianWallMinHourWib;
  const breakoutCandidateLevels: number[] = isBuy
    ? [
        ...params.recentH1BreakResistances,
        ...params.m5Swings.swingHighs
          .filter((s) => s.timeMs < m5Last.timeMs)
          .slice(-3)
          .map((s) => s.price),
        ...(params.pdh !== null ? [params.pdh] : []),
        ...(checkAsianRangeBoundaryForBreak && params.asianHigh !== null
          ? [params.asianHigh]
          : []),
      ]
    : [
        ...params.recentH1BreakSupports,
        ...params.m5Swings.swingLows
          .filter((s) => s.timeMs < m5Last.timeMs)
          .slice(-3)
          .map((s) => s.price),
        ...(params.pdl !== null ? [params.pdl] : []),
        ...(checkAsianRangeBoundaryForBreak && params.asianLow !== null
          ? [params.asianLow]
          : []),
      ];
  const freshBreakLevels = breakoutCandidateLevels.filter((lvl) =>
    isBuy
      ? m5Last.close > lvl &&
        (m5Last.open <= lvl || (params.m5Prev !== null && params.m5Prev.close <= lvl))
      : m5Last.close < lvl &&
        (m5Last.open >= lvl || (params.m5Prev !== null && params.m5Prev.close >= lvl))
  );
  const breakoutBrokenLevel =
    freshBreakLevels.length > 0
      ? isBuy
        ? Math.max(...freshBreakLevels)
        : Math.min(...freshBreakLevels)
      : null;

  const breakoutObstacles: number[] = [];
  if (isBuy) {
    if (params.nearestResistance !== null && params.nearestResistance > params.entryPrice) {
      breakoutObstacles.push(params.nearestResistance);
    }
    if (params.recentH1Resistance !== null && params.recentH1Resistance > params.entryPrice) {
      breakoutObstacles.push(params.recentH1Resistance);
    }
    if (params.h4MajorWallPrice !== null && params.h4MajorWallPrice > params.entryPrice) {
      breakoutObstacles.push(params.h4MajorWallPrice);
    }
    if (params.pdh !== null && params.pdh > params.entryPrice) {
      breakoutObstacles.push(params.pdh);
    }
    if (
      checkAsianRangeBoundaryForBreak &&
      params.asianHigh !== null &&
      params.asianHigh > params.entryPrice
    ) {
      breakoutObstacles.push(params.asianHigh);
    }
    if (h1Ema200 !== null && h1Ema20 !== null && h1Ema20 < h1Ema200 && h1Ema200 > params.entryPrice) {
      breakoutObstacles.push(h1Ema200);
    }
  } else {
    if (params.nearestSupport !== null && params.nearestSupport < params.entryPrice) {
      breakoutObstacles.push(params.nearestSupport);
    }
    if (params.recentH1Support !== null && params.recentH1Support < params.entryPrice) {
      breakoutObstacles.push(params.recentH1Support);
    }
    if (params.h4MajorWallPrice !== null && params.h4MajorWallPrice < params.entryPrice) {
      breakoutObstacles.push(params.h4MajorWallPrice);
    }
    if (params.pdl !== null && params.pdl < params.entryPrice) {
      breakoutObstacles.push(params.pdl);
    }
    if (
      checkAsianRangeBoundaryForBreak &&
      params.asianLow !== null &&
      params.asianLow < params.entryPrice
    ) {
      breakoutObstacles.push(params.asianLow);
    }
    if (h1Ema200 !== null && h1Ema20 !== null && h1Ema20 > h1Ema200 && h1Ema200 < params.entryPrice) {
      breakoutObstacles.push(h1Ema200);
    }
  }
  const nearestBreakoutObstacle =
    breakoutObstacles.length > 0
      ? isBuy
        ? Math.min(...breakoutObstacles)
        : Math.max(...breakoutObstacles)
      : null;
  const breakoutHeadroomUsd =
    nearestBreakoutObstacle !== null
      ? roundPrice(
          isBuy
            ? nearestBreakoutObstacle - params.entryPrice
            : params.entryPrice - nearestBreakoutObstacle,
          2
        )
      : null;
  const minBreakoutHeadroom = roundPrice(
    params.tpUsd * cfg.breakoutContinuationMinHeadroomTpRatio,
    2
  );
  const isBreakoutContinuation =
    trendSessionOk &&
    !isCounterH1 &&
    h1Aligned &&
    m15EffectiveAligned &&
    m5RibbonAligned &&
    m1Aligned &&
    vwapTrendAligned &&
    m5DirectionalColor &&
    m5BodyEff >= cfg.breakoutContinuationMinBodyEfficiency &&
    params.m5Atr14 > 0 &&
    m5Range >= params.m5Atr14 * cfg.breakoutContinuationMinAtrRatio &&
    breakoutBrokenLevel !== null &&
    (breakoutHeadroomUsd === null || breakoutHeadroomUsd >= minBreakoutHeadroom);

  const m1LiveFade =
    params.m1Surge.lastClose !== null &&
    params.currentFormingM1 !== null &&
    (isBuy
      ? params.bidPrice < params.currentFormingM1.open - Math.max(0.3, params.m5Atr14 * 0.12) ||
        (params.currentFormingM1.high - params.bidPrice >= Math.max(0.6, params.m5Atr14 * 0.25) &&
          params.bidPrice < params.m1Surge.lastClose)
      : params.bidPrice > params.currentFormingM1.open + Math.max(0.3, params.m5Atr14 * 0.12) ||
        (params.bidPrice - params.currentFormingM1.low >= Math.max(0.6, params.m5Atr14 * 0.25) &&
          params.bidPrice > params.m1Surge.lastClose));
  const rawM1SurgeAligned =
    params.m1Surge.side === side &&
    params.m1Surge.lastClose !== null &&
    (isBuy
      ? params.entryPrice >= params.m1Surge.lastClose - params.m5Atr14 * 0.35
      : params.entryPrice <= params.m1Surge.lastClose + params.m5Atr14 * 0.35);
  const m1SurgeAligned =
    rawM1SurgeAligned &&
    !m1LiveFade &&
    trendSessionOk &&
    !isCounterH1 &&
    m15EffectiveAligned &&
    (m5RibbonAligned || m5FastRibbonAligned) &&
    vwapTrendAligned;

  const clearedM5Ema21 =
    m5Ema21 === null || (isBuy ? params.entryPrice > m5Ema21 : params.entryPrice < m5Ema21);

  if (isSweepReversal) {
    trendScore = Math.max(trendScore, cfg.reversalTrendScore);
    reasons.push(
      isVwapBreakoutSweep
        ? `Setup Sweep Reversal terkonfirmasi (${patternAligned ?? 'Pin/Engulfing'} + sweep ${reversalSweepLevel?.toFixed(params.digits) ?? 'S/R'} menembus VWAP)`
        : `Setup Sweep Reversal terkonfirmasi (${patternAligned ?? 'Pin/Engulfing'} + sweep ${reversalSweepLevel?.toFixed(params.digits) ?? 'S/R'} menuju VWAP)`
    );
  } else if (isHtfChannelBounce) {
    trendScore = Math.max(trendScore, cfg.htfBounceTrendScore);
    reasons.push(
      `Pantulan Channel HTF (H1 & M15 searah, retest EMA 50 M5 / EMA 20 M15 & tutup kembali melewati EMA 9 M5)`
    );
  } else if (m1SurgeAligned) {
    trendScore = Math.max(trendScore, cfg.surgeTrendScore);
    reasons.push(`Lonjakan cepat M1 searah HTF terdeteksi (${params.m1Surge.detail ?? ''})`);
  } else if (isAlignedTrendSweep) {
    trendScore = Math.max(trendScore, cfg.surgeTrendScore);
    reasons.push(params.sweepDetail);
  }
  trendScore = Math.min(30, trendScore);

  if (rawM1SurgeAligned && m1LiveFade && !isAlignedTrendBos && !isRibbonPullback && !isHtfChannelBounce) {
    blockers.push(
      `Lonjakan M1 sedang berbalik arah pada candle M1 berjalan — hindari ${side} di ujung pantulan`
    );
  }

  // 2. Chart Trigger on Closed M5 & M1 Confirmation (max 30)
  let triggerScore = 0;
  let hasChartTrigger = false;

  if (bosAligned) {
    triggerScore += 12;
    hasChartTrigger = true;
    reasons.push(params.m5BosDetail);
  }

  if (patternAligned) {
    triggerScore += 12;
    hasChartTrigger = true;
    reasons.push(`Pola candle M5: ${patternAligned}`);
  } else if (strongImpulseClose) {
    triggerScore += 9;
    hasChartTrigger = true;
    reasons.push(
      `Momentum M5 kuat (${isBuy ? 'Bullish' : 'Bearish'} body ${(m5BodyEff * 100).toFixed(0)}%)`
    );
  }

  if (isSweepReversal || isAlignedTrendSweep) {
    triggerScore += 6;
    hasChartTrigger = true;
    if (!reasons.includes(params.sweepDetail)) {
      reasons.push(params.sweepDetail);
    }
  }

  if (!hasChartTrigger && m1SurgeAligned && params.m1Surge.detail) {
    triggerScore += 14;
    hasChartTrigger = true;
    reasons.push(`Pemicu lonjakan M1: ${params.m1Surge.detail}`);
  }

  if (isRibbonPullback) {
    triggerScore += 10;
    hasChartTrigger = true;
    reasons.push(`Pantulan M5 dari EMA 9/21 menuju ${isBuy ? 'atas' : 'bawah'}`);
  } else if (isHtfChannelBounce) {
    triggerScore += 10;
    hasChartTrigger = true;
  } else if (isBreakoutContinuation && breakoutBrokenLevel !== null) {
    if (!bosAligned && !patternAligned) {
      triggerScore += 12;
    } else if (!bosAligned) {
      triggerScore += 6;
    }
    hasChartTrigger = true;
    reasons.push(
      `Breakout continuation M5 solid (body ${(m5BodyEff * 100).toFixed(0)}%) menembus level ${breakoutBrokenLevel.toFixed(params.digits)} dengan 4 TF searah & headroom bersih`
    );
  }

  if (params.m1Info.ema9 !== null && params.m1Info.lastClose !== null && params.m1Info.lastOpen !== null) {
    if (m1Aligned) {
      triggerScore += 5;
      reasons.push(
        isBuy
          ? 'Konfirmasi mikro M1 bullish di atas EMA 9'
          : 'Konfirmasi mikro M1 bearish di bawah EMA 9'
      );
    } else if (isBuy && params.m1Info.consecutiveAgainstBuy) {
      triggerScore -= 10;
      reasons.push('⚠️ M1 masih mencetak 3 candle merah beruntun');
    } else if (!isBuy && params.m1Info.consecutiveAgainstSell) {
      triggerScore -= 10;
      reasons.push('⚠️ M1 masih mencetak 3 candle hijau beruntun');
    }
  }

  triggerScore = Math.max(0, Math.min(30, triggerScore));
  const hasQualifiedSetup =
    isSweepReversal ||
    isAlignedTrendSweep ||
    isRibbonPullback ||
    isHtfChannelBounce ||
    isAlignedTrendBos ||
    m1SurgeAligned ||
    isBreakoutContinuation;

  if (!hasChartTrigger) {
    blockers.push(`Belum ada pemicu breakout / pola candle M5 yang valid untuk ${side}`);
  } else if (!hasQualifiedSetup) {
    if (reversalSweepAligned && !isSweepReversal) {
      if (!emaWallRoomOk) {
        blockers.push(
          `Sweep Reversal ${side} terhalang dinding EMA 50 M5 / EMA 20 M15 (ruang < $${minEmaWallClearance.toFixed(2)}) — rawan dead-cat bounce`
        );
      } else if (!vwapReversionRoomOk) {
        blockers.push(
          `Ruang mean-reversion menuju Intraday VWAP belum mencukupi untuk Sweep Reversal ${side}`
        );
      } else if (!closedPastOrNearEma9) {
        blockers.push(
          `Candle rejection ${side} belum menutup kembali mendekati EMA 9 M5`
        );
      } else if (extremeH1Blocked) {
        blockers.push(
          `H1 masih tren ekstrem berlawanan (RSI H1 ${params.h1Rsi14.toFixed(1)}) — hindari Sweep Reversal ${side} melawan arus`
        );
      } else if (!asianSweepExhaustionOk) {
        blockers.push(
          `Sweep Reversal ${side} di Sesi Asia belum menunjukkan RSI jenuh yang matang (RSI M5 ${params.m5Rsi14.toFixed(1)})`
        );
      } else {
        blockers.push(
          `Konfirmasi Sweep Reversal ${side} belum lengkap (butuh Pin Bar/Engulfing & konfirmasi M1)`
        );
      }
    } else if (isCounterH1) {
      blockers.push(
        `Counter-trend terhadap H1 (EMA/struktur H1 berlawanan) — hindari ${side} melawan tren utama`
      );
    } else if (!m15EffectiveAligned) {
      blockers.push(
        `Trend M15 (EMA 9/20/50) belum selaras untuk setup lanjutan ${side}`
      );
    } else if (!vwapTrendAligned) {
      blockers.push(
        `Harga masih berada di sisi berlawanan Intraday VWAP (${params.vwap?.toFixed(params.digits) ?? 'N/A'}) untuk trend ${side}`
      );
    } else if (!trendSessionOk) {
      blockers.push(
        `Setup tren ${side} di Sesi Asia belum memenuhi syarat jam matang (>= ${cfg.asianTrendMinHourWib}:00 WIB) & keselarasan H1`
      );
    } else {
      blockers.push(
        `Setup ${side} belum memenuhi pola Pullback EMA / HTF Bounce / Sweep Reversal terkonfirmasi`
      );
    }
  }

  // 3. Momentum Health RSI(14) M5 & M15 (max 15)
  let momentumScore = 0;
  let rsiOk = true;
  if (isBuy) {
    if (params.m5Rsi14 > cfg.rsiBuyMax || params.m15Rsi14 > cfg.m15RsiBuyMax) {
      rsiOk = false;
      blockers.push(
        `RSI overbought (M5: ${params.m5Rsi14.toFixed(1)}, M15: ${params.m15Rsi14.toFixed(1)}) — hindari entry BUY di pucuk`
      );
    } else if (
      params.m5Rsi14 >= cfg.rsiBuyHealthyMin &&
      params.m5Rsi14 <= cfg.rsiBuyHealthyMax &&
      params.m15Rsi14 <= 70
    ) {
      momentumScore = 15;
      reasons.push(`RSI(14) M5 sehat (${params.m5Rsi14.toFixed(1)}) — ruang naik masih terbuka`);
    } else if (
      params.m5Rsi14 >= 32 &&
      params.m5Rsi14 < cfg.rsiBuyHealthyMin &&
      (params.prevM5Rsi === null || params.m5Rsi14 >= params.prevM5Rsi)
    ) {
      momentumScore = 11;
      reasons.push(`RSI(14) M5 memantul naik dari area rendah (${params.m5Rsi14.toFixed(1)})`);
    } else {
      momentumScore = 6;
    }
  } else {
    if (params.m5Rsi14 < cfg.rsiSellMin || params.m15Rsi14 < cfg.m15RsiSellMin) {
      rsiOk = false;
      blockers.push(
        `RSI oversold (M5: ${params.m5Rsi14.toFixed(1)}, M15: ${params.m15Rsi14.toFixed(1)}) — hindari entry SELL di dasar`
      );
    } else if (
      params.m5Rsi14 >= cfg.rsiSellHealthyMin &&
      params.m5Rsi14 <= cfg.rsiSellHealthyMax &&
      params.m15Rsi14 >= 30
    ) {
      momentumScore = 15;
      reasons.push(`RSI(14) M5 sehat (${params.m5Rsi14.toFixed(1)}) — ruang turun masih terbuka`);
    } else if (
      params.m5Rsi14 > cfg.rsiSellHealthyMax &&
      params.m5Rsi14 <= 68 &&
      (params.prevM5Rsi === null || params.m5Rsi14 <= params.prevM5Rsi)
    ) {
      momentumScore = 11;
      reasons.push(`RSI(14) M5 melemah dari area tinggi (${params.m5Rsi14.toFixed(1)})`);
    } else {
      momentumScore = 6;
    }
  }

  // 4. VWAP, Target Headroom ($12 Default Room), & Microstructure (max 25)
  let structureAndFlowScore = 0;

  // 4a. Intraday VWAP (max 8)
  if (params.vwap === null) {
    structureAndFlowScore += 4;
  } else if (isSweepReversal) {
    structureAndFlowScore += 8;
    reasons.push(
      isVwapBreakoutSweep
        ? `Sweep menembus Intraday VWAP (${params.vwap.toFixed(params.digits)}) searah ${side}`
        : `Ruang mean-reversion menuju Intraday VWAP ${params.vwap.toFixed(params.digits)} ($${vwapReversionRoom.toFixed(2)})`
    );
  } else if (isBuy) {
    if (params.entryPrice >= params.vwap) {
      structureAndFlowScore += 8;
      reasons.push(`Harga di atas Intraday VWAP (${params.vwap.toFixed(params.digits)})`);
    } else if (m1SurgeAligned && vwapReversionRoomOk) {
      structureAndFlowScore += 6;
      reasons.push(
        `Ruang lonjakan menuju Intraday VWAP ${params.vwap.toFixed(params.digits)} ($${vwapReversionRoom.toFixed(2)})`
      );
    } else if (params.vwap - params.entryPrice <= params.m5Atr14 * 0.75 && m5DirectionalColor) {
      structureAndFlowScore += 4;
    }
  } else {
    if (params.entryPrice <= params.vwap) {
      structureAndFlowScore += 8;
      reasons.push(`Harga di bawah Intraday VWAP (${params.vwap.toFixed(params.digits)})`);
    } else if (m1SurgeAligned && vwapReversionRoomOk) {
      structureAndFlowScore += 6;
      reasons.push(
        `Ruang lonjakan menuju Intraday VWAP ${params.vwap.toFixed(params.digits)} ($${vwapReversionRoom.toFixed(2)})`
      );
    } else if (params.entryPrice - params.vwap <= params.m5Atr14 * 0.75 && m5DirectionalColor) {
      structureAndFlowScore += 4;
    }
  }

  // 4b. Target Headroom vs S/R, Institutional Day Levels, Asian Range Extremes, & Opposing H1 EMA200 (max 10)
  const checkAsianRangeBoundary =
    !params.isAsianSession || params.wibHour >= cfg.asianWallMinHourWib;
  const obstacleCandidates: number[] = [];
  const checkOpposingEmaWalls =
    !isSweepReversal && !bosAligned && !m5RibbonAligned && !clearedM5Ema21;
  if (isBuy) {
    if (params.nearestResistance !== null && params.nearestResistance > params.entryPrice) {
      obstacleCandidates.push(params.nearestResistance);
    }
    if (params.recentH1Resistance !== null && params.recentH1Resistance > params.entryPrice) {
      obstacleCandidates.push(params.recentH1Resistance);
    }
    if (params.pdh !== null && params.pdh > params.entryPrice) {
      obstacleCandidates.push(params.pdh);
    }
    if (checkAsianRangeBoundary && params.asianHigh !== null && params.asianHigh > params.entryPrice) {
      obstacleCandidates.push(params.asianHigh);
    }
    if (
      h1Ema200 !== null &&
      h1Ema20 !== null &&
      h1Ema20 < h1Ema200 &&
      h1Ema200 > params.entryPrice
    ) {
      obstacleCandidates.push(h1Ema200);
    }
    if (checkOpposingEmaWalls && m5Ema21 !== null && m5Ema21 > params.entryPrice) {
      obstacleCandidates.push(m5Ema21);
    }
    if (checkOpposingEmaWalls && m5Ema50 !== null && m5Ema50 > params.entryPrice) {
      obstacleCandidates.push(m5Ema50);
    }
  } else {
    if (params.nearestSupport !== null && params.nearestSupport < params.entryPrice) {
      obstacleCandidates.push(params.nearestSupport);
    }
    if (params.recentH1Support !== null && params.recentH1Support < params.entryPrice) {
      obstacleCandidates.push(params.recentH1Support);
    }
    if (params.pdl !== null && params.pdl < params.entryPrice) {
      obstacleCandidates.push(params.pdl);
    }
    if (checkAsianRangeBoundary && params.asianLow !== null && params.asianLow < params.entryPrice) {
      obstacleCandidates.push(params.asianLow);
    }
    if (
      h1Ema200 !== null &&
      h1Ema20 !== null &&
      h1Ema20 > h1Ema200 &&
      h1Ema200 < params.entryPrice
    ) {
      obstacleCandidates.push(h1Ema200);
    }
    if (checkOpposingEmaWalls && m5Ema21 !== null && m5Ema21 < params.entryPrice) {
      obstacleCandidates.push(m5Ema21);
    }
    if (checkOpposingEmaWalls && m5Ema50 !== null && m5Ema50 < params.entryPrice) {
      obstacleCandidates.push(m5Ema50);
    }
  }

  const nearestObstacle =
    obstacleCandidates.length > 0
      ? isBuy
        ? Math.min(...obstacleCandidates)
        : Math.max(...obstacleCandidates)
      : null;

  const headroomUsd =
    nearestObstacle !== null
      ? roundPrice(
          isBuy ? nearestObstacle - params.entryPrice : params.entryPrice - nearestObstacle,
          2
        )
      : null;

  const hardStructuralWallCandidates: number[] = [];
  if (isBuy) {
    if (params.nearestResistance !== null && params.nearestResistance > params.entryPrice) {
      hardStructuralWallCandidates.push(params.nearestResistance);
    }
    if (params.h4MajorWallPrice !== null && params.h4MajorWallPrice > params.entryPrice) {
      hardStructuralWallCandidates.push(params.h4MajorWallPrice);
    }
  } else {
    if (params.nearestSupport !== null && params.nearestSupport < params.entryPrice) {
      hardStructuralWallCandidates.push(params.nearestSupport);
    }
    if (params.h4MajorWallPrice !== null && params.h4MajorWallPrice < params.entryPrice) {
      hardStructuralWallCandidates.push(params.h4MajorWallPrice);
    }
  }
  const nearestHardStructuralWall =
    hardStructuralWallCandidates.length > 0
      ? isBuy
        ? Math.min(...hardStructuralWallCandidates)
        : Math.max(...hardStructuralWallCandidates)
      : null;
  const hardStructuralWallDist =
    nearestHardStructuralWall !== null
      ? roundPrice(
          isBuy
            ? nearestHardStructuralWall - params.entryPrice
            : params.entryPrice - nearestHardStructuralWall,
          2
        )
      : null;
  const recentH1WallPrice = isBuy
    ? params.recentH1Resistance !== null && params.recentH1Resistance > params.entryPrice
      ? params.recentH1Resistance
      : null
    : params.recentH1Support !== null && params.recentH1Support < params.entryPrice
      ? params.recentH1Support
      : null;
  const recentH1WallDist =
    recentH1WallPrice !== null
      ? roundPrice(
          isBuy
            ? recentH1WallPrice - params.entryPrice
            : params.entryPrice - recentH1WallPrice,
          2
        )
      : null;
  const isRecentH1SoftEligible =
    !isCounterH1 &&
    h1Aligned &&
    m15EffectiveAligned &&
    (m5RibbonAligned || m5FastRibbonAligned) &&
    vwapTrendAligned;
  const dayLevelDist =
    isBuy && params.pdh !== null && params.pdh > params.entryPrice
      ? roundPrice(params.pdh - params.entryPrice, 2)
      : !isBuy && params.pdl !== null && params.pdl < params.entryPrice
        ? roundPrice(params.entryPrice - params.pdl, 2)
        : null;
  const asianWallLevel = checkAsianRangeBoundary
    ? isBuy
      ? params.asianHigh
      : params.asianLow
    : null;
  const asianWallDist =
    asianWallLevel !== null &&
    ((isBuy && asianWallLevel > params.entryPrice) ||
      (!isBuy && asianWallLevel < params.entryPrice))
      ? roundPrice(
          isBuy ? asianWallLevel - params.entryPrice : params.entryPrice - asianWallLevel,
          2
        )
      : null;
  const h1Ema200WallDist =
    h1Ema200 !== null &&
    h1Ema20 !== null &&
    ((isBuy && h1Ema20 < h1Ema200 && h1Ema200 > params.entryPrice) ||
      (!isBuy && h1Ema20 > h1Ema200 && h1Ema200 < params.entryPrice))
      ? roundPrice(isBuy ? h1Ema200 - params.entryPrice : params.entryPrice - h1Ema200, 2)
      : null;

  const minHeadroomRequired = roundPrice(params.tpUsd * cfg.opposingSrBlockRatio, 2);
  const recentH1MinHeadroom = roundPrice(
    params.tpUsd *
      (isRecentH1SoftEligible ? cfg.recentH1SoftWallBlockRatio : cfg.opposingSrBlockRatio),
    2
  );
  const dynamicEmaWallPrice =
    checkOpposingEmaWalls &&
    isCounterH1 &&
    m5Ema21 !== null &&
    ((isBuy && m5Ema21 > params.entryPrice) || (!isBuy && m5Ema21 < params.entryPrice))
      ? roundPrice(m5Ema21, params.digits)
      : null;
  const dynamicEmaWallDist =
    dynamicEmaWallPrice !== null
      ? roundPrice(
          isBuy ? dynamicEmaWallPrice - params.entryPrice : params.entryPrice - dynamicEmaWallPrice,
          2
        )
      : null;

  let headroomOk = true;
  if (params.vwapBlocked && params.vwapReason) {
    headroomOk = false;
    blockers.push(params.vwapReason);
  } else if (isBuy && params.isAtResistance) {
    headroomOk = false;
    blockers.push(
      `Harga tepat di zona Resistance H4/H1 (${params.nearestResistance?.toFixed(params.digits) ?? 'N/A'})`
    );
  } else if (!isBuy && params.isAtSupport) {
    headroomOk = false;
    blockers.push(
      `Harga tepat di zona Support H4/H1 (${params.nearestSupport?.toFixed(params.digits) ?? 'N/A'})`
    );
  } else if (hardStructuralWallDist !== null && hardStructuralWallDist < minHeadroomRequired) {
    headroomOk = false;
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang ${isBuy ? 'Resistance' : 'Support'} H4/H1 di ${nearestHardStructuralWall?.toFixed(params.digits) ?? 'N/A'} (ruang $${hardStructuralWallDist.toFixed(2)} < min $${minHeadroomRequired.toFixed(2)})`
    );
  } else if (recentH1WallDist !== null && recentH1WallDist < recentH1MinHeadroom) {
    headroomOk = false;
    const wallTypeLabel = isRecentH1SoftEligible ? 'H1 terbaru [soft wall]' : 'H4/H1';
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang ${isBuy ? 'Resistance' : 'Support'} ${wallTypeLabel} di ${recentH1WallPrice?.toFixed(params.digits) ?? 'N/A'} (ruang $${recentH1WallDist.toFixed(2)} < min $${recentH1MinHeadroom.toFixed(2)})`
    );
  } else if (dayLevelDist !== null && dayLevelDist < minHeadroomRequired) {
    headroomOk = false;
    const dayLevelPrice = isBuy ? params.pdh : params.pdl;
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang ${isBuy ? 'PDH' : 'PDL'} di ${dayLevelPrice?.toFixed(params.digits) ?? 'N/A'} (ruang $${dayLevelDist.toFixed(2)} < min $${minHeadroomRequired.toFixed(2)})`
    );
  } else if (asianWallDist !== null && asianWallDist < minHeadroomRequired) {
    headroomOk = false;
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang ${isBuy ? 'Asian High' : 'Asian Low'} di ${asianWallLevel?.toFixed(params.digits) ?? 'N/A'} (ruang $${asianWallDist.toFixed(2)} < min $${minHeadroomRequired.toFixed(2)})`
    );
  } else if (h1Ema200WallDist !== null && h1Ema200WallDist < minHeadroomRequired) {
    headroomOk = false;
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang EMA 200 H1 di ${h1Ema200?.toFixed(params.digits) ?? 'N/A'} (ruang $${h1Ema200WallDist.toFixed(2)} < min $${minHeadroomRequired.toFixed(2)})`
    );
  } else if (dynamicEmaWallDist !== null && dynamicEmaWallDist < minHeadroomRequired) {
    headroomOk = false;
    blockers.push(
      `Ruang menuju TP (${isBuy ? '+' : '-'}$${params.tpUsd.toFixed(0)}) terhalang ${isBuy ? 'Resistance' : 'Support'} dinamis EMA 21 M5 di ${dynamicEmaWallPrice?.toFixed(params.digits) ?? 'N/A'} (ruang $${dynamicEmaWallDist.toFixed(2)} < min $${minHeadroomRequired.toFixed(2)})`
    );
  }

  if (headroomUsd === null || headroomUsd >= params.tpUsd) {
    structureAndFlowScore += 10;
    reasons.push(`Ruang chart bersih >= $${params.tpUsd.toFixed(2)} menuju target TP`);
  } else if (headroomUsd >= minHeadroomRequired) {
    structureAndFlowScore += 6;
  } else if (headroomOk && isRecentH1SoftEligible && headroomUsd >= recentH1MinHeadroom) {
    structureAndFlowScore += 4;
    reasons.push(
      `High/Low H1 terbaru diperlakukan sebagai soft wall (ruang $${headroomUsd.toFixed(2)} >= min $${recentH1MinHeadroom.toFixed(2)}, tren HTF searah)`
    );
  }

  // 4c. Tick Flow & M5 Volume Expansion (max 7)
  let tickFlowOk = true;
  if (params.tickOpposed) {
    tickFlowOk = false;
    blockers.push(params.tickOpposedReason ?? `Tekanan tick live berlawanan tajam dengan ${side}`);
  } else if (params.tickConfirmed) {
    structureAndFlowScore += 7;
    reasons.push(
      `Aliran tick live mendukung ${side} (Velocity ${params.tickMicro.velocityRatio.toFixed(2)}x, Pressure ${params.tickMicro.netTickPressure >= 0 ? '+' : ''}${params.tickMicro.netTickPressure.toFixed(2)})`
    );
  } else {
    const priorVolumes = params.closedM5
      .slice(-11, -1)
      .map((c) => c.volume)
      .filter((v) => v > 0);
    const avgPriorVol =
      priorVolumes.length >= 3
        ? priorVolumes.reduce((s, v) => s + v, 0) / priorVolumes.length
        : 0;
    const hasVolSpike = avgPriorVol > 0 && m5Last.volume >= avgPriorVol * cfg.m5VolumeSpikeMultiplier;
    if (hasVolSpike) {
      structureAndFlowScore += 5;
      reasons.push(`Volume M5 meningkat ${(m5Last.volume / avgPriorVol).toFixed(2)}x rata-rata`);
    } else if (
      (m5Last.volume === 0 || priorVolumes.length < 3) &&
      (isHtfChannelBounce ||
        isRibbonPullback ||
        m1SurgeAligned ||
        isAlignedTrendBos ||
        isAlignedTrendSweep ||
        (isSweepReversal && strongImpulseClose))
    ) {
      structureAndFlowScore += 5;
      reasons.push(
        `Ekspansi momentum candle ${m1SurgeAligned ? 'M1' : 'M5'} searah ${side}`
      );
    } else if (
      params.tickMicro.sampleCount >= 3 &&
      ((isBuy && params.tickMicro.netTickPressure > 0.1) ||
        (!isBuy && params.tickMicro.netTickPressure < -0.1))
    ) {
      structureAndFlowScore += 4;
    }
  }

  const slSafety = evaluateScalpingSlSafety({
    side,
    entryPrice: params.entryPrice,
    slUsd: params.slUsd,
    spreadUsd: params.spreadUsd,
    m5Atr14: params.m5Atr14,
    m15Atr14: params.m15Atr14,
    m5Swings: params.m5Swings,
    vwap: params.vwap,
    m5Ema50,
    digits: params.digits,
  });
  if (!slSafety.slStructureOk) {
    headroomOk = false;
  }
  blockers.push(...slSafety.blockers);

  // Soft penalties / hard guard for counter-H1 & opposing Macro
  if (isCounterH1) {
    if (params.isAsianSession && cfg.blockCounterH1InAsian && !isSweepReversal) {
      blockers.push(
        `Sesi Asia berlawanan arah tren utama H1 (${params.h1Trend}) — hindari ${side} counter-trend di range Asia`
      );
    } else if (!isSweepReversal) {
      const counterBlockerMsg = `Counter-trend terhadap H1 (EMA/struktur H1 berlawanan) — hindari ${side} melawan tren utama`;
      if (!blockers.includes(counterBlockerMsg)) {
        blockers.push(counterBlockerMsg);
      }
      structureAndFlowScore -= 8;
    }
  }
  if ((isBuy && params.fundamental.score <= -2) || (!isBuy && params.fundamental.score >= 2)) {
    structureAndFlowScore -= 8;
  } else if (
    isCounterH1 &&
    ((isBuy && params.fundamental.score <= -1) || (!isBuy && params.fundamental.score >= 1))
  ) {
    structureAndFlowScore -= 4;
  }

  // Overextension from true session Intraday VWAP (measured in H1 ATR & proportional TP cap)
  const vwapDirectedDist =
    params.vwap !== null
      ? isBuy
        ? params.entryPrice - params.vwap
        : params.vwap - params.entryPrice
      : 0;
  const maxVwapAllowed = isSweepReversal
    ? Infinity
    : Math.min(
        params.h1Atr14 * cfg.maxVwapTrendExtensionH1Atr,
        Math.max(params.tpUsd * cfg.maxVwapTrendExtensionTpRatio, cfg.minVwapTrendFloorUsd)
      );
  const vwapOverextended =
    !isSweepReversal &&
    params.vwap !== null &&
    params.h1Atr14 > 0 &&
    vwapDirectedDist > maxVwapAllowed;

  const ema9DirectedDist =
    m5Ema9 !== null
      ? isBuy
        ? params.entryPrice - m5Ema9
        : m5Ema9 - params.entryPrice
      : 0;
  const baseMaxEma9Allowed = Math.min(
    params.tpUsd * cfg.maxEma9ExtensionTpRatio,
    Math.max(params.m5Atr14 * cfg.maxEma9ExtensionM5Atr, params.tpUsd * cfg.minEma9FloorTpRatio)
  );
  const surgeOriginPrice =
    m1SurgeAligned && params.m1Surge.originOpen !== null
      ? params.m1Surge.originOpen
      : m5Last.open;
  const surgeOriginDistFromEma9 =
    m5Ema9 !== null
      ? isBuy
        ? surgeOriginPrice - m5Ema9
        : m5Ema9 - surgeOriginPrice
      : Infinity;
  const maxEma9Allowed =
    m1SurgeAligned && surgeOriginDistFromEma9 <= baseMaxEma9Allowed
      ? Math.min(
          params.tpUsd * cfg.surgeMaxEma9ExtensionTpRatio,
          Math.max(
            params.m5Atr14 * cfg.surgeMaxEma9ExtensionM5Atr,
            params.tpUsd * cfg.surgeMinEma9FloorTpRatio
          )
        )
      : baseMaxEma9Allowed;
  const ema9Overextended =
    !isSweepReversal &&
    m5Ema9 !== null &&
    params.m5Atr14 > 0 &&
    ema9DirectedDist > maxEma9Allowed;

  const chaseAnchorClose =
    m1SurgeAligned && !bosAligned && !patternAligned && params.m1Surge.lastClose !== null
      ? params.m1Surge.lastClose
      : m5Last.close;
  const postCloseChaseDist = isBuy
    ? params.entryPrice - chaseAnchorClose
    : chaseAnchorClose - params.entryPrice;
  const maxPostCloseChase = Math.min(
    params.tpUsd * cfg.maxPostCloseChaseTpRatio,
    Math.max(1.5, params.m5Atr14 * cfg.maxPostCloseChaseM5Atr)
  );
  const postCloseChasing = params.m5Atr14 > 0 && postCloseChaseDist > maxPostCloseChase;

  const overextensionOk =
    (!params.overextension.isOverextended || params.overextension.blockedSide !== side || isSweepReversal) &&
    !vwapOverextended &&
    !ema9Overextended &&
    !postCloseChasing;
  if (
    !isSweepReversal &&
    params.overextension.isOverextended &&
    params.overextension.blockedSide === side &&
    params.overextension.banner
  ) {
    blockers.push(params.overextension.banner);
  }
  if (vwapOverextended && params.vwap !== null) {
    const h1AtrMult = vwapDirectedDist / Math.max(0.01, params.h1Atr14);
    blockers.push(
      `Harga terlalu jauh dari VWAP ${params.vwap.toFixed(params.digits)} (+$${vwapDirectedDist.toFixed(2)} / ${h1AtrMult.toFixed(1)}x ATR H1, batas $${maxVwapAllowed.toFixed(2)}) — hindari kejar harga`
    );
  }
  if (ema9Overextended && m5Ema9 !== null) {
    blockers.push(
      `Harga sudah menjauh $${ema9DirectedDist.toFixed(2)} dari EMA9 M5 (${m5Ema9.toFixed(params.digits)}, batas $${maxEma9Allowed.toFixed(2)}) — tunggu pullback`
    );
  }
  if (postCloseChasing) {
    blockers.push(
      `Entry sudah bergeser $${postCloseChaseDist.toFixed(2)} melewati close candle ${m1SurgeAligned && !bosAligned && !patternAligned ? 'M1' : 'M5'} (${chaseAnchorClose.toFixed(params.digits)}, batas $${maxPostCloseChase.toFixed(2)}) — jangan kejar harga`
    );
  }

  structureAndFlowScore = Math.max(0, Math.min(25, structureAndFlowScore));
  const totalScore = Math.max(
    0,
    Math.min(100, trendScore + triggerScore + momentumScore + structureAndFlowScore)
  );

  return {
    side,
    totalScore,
    trendScore,
    triggerScore,
    momentumScore,
    structureAndFlowScore,
    hasChartTrigger,
    rsiOk,
    headroomOk,
    tickFlowOk,
    overextensionOk,
    slVolatilityOk: slSafety.slVolatilityOk,
    headroomUsd,
    blockers,
    reasons,
  };
}

interface LabeledZoneLevel {
  price: number;
  label: string;
  priority: number;
}

function buildZoneBand(params: {
  anchor: LabeledZoneLevel;
  pool: LabeledZoneLevel[];
  maxRadius: number;
  pad: number;
  digits: number;
  side: SignalSide;
  referencePrice: number;
}): PriceZoneBand {
  const { anchor, pool, maxRadius, pad, digits, side, referencePrice } = params;
  const members = pool.filter((lvl) => Math.abs(lvl.price - anchor.price) <= maxRadius);
  const prices = members.map((m) => m.price);
  let low = Math.min(...prices);
  let high = Math.max(...prices);
  if (high - low < pad) {
    low = anchor.price - pad;
    high = anchor.price + pad;
  }
  if (side === 'BUY') {
    high = Math.min(high, referencePrice);
    if (low > high) low = high - pad;
  } else {
    low = Math.max(low, referencePrice);
    if (high < low) high = low + pad;
  }

  const orderedLabels = [...members]
    .sort((a, b) => b.priority - a.priority || Math.abs(a.price - anchor.price) - Math.abs(b.price - anchor.price))
    .map((m) => m.label);
  const uniqueLabels = Array.from(new Set(orderedLabels)).slice(0, 3);

  return {
    low: roundPrice(low, digits),
    high: roundPrice(high, digits),
    confluence: uniqueLabels,
  };
}

/**
 * Builds dynamic intraday BUY pullback zones and SELL supply/resistance zones
 * using active EMAs, VWAP, PDH/PDL, Fib retracements, and H4/H1 S/R pivots.
 */
export function computeScalpingZones(params: {
  referencePrice: number;
  digits: number;
  m5Atr14: number;
  m15Atr14: number;
  h1Trend: StructureTrend;
  closedM5: Candle[];
  m5Swings: { swingHighs: SwingPoint[]; swingLows: SwingPoint[] };
  m5Ema9: number | null;
  m5Ema21: number | null;
  m5Ema50: number | null;
  m15Ema20: number | null;
  m15Ema50: number | null;
  h1Ema200: number | null;
  vwap: number | null;
  pdh: number | null;
  pdl: number | null;
  asianHigh: number | null;
  asianLow: number | null;
  activeSupports: number[];
  activeResistances: number[];
  allSupports: number[];
  allResistances: number[];
  nowMs: number;
}): ScalpingZonesSnapshot {
  const { referencePrice, digits, m5Atr14, m15Atr14, h1Trend, nowMs } = params;
  const pad = roundPrice(Math.max(0.5, Math.min(2.5, m5Atr14 * 0.25)), digits);

  // Intraday leg for Fib retracements (current server day or fallback last 48 M5 bars)
  const dayKey = getServerTradingDayKey(nowMs);
  const dayBars = params.closedM5.filter((c) => getServerTradingDayKey(c.timeMs) === dayKey);
  const legBars = dayBars.length >= 8 ? dayBars : params.closedM5.slice(-48);
  const fibLevels: Array<{ price: number; label: string; kind: 'SUP' | 'RES' }> = [];
  let fib618: number | null = null;
  if (legBars.length >= 4) {
    let lowBar = legBars[0];
    let highBar = legBars[0];
    for (const bar of legBars) {
      if (bar.low < lowBar.low) lowBar = bar;
      if (bar.high > highBar.high) highBar = bar;
    }
    const legRange = highBar.high - lowBar.low;
    if (legRange >= Math.max(4, m15Atr14)) {
      if (lowBar.timeMs <= highBar.timeMs) {
        fib618 = roundPrice(highBar.high - legRange * 0.618, digits);
        fibLevels.push(
          { price: roundPrice(highBar.high - legRange * 0.236, digits), label: 'Fib 23.6%', kind: 'SUP' },
          { price: roundPrice(highBar.high - legRange * 0.382, digits), label: 'Fib 38.2%', kind: 'SUP' },
          { price: roundPrice(highBar.high - legRange * 0.5, digits), label: 'Fib 50%', kind: 'SUP' },
          { price: fib618, label: 'Fib 61.8%', kind: 'SUP' }
        );
      } else {
        fib618 = roundPrice(lowBar.low + legRange * 0.618, digits);
        fibLevels.push(
          { price: roundPrice(lowBar.low + legRange * 0.236, digits), label: 'Fib 23.6%', kind: 'RES' },
          { price: roundPrice(lowBar.low + legRange * 0.382, digits), label: 'Fib 38.2%', kind: 'RES' },
          { price: roundPrice(lowBar.low + legRange * 0.5, digits), label: 'Fib 50%', kind: 'RES' },
          { price: fib618, label: 'Fib 61.8%', kind: 'RES' }
        );
      }
    }
  }

  const buyCandidates: LabeledZoneLevel[] = [];
  const sellCandidates: LabeledZoneLevel[] = [];
  const pushLevel = (
    target: 'BUY' | 'SELL' | 'AUTO',
    price: number | null,
    label: string,
    priority: number
  ) => {
    if (price === null || !Number.isFinite(price)) return;
    if ((target === 'BUY' || target === 'AUTO') && price < referencePrice) {
      buyCandidates.push({ price: roundPrice(price, digits), label, priority });
    }
    if ((target === 'SELL' || target === 'AUTO') && price > referencePrice) {
      sellCandidates.push({ price: roundPrice(price, digits), label, priority });
    }
  };

  pushLevel('AUTO', params.m5Ema9, 'EMA9 M5', 3);
  pushLevel('AUTO', params.m5Ema21, 'EMA21 M5', 4);
  pushLevel('AUTO', params.m5Ema50, 'EMA50 M5', 4);
  pushLevel('AUTO', params.m15Ema20, 'EMA20 M15', 5);
  pushLevel('AUTO', params.m15Ema50, 'EMA50 M15', 5);
  pushLevel('AUTO', params.h1Ema200, 'EMA200 H1', 6);
  pushLevel('AUTO', params.vwap, 'VWAP', 6);
  pushLevel('AUTO', params.pdh, 'PDH', 5);
  pushLevel('AUTO', params.pdl, 'PDL', 5);
  pushLevel('BUY', params.asianLow, 'Asian Low', 4);
  pushLevel('SELL', params.asianHigh, 'Asian High', 4);

  for (const f of fibLevels) {
    pushLevel(f.kind === 'SUP' ? 'BUY' : 'SELL', f.price, f.label, f.label === 'Fib 50%' ? 5 : 4);
  }
  for (const sh of params.m5Swings.swingHighs.slice(-3)) {
    pushLevel('AUTO', sh.price, 'Swing M5', 2);
  }
  for (const sl of params.m5Swings.swingLows.slice(-3)) {
    pushLevel('AUTO', sl.price, 'Swing M5', 2);
  }
  for (const s of params.activeSupports) {
    pushLevel('BUY', s, 'S/R H4/H1', 6);
  }
  for (const r of params.activeResistances) {
    pushLevel('SELL', r, 'Supply H4/H1', 6);
  }
  for (const s of params.allSupports.slice(0, 4)) {
    pushLevel('BUY', s, 'Pivot H4/H1', 3);
  }
  for (const r of params.allResistances.slice(0, 4)) {
    pushLevel('SELL', r, 'Pivot H4/H1', 3);
  }

  // BUY zones below reference price
  const nearFloor = referencePrice - Math.max(8, m15Atr14 * 1.8);
  const buyNearPool = buyCandidates
    .filter((c) => c.price >= nearFloor && c.priority >= 2)
    .sort((a, b) => b.price - a.price);
  let buyNearZone: PriceZoneBand | null = null;
  if (buyNearPool.length > 0) {
    const anchor =
      buyNearPool.find((c) => c.label === 'EMA21 M5' || c.label === 'Fib 23.6%' || c.label === 'VWAP') ??
      buyNearPool[0];
    buyNearZone = buildZoneBand({
      anchor,
      pool: buyNearPool,
      maxRadius: Math.max(3.5, Math.min(6.0, m15Atr14 * 0.9)),
      pad,
      digits,
      side: 'BUY',
      referencePrice,
    });
  }

  const buyMainCeiling = buyNearZone ? buyNearZone.low - 1.0 : referencePrice;
  const buyMainFloor = referencePrice - Math.max(25, m15Atr14 * 5.0);
  const buyMainPool = buyCandidates
    .filter((c) => c.price < buyMainCeiling && c.price >= buyMainFloor && c.priority >= 3)
    .sort((a, b) => b.priority - a.priority || b.price - a.price);
  let buyMainZone: PriceZoneBand | null = null;
  if (buyMainPool.length > 0) {
    const anchor = buyMainPool[0];
    buyMainZone = buildZoneBand({
      anchor,
      pool: buyMainPool,
      maxRadius: Math.max(4.5, Math.min(6.5, m15Atr14 * 1.0)),
      pad,
      digits,
      side: 'BUY',
      referencePrice: Math.min(referencePrice, buyMainCeiling),
    });
  } else if (params.activeSupports.length > 0) {
    const sup = params.activeSupports.find((s) => s < buyMainCeiling) ?? params.activeSupports[0];
    if (sup < referencePrice) {
      buyMainZone = buildZoneBand({
        anchor: { price: sup, label: 'S/R H4/H1', priority: 6 },
        pool: [{ price: sup, label: 'S/R H4/H1', priority: 6 }],
        maxRadius: pad,
        pad,
        digits,
        side: 'BUY',
        referencePrice,
      });
    }
  }

  // SELL zones above reference price
  const sellNearPool = sellCandidates
    .filter((c) => c.priority >= 3)
    .sort((a, b) => a.price - b.price);
  let sellNearZone: PriceZoneBand | null = null;
  if (sellNearPool.length > 0) {
    const anchor = sellNearPool[0];
    sellNearZone = buildZoneBand({
      anchor,
      pool: sellNearPool,
      maxRadius: Math.max(4.5, Math.min(6.5, m15Atr14 * 1.0)),
      pad,
      digits,
      side: 'SELL',
      referencePrice,
    });
  }

  const sellMajorFloor = sellNearZone ? sellNearZone.high + 2.0 : referencePrice;
  const sellMajorCandidates = sellCandidates
    .filter((c) => c.price > sellMajorFloor && c.priority >= 3)
    .sort((a, b) => a.price - b.price);
  let sellMajorZone: PriceZoneBand | null = null;
  if (sellMajorCandidates.length > 0) {
    const activeAbove = sellMajorCandidates.find((c) => c.label === 'Supply H4/H1');
    const anchor = activeAbove ?? sellMajorCandidates[0];
    sellMajorZone = buildZoneBand({
      anchor,
      pool: sellMajorCandidates,
      maxRadius: Math.max(8.0, Math.min(12.0, m15Atr14 * 1.8)),
      pad,
      digits,
      side: 'SELL',
      referencePrice: Math.max(referencePrice, sellMajorFloor),
    });
  }

  let invalidationSide: SignalSide | null = null;
  let invalidationLevel: number | null = null;
  let invalidationLabel: string | null = null;
  if (h1Trend === 'UPTREND') {
    invalidationSide = 'BUY';
    if (params.m15Ema50 !== null && params.m15Ema50 < referencePrice) {
      invalidationLevel = roundPrice(params.m15Ema50, digits);
      invalidationLabel = 'EMA50 M15';
    } else if (fib618 !== null && fib618 < referencePrice) {
      invalidationLevel = fib618;
      invalidationLabel = 'Fib 61.8%';
    } else if (params.activeSupports[0] !== undefined) {
      invalidationLevel = roundPrice(params.activeSupports[0], digits);
      invalidationLabel = 'S/R H4/H1';
    }
  } else if (h1Trend === 'DOWNTREND') {
    invalidationSide = 'SELL';
    if (params.m15Ema50 !== null && params.m15Ema50 > referencePrice) {
      invalidationLevel = roundPrice(params.m15Ema50, digits);
      invalidationLabel = 'EMA50 M15';
    } else if (fib618 !== null && fib618 > referencePrice) {
      invalidationLevel = fib618;
      invalidationLabel = 'Fib 61.8%';
    } else if (params.activeResistances[0] !== undefined) {
      invalidationLevel = roundPrice(params.activeResistances[0], digits);
      invalidationLabel = 'Supply H4/H1';
    }
  }

  return {
    buyNearZone,
    buyMainZone,
    sellNearZone,
    sellMajorZone,
    invalidationSide,
    invalidationLevel,
    invalidationLabel,
  };
}

/**
 * Pure, anti-repainting XAU/USD scalping analyzer.
 * Detects short-term chart momentum / structure setups targeting fixed TP/SL (default $12 / $12).
 */
export function analyzeScalpingSetup(params: {
  input: ScalpingInput;
  calendar: CalendarCheckResult;
  fundamental: FundamentalAnalysisResult;
  tickMicrostructure: TickMicrostructureSnapshot;
  session: SessionEvaluation;
  tickAnalyzer: TickMicrostructureAnalyzer;
}): ScalpingValidationResult {
  const { input, calendar, fundamental, tickMicrostructure, session, tickAnalyzer } = params;
  const nowMs = input.nowMs ?? input.tick.timestampMs;
  const digits = input.digits ?? deriveDigitsFromPoint(input.pointSize);
  const contractSize = input.contractSize ?? XAUUSD_CONTRACT_SIZE_OZ;
  const cfg = STRATEGY_CONFIG.scalping;
  const tpUsd = roundPrice(input.tpUsd ?? cfg.defaultTpUsd, 2);
  const slUsd = roundPrice(input.slUsd ?? cfg.defaultSlUsd, 2);
  const rrr = slUsd > 0 ? roundPrice(tpUsd / slUsd, 2) : 1;
  const tpPoints = input.pointSize > 0 ? Math.round(tpUsd / input.pointSize) : 0;
  const slPoints = input.pointSize > 0 ? Math.round(slUsd / input.pointSize) : 0;
  const standardSpreadPoints = normalizeSpreadToStandardPoints(
    input.tick.spreadPoints,
    input.pointSize
  );
  const timestampWib = formatDualWibMt5Timestamp(nowMs);

  const closedM1 = getClosedCandlesForTimeframe(
    input.m1Candles ?? [],
    TIMEFRAME_MS.M1,
    nowMs
  );
  const closedM5 = getClosedCandlesForTimeframe(input.m5Candles, TIMEFRAME_MS.M5, nowMs);
  const closedM15 = getClosedCandlesForTimeframe(input.m15Candles, TIMEFRAME_MS.M15, nowMs);
  const closedH1 = getClosedCandlesForTimeframe(input.h1Candles, TIMEFRAME_MS.H1, nowMs);
  const closedH4 = getClosedCandlesForTimeframe(input.h4Candles, TIMEFRAME_MS.H4, nowMs);

  const m5Closes = closedM5.map((c) => c.close);
  const m15Closes = closedM15.map((c) => c.close);
  const h1Closes = closedH1.map((c) => c.close);

  const m5Ema9 = getLatestDefined(calculateEMA(m5Closes, cfg.m5EmaFastPeriod));
  const m5Ema21 = getLatestDefined(calculateEMA(m5Closes, cfg.m5EmaMediumPeriod));
  const m5Ema50 = getLatestDefined(calculateEMA(m5Closes, cfg.m5EmaSlowPeriod));
  const m15Ema9Series = calculateEMA(m15Closes, cfg.m15EmaUltraFastPeriod);
  const m15Ema9 = getLatestDefined(m15Ema9Series);
  const prevM15Ema9 =
    m15Ema9Series.length >= 2 ? m15Ema9Series[m15Ema9Series.length - 2] : null;
  const m15Ema20Series = calculateEMA(m15Closes, cfg.m15EmaFastPeriod);
  const m15Ema20 = getLatestDefined(m15Ema20Series);
  const prevM15Ema20 =
    m15Ema20Series.length >= 2 ? m15Ema20Series[m15Ema20Series.length - 2] : null;
  const m15Ema50 = getLatestDefined(calculateEMA(m15Closes, cfg.m15EmaSlowPeriod));
  const h1Ema20 = getLatestDefined(calculateEMA(h1Closes, cfg.h1EmaFastPeriod));
  const h1Ema50 = getLatestDefined(calculateEMA(h1Closes, cfg.h1EmaSlowPeriod));
  const h1Ema200 = getLatestDefined(calculateEMA(h1Closes, cfg.h1EmaTrendPeriod));

  const m5RsiSeries = calculateRSI(m5Closes, cfg.rsiPeriod);
  const m15RsiSeries = calculateRSI(m15Closes, cfg.rsiPeriod);
  const h1RsiSeries = calculateRSI(h1Closes, cfg.rsiPeriod);
  const m5Rsi14 = roundPrice(getLatestDefined(m5RsiSeries) ?? 50, 1);
  const prevM5Rsi = m5RsiSeries.length >= 2 ? m5RsiSeries[m5RsiSeries.length - 2] : null;
  const m15Rsi14 = roundPrice(getLatestDefined(m15RsiSeries) ?? 50, 1);
  const h1Rsi14 = roundPrice(getLatestDefined(h1RsiSeries) ?? 50, 1);

  const m5AtrSeries = calculateATR(closedM5, cfg.rsiPeriod);
  const m15AtrSeries = calculateATR(closedM15, cfg.rsiPeriod);
  const h1AtrSeries = calculateATR(closedH1, cfg.rsiPeriod);

  const m5Atr14 = roundPrice(getLatestDefined(m5AtrSeries) ?? 1.0, 2);
  const m15Atr14 = roundPrice(getLatestDefined(m15AtrSeries) ?? 2.0, 2);
  const h1Atr14 = roundPrice(getLatestDefined(h1AtrSeries) ?? m15Atr14 * 2, 2);

  const m5VolRegime = evaluateVolatilityRegime(m5AtrSeries, m5Atr14);
  const m15VolRegime = evaluateVolatilityRegime(m15AtrSeries, m15Atr14);

  const m1Info = classifyM1Trend(closedM1);
  const m5Trend: StructureTrend =
    m5Ema9 !== null && m5Ema21 !== null && m5Closes.length > 0
      ? m5Closes[m5Closes.length - 1] > m5Ema9 && m5Ema9 > m5Ema21
        ? 'UPTREND'
        : m5Closes[m5Closes.length - 1] < m5Ema9 && m5Ema9 < m5Ema21
          ? 'DOWNTREND'
          : 'SIDEWAYS'
      : 'SIDEWAYS';
  const m15Trend: StructureTrend =
    m15Ema20 !== null && m15Ema50 !== null && m15Closes.length > 0
      ? m15Closes[m15Closes.length - 1] > m15Ema20 && m15Ema20 > m15Ema50
        ? 'UPTREND'
        : m15Closes[m15Closes.length - 1] < m15Ema20 && m15Ema20 < m15Ema50
          ? 'DOWNTREND'
          : 'SIDEWAYS'
      : 'SIDEWAYS';
  const h1Struct = classifyMarketStructure(closedH1);
  const h1LastClose = h1Closes.length > 0 ? h1Closes[h1Closes.length - 1] : null;
  const effectiveH1Trend: StructureTrend =
    h1LastClose !== null && h1Ema20 !== null && h1Ema50 !== null
      ? h1LastClose > h1Ema20 && h1Ema20 > h1Ema50
        ? 'UPTREND'
        : h1LastClose < h1Ema20 && h1Ema20 < h1Ema50
          ? 'DOWNTREND'
          : h1Struct.trend
      : h1Struct.trend;

  const m5Last = closedM5[closedM5.length - 1] ?? null;
  const m5Prev = closedM5[closedM5.length - 2] ?? null;
  const m15Last = closedM15[closedM15.length - 1] ?? null;
  const m15Prev = closedM15[closedM15.length - 2] ?? null;
  const currentFormingM1 =
    (input.m1Candles ?? []).find(
      (c) => c.timeMs <= nowMs && c.timeMs + TIMEFRAME_MS.M1 > nowMs
    ) ?? null;
  const m1Surge = detectM1Surge({
    closedM1,
    m1Ema9: m1Info.ema9,
    m5Atr14,
    m5LastTimeMs: m5Last?.timeMs ?? null,
  });
  const m5Swings = detectSwingPoints(closedM5.slice(-36), 2, 2);
  const recentH1Levels = detectRecentUnconfirmedH1Levels(closedH1);
  const recentH1Extremes = detectRecentUnconfirmedH1Extremes(closedH1, input.tick.bid);

  const sr = detectH4H1SupportResistance({
    h4Candles: closedH4,
    h1Candles: closedH1,
    referencePrice: input.tick.bid,
    atr14: m15Atr14,
    probeCandle: m5Last ?? m15Last,
    excludeBrokenPivots: true,
  });
  const srAll = detectH4H1SupportResistance({
    h4Candles: closedH4,
    h1Candles: closedH1,
    referencePrice: input.tick.bid,
    atr14: m15Atr14,
    probeCandle: m5Last ?? m15Last,
    excludeBrokenPivots: false,
  });
  const h4OnlySr = detectH4H1SupportResistance({
    h4Candles: closedH4,
    h1Candles: [],
    referencePrice: input.tick.bid,
    atr14: m15Atr14,
    probeCandle: m5Last ?? m15Last,
    excludeBrokenPivots: true,
  });

  const vwapContext = computeIntradayVwapContext({
    m15Candles: input.m15Candles,
    d1Candles: input.d1Candles,
    currentPrice: input.tick.bid,
    nowMs,
    digits,
  });

  const overextension = evaluateOverextensionGuard({
    price: input.tick.bid,
    h1Candles: input.h1Candles,
    m15Candles: input.m15Candles,
    vwapContext,
    session,
    nowMs,
  });

  const sweepSupports = Array.from(
    new Set(
      [...sr.supports, vwapContext.pdl, vwapContext.asianLow, vwapContext.vwap].filter(
        (v): v is number => v !== null
      )
    )
  );
  const sweepResistances = Array.from(
    new Set(
      [...sr.resistances, vwapContext.pdh, vwapContext.asianHigh, vwapContext.vwap].filter(
        (v): v is number => v !== null
      )
    )
  );
  const m5Sweep = detectLiquiditySweep({
    candles: closedM5.slice(-(cfg.sweepLookbackBarsM5 + 1)),
    atr14: m5Atr14,
    supportLevels: sweepSupports,
    resistanceLevels: sweepResistances,
    lookbackBars: cfg.sweepLookbackBarsM5,
  });
  const rawM15Sweep = detectLiquiditySweep({
    candles: closedM15.slice(-2),
    atr14: m15Atr14,
    supportLevels: sweepSupports,
    resistanceLevels: sweepResistances,
    lookbackBars: 1,
  });
  const m15SweepInvalidatedByNewerM5 =
    rawM15Sweep.confirmed &&
    rawM15Sweep.sweptLevel !== null &&
    m15Last !== null &&
    closedM5.some(
      (bar) =>
        bar.timeMs >= m15Last.timeMs + TIMEFRAME_MS.M15 &&
        (rawM15Sweep.side === 'BUY'
          ? bar.close <= rawM15Sweep.sweptLevel!
          : bar.close >= rawM15Sweep.sweptLevel!)
    );
  const m15Sweep = m15SweepInvalidatedByNewerM5
    ? {
        confirmed: false,
        side: null,
        sweptLevel: null,
        penetrationUsd: 0,
        detail: 'Liquidity Sweep M15 terbantahkan oleh close M5 berikutnya',
      }
    : rawM15Sweep;
  const activeSweep = m5Sweep.confirmed ? m5Sweep : m15Sweep;

  const m5Bos = detectBreakOfStructure(closedM5, 'M5', { requireFreshCross: true });
  const m5Conviction = evaluateCandleConviction(m5Prev, m5Last);

  const minRequiredScore =
    session.session === 'ASIAN_RANGE'
      ? cfg.asianMinConfidenceScore
      : cfg.minConfidenceScore;

  const lotCalc = calculateLotSize({
    equityUsd: input.equityUsd,
    riskPercent: input.riskPercent,
    slDistancePrice: slUsd,
    contractSize,
    minLot: input.minLot,
    maxLot: input.maxLot,
    lotStep: input.lotStep,
  });
  const projectedProfitUsd = roundPrice(lotCalc.recommendedLot * tpUsd * contractSize, 2);
  const projectedLossUsd = roundPrice(lotCalc.recommendedLot * slUsd * contractSize, 2);

  // Global Hard Safety Gates
  const globalBlockers: string[] = [];
  const marketOpenOk = !isGoldMarketClosedWib(nowMs);
  if (!marketOpenOk) {
    globalBlockers.push('Market XAU/USD sedang libur akhir pekan');
  }

  const spreadUsd = Math.max(0, input.tick.ask - input.tick.bid);
  const spreadOk =
    standardSpreadPoints <= input.maxSpreadPoints &&
    !tickMicrostructure.isSpreadAnomaly &&
    spreadUsd <= tpUsd * cfg.maxSpreadShareOfTp;
  if (!spreadOk) {
    globalBlockers.push(
      tickMicrostructure.spreadAnomalyReason ??
        `Spread terlalu lebar (${standardSpreadPoints} pts / $${spreadUsd.toFixed(2)}) untuk scalping TP $${tpUsd.toFixed(0)}`
    );
  }

  const newsOk = !calendar.isBlackout && !calendar.isPreNewsCutoff;
  if (!newsOk) {
    const evName =
      calendar.activeBlackoutEvents[0]?.title ??
      calendar.activePreNewsCutoffEvents[0]?.title ??
      'USD News';
    globalBlockers.push(`Jendela berita berisiko (${evName}) — tahan scalping`);
  }

  const isLateNyBlocked = cfg.blockLateNy && session.session === 'LATE_NY';
  const sessionOk = !session.isBlackout && !isLateNyBlocked;
  if (!sessionOk) {
    globalBlockers.push(
      isLateNyBlocked
        ? 'Sesi Late NY (23:31–03:54 WIB) diblokir untuk scalping karena likuiditas tipis dan rawan fakeout'
        : session.detail
    );
  }

  const insufficientM5 = closedM5.length < 22 || m5Last === null;
  const volatilityOk =
    !insufficientM5 &&
    !m5VolRegime.isDeadMarket &&
    !m15VolRegime.isDeadMarket &&
    m5Atr14 >= cfg.minM5AtrUsd;
  if (insufficientM5) {
    globalBlockers.push(`Data candle closed M5 belum cukup (${closedM5.length}/22 bar)`);
  } else if (!volatilityOk) {
    globalBlockers.push(
      m5VolRegime.isDeadMarket
        ? m5VolRegime.detail
        : m15VolRegime.isDeadMarket
          ? m15VolRegime.detail
          : `Volatilitas M5 terlalu rendah (ATR $${m5Atr14.toFixed(2)} < $${cfg.minM5AtrUsd.toFixed(2)})`
    );
  }

  const baseMetrics: ScalpingMetricsSnapshot = {
    m5Ema9: m5Ema9 !== null ? roundPrice(m5Ema9, digits) : null,
    m5Ema21: m5Ema21 !== null ? roundPrice(m5Ema21, digits) : null,
    m5Ema50: m5Ema50 !== null ? roundPrice(m5Ema50, digits) : null,
    m5Rsi14,
    m5Atr14,
    m15Rsi14,
    m15Atr14,
    h1Atr14,
    m1Trend: m1Info.trend,
    m5Trend,
    m15Trend,
    h1Trend: effectiveH1Trend,
    vwap: vwapContext.vwap,
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
    headroomUsd: null,
    m5Pattern: m5Conviction.bullishPattern ?? m5Conviction.bearishPattern,
    m5Bos: m5Bos.detail,
  };

  if (insufficientM5) {
    return {
      decision: 'WAIT',
      decisionLabel: 'WAIT & SEE',
      potentialDirection: 'NEUTRAL',
      confidenceScore: {
        total: 0,
        trendScore: 0,
        triggerScore: 0,
        momentumScore: 0,
        structureAndFlowScore: 0,
        minRequiredScore,
      },
      tpUsd,
      slUsd,
      rrr,
      entry: null,
      takeProfit: null,
      stopLoss: null,
      tpPoints,
      slPoints,
      recommendedLot: lotCalc.recommendedLot,
      projectedProfitUsd,
      projectedLossUsd,
      minLotClamped: Boolean(lotCalc.minLotClamped),
      actualRiskPercent: lotCalc.actualRiskPercent ?? input.riskPercent,
      effectiveRiskPercent: input.riskPercent,
      contractSize,
      digits,
      spreadPoints: standardSpreadPoints,
      maxSpreadPoints: input.maxSpreadPoints,
      tick: input.tick,
      session,
      calendar,
      fundamental,
      tickMicrostructure,
      overextension,
      metrics: baseMetrics,
      protections: {
        marketOpenOk,
        spreadOk,
        newsOk,
        sessionOk,
        volatilityOk: false,
        overextensionOk: !overextension.isOverextended,
        rsiOk: true,
        headroomOk: true,
        tickFlowOk: true,
        blockers: globalBlockers,
      },
      reasons: globalBlockers,
      signal: null,
      candleTimeMs: null,
      timestampWib,
    };
  }

  const buyVwapEval = evaluateVwapLocation({
    side: 'BUY',
    price: input.tick.ask,
    atr14: m15Atr14,
    context: vwapContext,
  });
  const sellVwapEval = evaluateVwapLocation({
    side: 'SELL',
    price: input.tick.bid,
    atr14: m15Atr14,
    context: vwapContext,
  });
  const buyMicroCheck = tickAnalyzer.evaluateDirection('BUY', tickMicrostructure);
  const sellMicroCheck = tickAnalyzer.evaluateDirection('SELL', tickMicrostructure);

  const m15LastClose = m15Closes.length > 0 ? m15Closes[m15Closes.length - 1] : null;
  const isAsianSession = session.session === 'ASIAN_RANGE';
  const isKillzoneSession =
    session.session === 'LONDON_KILLZONE' || session.session === 'NY_OVERLAP_KILLZONE';
  const wibHour = getWibDateParts(nowMs).hour;

  const buyEval = evaluateSideCandidate({
    side: 'BUY',
    entryPrice: roundPrice(input.tick.ask, digits),
    bidPrice: roundPrice(input.tick.bid, digits),
    tpUsd,
    slUsd,
    spreadUsd,
    closedM5,
    m5Last,
    m5Prev,
    m5Ema9,
    m5Ema21,
    m5Ema50,
    m5Swings,
    m5Rsi14,
    prevM5Rsi,
    m5Atr14,
    m5BosDirection: m5Bos.direction,
    m5BosBrokenLevel: m5Bos.brokenLevel,
    m5BosDetail: m5Bos.detail,
    m5BullishPattern: m5Conviction.bullishPattern,
    m5BearishPattern: m5Conviction.bearishPattern,
    m5Trend,
    m15Trend,
    m15Last,
    m15Prev,
    m15Close: m15LastClose,
    m15Ema9,
    prevM15Ema9,
    m15Ema20,
    prevM15Ema20,
    m15Ema50,
    m15Rsi14,
    m15Atr14,
    h1Trend: effectiveH1Trend,
    h1Close: h1LastClose,
    h1Ema20,
    h1Ema50,
    h1Ema200,
    h1Rsi14,
    h1Atr14,
    vwap: vwapContext.vwap,
    vwapBlocked: buyVwapEval.blockedByOpposingDayLevel,
    vwapReason: buyVwapEval.reason,
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
    recentH1Support: recentH1Extremes.support,
    recentH1Resistance: recentH1Extremes.resistance,
    recentH1BreakSupports: recentH1Levels.supports,
    recentH1BreakResistances: recentH1Levels.resistances,
    isAtSupport: sr.isAtSupport,
    isAtResistance: sr.isAtResistance,
    h4MajorWallPrice: h4OnlySr.nearestResistance,
    pdh: vwapContext.pdh,
    pdl: vwapContext.pdl,
    asianHigh: vwapContext.asianHigh,
    asianLow: vwapContext.asianLow,
    isAsianSession,
    isKillzoneSession,
    wibHour,
    sweepConfirmed: activeSweep.confirmed,
    sweepSide: activeSweep.side,
    sweepSweptLevel: activeSweep.sweptLevel,
    sweepDetail: activeSweep.detail,
    m5SweepConfirmed: m5Sweep.confirmed,
    m5SweepSide: m5Sweep.side,
    m5SweepSweptLevel: m5Sweep.sweptLevel,
    m1Info,
    m1Surge,
    currentFormingM1,
    tickMicro: tickMicrostructure,
    tickOpposed: buyMicroCheck.opposed,
    tickConfirmed: buyMicroCheck.confirmed,
    tickOpposedReason: buyMicroCheck.reason,
    overextension,
    fundamental,
    digits,
  });

  const sellEval = evaluateSideCandidate({
    side: 'SELL',
    entryPrice: roundPrice(input.tick.bid, digits),
    bidPrice: roundPrice(input.tick.bid, digits),
    tpUsd,
    slUsd,
    spreadUsd,
    closedM5,
    m5Last,
    m5Prev,
    m5Ema9,
    m5Ema21,
    m5Ema50,
    m5Swings,
    m5Rsi14,
    prevM5Rsi,
    m5Atr14,
    m5BosDirection: m5Bos.direction,
    m5BosBrokenLevel: m5Bos.brokenLevel,
    m5BosDetail: m5Bos.detail,
    m5BullishPattern: m5Conviction.bullishPattern,
    m5BearishPattern: m5Conviction.bearishPattern,
    m5Trend,
    m15Trend,
    m15Last,
    m15Prev,
    m15Close: m15LastClose,
    m15Ema9,
    prevM15Ema9,
    m15Ema20,
    prevM15Ema20,
    m15Ema50,
    m15Rsi14,
    m15Atr14,
    h1Trend: effectiveH1Trend,
    h1Close: h1LastClose,
    h1Ema20,
    h1Ema50,
    h1Ema200,
    h1Rsi14,
    h1Atr14,
    vwap: vwapContext.vwap,
    vwapBlocked: sellVwapEval.blockedByOpposingDayLevel,
    vwapReason: sellVwapEval.reason,
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
    recentH1Support: recentH1Extremes.support,
    recentH1Resistance: recentH1Extremes.resistance,
    recentH1BreakSupports: recentH1Levels.supports,
    recentH1BreakResistances: recentH1Levels.resistances,
    isAtSupport: sr.isAtSupport,
    isAtResistance: sr.isAtResistance,
    h4MajorWallPrice: h4OnlySr.nearestSupport,
    pdh: vwapContext.pdh,
    pdl: vwapContext.pdl,
    asianHigh: vwapContext.asianHigh,
    asianLow: vwapContext.asianLow,
    isAsianSession,
    isKillzoneSession,
    wibHour,
    sweepConfirmed: activeSweep.confirmed,
    sweepSide: activeSweep.side,
    sweepSweptLevel: activeSweep.sweptLevel,
    sweepDetail: activeSweep.detail,
    m5SweepConfirmed: m5Sweep.confirmed,
    m5SweepSide: m5Sweep.side,
    m5SweepSweptLevel: m5Sweep.sweptLevel,
    m1Info,
    m1Surge,
    currentFormingM1,
    tickMicro: tickMicrostructure,
    tickOpposed: sellMicroCheck.opposed,
    tickConfirmed: sellMicroCheck.confirmed,
    tickOpposedReason: sellMicroCheck.reason,
    overextension,
    fundamental,
    digits,
  });

  const leadOverOpposing = Math.abs(buyEval.totalScore - sellEval.totalScore);
  const chosen = buyEval.totalScore >= sellEval.totalScore ? buyEval : sellEval;
  const hasClearLead = leadOverOpposing >= cfg.minScoreLeadOverOpposing;

  const sideBlockers = [...chosen.blockers];
  if (!hasClearLead) {
    sideBlockers.push(
      `Arah chart masih imbang (Skor BUY ${buyEval.totalScore} vs SELL ${sellEval.totalScore}) — tunggu arah dominan`
    );
  }
  if (chosen.totalScore < minRequiredScore) {
    sideBlockers.push(
      `Skor Scalping ${chosen.side} ${chosen.totalScore}/100 belum mencapai ambang minimal ${minRequiredScore}/100`
    );
  }

  const allBlockers = [...globalBlockers, ...sideBlockers];
  const passed =
    globalBlockers.length === 0 &&
    chosen.blockers.length === 0 &&
    hasClearLead &&
    chosen.totalScore >= minRequiredScore;

  const metrics: ScalpingMetricsSnapshot = {
    ...baseMetrics,
    headroomUsd: chosen.headroomUsd,
  };

  const protections: ScalpingProtectionSummary = {
    marketOpenOk,
    spreadOk,
    newsOk,
    sessionOk,
    volatilityOk: volatilityOk && chosen.slVolatilityOk,
    overextensionOk: chosen.overextensionOk,
    rsiOk: chosen.rsiOk,
    headroomOk: chosen.headroomOk,
    tickFlowOk: chosen.tickFlowOk,
    blockers: allBlockers,
  };

  const confidenceScore: ScalpingScoreBreakdown = {
    total: chosen.totalScore,
    trendScore: chosen.trendScore,
    triggerScore: chosen.triggerScore,
    momentumScore: chosen.momentumScore,
    structureAndFlowScore: chosen.structureAndFlowScore,
    minRequiredScore,
  };

  const zones = computeScalpingZones({
    referencePrice: input.tick.bid,
    digits,
    m5Atr14,
    m15Atr14,
    h1Trend: effectiveH1Trend,
    closedM5,
    m5Swings,
    m5Ema9,
    m5Ema21,
    m5Ema50,
    m15Ema20,
    m15Ema50,
    h1Ema200,
    vwap: vwapContext.vwap,
    pdh: vwapContext.pdh,
    pdl: vwapContext.pdl,
    asianHigh: vwapContext.asianHigh,
    asianLow: vwapContext.asianLow,
    activeSupports: sr.supports,
    activeResistances: sr.resistances,
    allSupports: srAll.supports,
    allResistances: srAll.resistances,
    nowMs,
  });

  if (!passed) {
    return {
      decision: 'WAIT',
      decisionLabel: 'WAIT & SEE',
      potentialDirection: 'NEUTRAL',
      confidenceScore,
      tpUsd,
      slUsd,
      rrr,
      entry: null,
      takeProfit: null,
      stopLoss: null,
      tpPoints,
      slPoints,
      recommendedLot: lotCalc.recommendedLot,
      projectedProfitUsd,
      projectedLossUsd,
      minLotClamped: Boolean(lotCalc.minLotClamped),
      actualRiskPercent: lotCalc.actualRiskPercent ?? input.riskPercent,
      effectiveRiskPercent: input.riskPercent,
      contractSize,
      digits,
      spreadPoints: standardSpreadPoints,
      maxSpreadPoints: input.maxSpreadPoints,
      tick: input.tick,
      session,
      calendar,
      fundamental,
      tickMicrostructure,
      overextension,
      metrics,
      protections,
      zones,
      reasons: allBlockers.length > 0 ? allBlockers : ['Belum ada peluang scalping dengan probabilitas tinggi'],
      signal: null,
      candleTimeMs: m5Last.timeMs,
      timestampWib,
    };
  }

  const side = chosen.side;
  const entry = roundPrice(side === 'BUY' ? input.tick.ask : input.tick.bid, digits);
  const takeProfit = roundPrice(side === 'BUY' ? entry + tpUsd : entry - tpUsd, digits);
  const stopLoss = roundPrice(side === 'BUY' ? entry - slUsd : entry + slUsd, digits);

  const signalReasons = [
    `⚡ SCALPING ${side}: Potensi ${side === 'BUY' ? 'NAIK' : 'TURUN'} menuju ${takeProfit.toFixed(digits)} (${side === 'BUY' ? '+' : '-'}$${tpUsd.toFixed(2)}) | SL ${stopLoss.toFixed(digits)} ($${slUsd.toFixed(2)})`,
    ...chosen.reasons,
    `Skor Scalping: ${chosen.totalScore}/100 (Min ${minRequiredScore})`,
  ];

  const signal: TradeSignal = {
    symbol: input.symbol,
    timeframe: 'M5',
    side,
    entry,
    stopLoss,
    takeProfit1: takeProfit,
    takeProfit2: takeProfit,
    rrr,
    recommendedLot: lotCalc.recommendedLot,
    spread: standardSpreadPoints,
    reasons: signalReasons,
    timestampWib,
    candleTimeMs: m5Last.timeMs,
  };

  return {
    decision: side,
    decisionLabel: side === 'BUY' ? 'SCALPING BUY' : 'SCALPING SELL',
    potentialDirection: side === 'BUY' ? 'UP' : 'DOWN',
    confidenceScore,
    tpUsd,
    slUsd,
    rrr,
    entry,
    takeProfit,
    stopLoss,
    tpPoints,
    slPoints,
    recommendedLot: lotCalc.recommendedLot,
    projectedProfitUsd,
    projectedLossUsd,
    minLotClamped: Boolean(lotCalc.minLotClamped),
    actualRiskPercent: lotCalc.actualRiskPercent ?? input.riskPercent,
    effectiveRiskPercent: input.riskPercent,
    contractSize,
    digits,
    spreadPoints: standardSpreadPoints,
    maxSpreadPoints: input.maxSpreadPoints,
    tick: input.tick,
    session,
    calendar,
    fundamental,
    tickMicrostructure,
    overextension,
    metrics,
    protections,
    zones,
    reasons: chosen.reasons,
    signal,
    candleTimeMs: m5Last.timeMs,
    timestampWib,
  };
}

/**
 * Stateful scalping validator with closed-M5-candle deduplication and cooldown persistence.
 */
export class ScalpingValidator {
  private readonly dxyProvider: DxyProvider;
  private readonly macroStore: MacroContextStore;
  private readonly calendarService: EconomicCalendarService;
  private readonly scalpingConfigStore?: ScalpingConfigStore;
  private readonly stateStore?: SqliteStateStore;
  private readonly tickAnalyzer: TickMicrostructureAnalyzer;
  private readonly cooldownMs: number;
  private lastEvaluatedCandleTimeMs: number | null = null;
  private lastSignalSide: SignalSide | null = null;
  private lastSignalEmittedAtMs: number | null = null;

  constructor(params: {
    dxyProvider: DxyProvider;
    macroStore: MacroContextStore;
    calendarService: EconomicCalendarService;
    scalpingConfigStore?: ScalpingConfigStore;
    stateStore?: SqliteStateStore;
    tickAnalyzer?: TickMicrostructureAnalyzer;
    cooldownMinutes?: number;
  }) {
    this.dxyProvider = params.dxyProvider;
    this.macroStore = params.macroStore;
    this.calendarService = params.calendarService;
    this.scalpingConfigStore = params.scalpingConfigStore;
    this.stateStore = params.stateStore;
    this.tickAnalyzer = params.tickAnalyzer ?? new TickMicrostructureAnalyzer();
    this.cooldownMs =
      (params.cooldownMinutes ?? STRATEGY_CONFIG.scalping.defaultCooldownMinutes) * 60 * 1000;

    const saved = this.stateStore?.getJson<Partial<PersistedScalpGuardState>>(SCALP_GUARD_KEY);
    if (saved) {
      this.lastEvaluatedCandleTimeMs =
        typeof saved.lastEvaluatedCandleTimeMs === 'number'
          ? saved.lastEvaluatedCandleTimeMs
          : null;
      this.lastSignalSide =
        saved.lastSignalSide === 'BUY' || saved.lastSignalSide === 'SELL'
          ? saved.lastSignalSide
          : null;
      this.lastSignalEmittedAtMs =
        typeof saved.lastSignalEmittedAtMs === 'number' ? saved.lastSignalEmittedAtMs : null;
    }
  }

  private persistGuardState(): void {
    this.stateStore?.setJson<PersistedScalpGuardState>(SCALP_GUARD_KEY, {
      lastEvaluatedCandleTimeMs: this.lastEvaluatedCandleTimeMs,
      lastSignalSide: this.lastSignalSide,
      lastSignalEmittedAtMs: this.lastSignalEmittedAtMs,
    });
  }

  public getConfiguredTargets(): { tpUsd: number; slUsd: number } {
    if (this.scalpingConfigStore) {
      const cfg = this.scalpingConfigStore.getConfig();
      return { tpUsd: cfg.tpUsd, slUsd: cfg.slUsd };
    }
    return {
      tpUsd: STRATEGY_CONFIG.scalping.defaultTpUsd,
      slUsd: STRATEGY_CONFIG.scalping.defaultSlUsd,
    };
  }

  private checkPositionGuard(
    side: SignalSide,
    nowMs: number
  ): string | null {
    if (!this.stateStore) {
      return null;
    }
    const cfg = STRATEGY_CONFIG.scalping;
    const maxOpen = cfg.antiStackingMaxOpenPerSide;
    const maxAgeMs = cfg.antiStackingMaxAgeHours * 60 * 60_000;
    const slCooldownMs = cfg.slCooldownMinutes * 60_000;

    const allScalp = this.stateStore
      .listAllSignalHistory()
      .filter((rec) => rec.source === 'SCALPING' && rec.side === side);

    const openSameSide = allScalp.filter(
      (rec) =>
        rec.status === 'OPEN' &&
        nowMs >= rec.emittedAtMs &&
        nowMs - rec.emittedAtMs <= maxAgeMs
    );
    if (openSameSide.length >= maxOpen) {
      const latestOpen = openSameSide[openSameSide.length - 1];
      return `Anti-Stacking aktif: masih ada sinyal SCALPING ${side} OPEN @ ${latestOpen.entryPrice.toFixed(2)} (hindari tumpuk posisi searah)`;
    }

    const recentSl = [...allScalp]
      .filter(
        (rec) =>
          rec.status === 'SL_HIT' &&
          rec.hitAtMs !== null &&
          nowMs >= rec.hitAtMs &&
          nowMs - rec.hitAtMs < slCooldownMs
      )
      .sort((a, b) => (b.hitAtMs ?? 0) - (a.hitAtMs ?? 0))[0];
    if (recentSl && recentSl.hitAtMs !== null) {
      const remainMin = Math.max(
        1,
        Math.ceil((slCooldownMs - (nowMs - recentSl.hitAtMs)) / 60_000)
      );
      const slPrice = (recentSl.hitPrice ?? recentSl.stopLoss).toFixed(2);
      return `Cooldown pasca-SL aktif (${remainMin} menit tersisa setelah SL SCALPING ${side} @ ${slPrice})`;
    }

    return null;
  }

  public async validate(input: ScalpingInput): Promise<ScalpingValidationResult> {
    const nowMs = input.nowMs ?? input.tick.timestampMs;
    const targets = this.getConfiguredTargets();
    const tpUsd = input.tpUsd ?? targets.tpUsd;
    const slUsd = input.slUsd ?? targets.slUsd;

    const calendar = input.calendar ?? (await this.calendarService.checkCalendar(nowMs));
    let fundamental = input.fundamental;
    if (!fundamental) {
      const dxy = await this.dxyProvider.getDxySnapshot();
      fundamental = evaluateFundamental(dxy, this.macroStore.getState());
    }

    const session = evaluateTradingSession(nowMs);
    const tickMicrostructure =
      input.tickMicrostructure ??
      this.tickAnalyzer.analyze({
        maxSpreadPoints: input.maxSpreadPoints,
        fallbackSpreadPoints: input.tick.spreadPoints,
        pointSize: input.pointSize,
        nowMs,
      });

    const result = analyzeScalpingSetup({
      input: { ...input, tpUsd, slUsd, nowMs },
      calendar,
      fundamental,
      tickMicrostructure,
      session,
      tickAnalyzer: this.tickAnalyzer,
    });

    if (result.decision === 'BUY' || result.decision === 'SELL') {
      const guardReason = this.checkPositionGuard(result.decision, nowMs);
      if (guardReason) {
        return {
          ...result,
          decision: 'WAIT',
          decisionLabel: 'WAIT & SEE',
          potentialDirection: 'NEUTRAL',
          entry: null,
          takeProfit: null,
          stopLoss: null,
          signal: null,
          protections: {
            ...result.protections,
            blockers: [guardReason, ...result.protections.blockers],
          },
          reasons: [guardReason, ...result.reasons],
        };
      }
    }

    return result;
  }

  public async evaluateForAutoSignal(
    input: ScalpingInput,
    options?: { commitOnMatch?: boolean }
  ): Promise<AutoScalpingCheckResult> {
    const nowMs = input.nowMs ?? input.tick.timestampMs;
    const validation = await this.validate(input);

    if (!validation.signal || validation.candleTimeMs === null) {
      return {
        validation,
        emittedSignal: null,
        suppressedReason:
          validation.protections.blockers[0] ?? 'Belum ada sinyal scalping valid',
      };
    }

    if (
      this.lastEvaluatedCandleTimeMs === validation.candleTimeMs &&
      this.lastSignalSide === validation.signal.side
    ) {
      return {
        validation,
        emittedSignal: null,
        suppressedReason: `Candle M5 sudah memicu SCALPING ${validation.signal.side} (dedup)`,
      };
    }

    if (
      this.lastSignalEmittedAtMs !== null &&
      nowMs - this.lastSignalEmittedAtMs < this.cooldownMs
    ) {
      return {
        validation,
        emittedSignal: null,
        suppressedReason: 'Masih dalam cooldown window scalping',
      };
    }

    if (options?.commitOnMatch !== false) {
      this.commitEmittedSignal(validation, nowMs);
    }

    return {
      validation,
      emittedSignal: validation.signal,
    };
  }

  public commitEmittedSignal(
    validation: Pick<ScalpingValidationResult, 'candleTimeMs' | 'signal'>,
    emittedAtMs: number
  ): void {
    if (!validation.signal || validation.candleTimeMs === null) {
      return;
    }
    this.lastEvaluatedCandleTimeMs = validation.candleTimeMs;
    this.lastSignalSide = validation.signal.side;
    this.lastSignalEmittedAtMs = emittedAtMs;
    this.persistGuardState();
  }

  public resetState(): void {
    this.lastEvaluatedCandleTimeMs = null;
    this.lastSignalSide = null;
    this.lastSignalEmittedAtMs = null;
    this.persistGuardState();
  }
}

/**
 * Generates a realistic simulated Scalping BUY or SELL decision for `/scalp test`.
 */
export async function createSimulatedScalpDecision(params: {
  symbol: string;
  side?: SignalSide;
  tick: MarketTick;
  m5Atr14: number;
  m15Atr14: number;
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  digits?: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  tpUsd?: number;
  slUsd?: number;
  dxyProvider: DxyProvider;
  macroStore: MacroContextStore;
}): Promise<ScalpingValidationResult> {
  const nowMs = params.tick.timestampMs || Date.now();
  const side: SignalSide = params.side ?? 'BUY';
  const digits = params.digits ?? deriveDigitsFromPoint(params.pointSize);
  const tpUsd = roundPrice(params.tpUsd ?? STRATEGY_CONFIG.scalping.defaultTpUsd, 2);
  const slUsd = roundPrice(params.slUsd ?? STRATEGY_CONFIG.scalping.defaultSlUsd, 2);
  const contractSize = params.contractSize ?? XAUUSD_CONTRACT_SIZE_OZ;
  const entry = roundPrice(side === 'BUY' ? params.tick.ask : params.tick.bid, digits);
  const takeProfit = roundPrice(side === 'BUY' ? entry + tpUsd : entry - tpUsd, digits);
  const stopLoss = roundPrice(side === 'BUY' ? entry - slUsd : entry + slUsd, digits);
  const rrr = slUsd > 0 ? roundPrice(tpUsd / slUsd, 2) : 1;
  const tpPoints = params.pointSize > 0 ? Math.round(tpUsd / params.pointSize) : 0;
  const slPoints = params.pointSize > 0 ? Math.round(slUsd / params.pointSize) : 0;
  const spreadPoints = normalizeSpreadToStandardPoints(
    params.tick.spreadPoints,
    params.pointSize
  );
  const timestampWib = formatDualWibMt5Timestamp(nowMs);

  const lotCalc = calculateLotSize({
    equityUsd: params.equityUsd,
    riskPercent: params.riskPercent,
    slDistancePrice: slUsd,
    contractSize,
    minLot: params.minLot,
    maxLot: params.maxLot,
    lotStep: params.lotStep,
  });

  const dxy = await params.dxyProvider.getDxySnapshot();
  const fundamental = evaluateFundamental(dxy, params.macroStore.getState());
  const calendar = await new EconomicCalendarService({ injectedEvents: [] }).checkCalendar(nowMs);
  const session = evaluateTradingSession(nowMs);
  const tickAnalyzer = new TickMicrostructureAnalyzer();
  const tickMicrostructure = tickAnalyzer.analyze({
    maxSpreadPoints: 45,
    fallbackSpreadPoints: params.tick.spreadPoints,
    pointSize: params.pointSize,
    nowMs,
  });

  const reasons = [
    `[SIMULASI TEST SCALPING] Analisa chart mengindikasikan potensi ${side === 'BUY' ? 'NAIK' : 'TURUN'} menuju ${takeProfit.toFixed(digits)}`,
    `Ribbon EMA M5 (9/21/50) & M15 (20/50) selaras ${side === 'BUY' ? 'BULLISH' : 'BEARISH'}`,
    `Breakout struktur M5 + konfirmasi candle M1 dengan RSI(14) M5 sehat (${side === 'BUY' ? '56.0' : '44.0'})`,
    `Ruang gerak bebas >= $${tpUsd.toFixed(2)} menuju Take Profit`,
  ];

  const signal: TradeSignal = {
    symbol: params.symbol,
    timeframe: 'M5',
    side,
    entry,
    stopLoss,
    takeProfit1: takeProfit,
    takeProfit2: takeProfit,
    rrr,
    recommendedLot: lotCalc.recommendedLot,
    spread: spreadPoints,
    reasons,
    timestampWib,
    candleTimeMs: nowMs,
  };

  return {
    decision: side,
    decisionLabel: side === 'BUY' ? 'SCALPING BUY' : 'SCALPING SELL',
    potentialDirection: side === 'BUY' ? 'UP' : 'DOWN',
    confidenceScore: {
      total: 84,
      trendScore: 26,
      triggerScore: 25,
      momentumScore: 15,
      structureAndFlowScore: 18,
      minRequiredScore: STRATEGY_CONFIG.scalping.minConfidenceScore,
    },
    tpUsd,
    slUsd,
    rrr,
    entry,
    takeProfit,
    stopLoss,
    tpPoints,
    slPoints,
    recommendedLot: lotCalc.recommendedLot,
    projectedProfitUsd: roundPrice(lotCalc.recommendedLot * tpUsd * contractSize, 2),
    projectedLossUsd: roundPrice(lotCalc.recommendedLot * slUsd * contractSize, 2),
    minLotClamped: Boolean(lotCalc.minLotClamped),
    actualRiskPercent: lotCalc.actualRiskPercent ?? params.riskPercent,
    effectiveRiskPercent: params.riskPercent,
    contractSize,
    digits,
    spreadPoints,
    maxSpreadPoints: 45,
    tick: params.tick,
    session,
    calendar,
    fundamental,
    tickMicrostructure,
    overextension: {
      isOverextended: false,
      blockedSide: null,
      h1Atr14: roundPrice(params.m15Atr14 * 2, 2),
      vwapAtrDistance: side === 'BUY' ? 0.5 : -0.5,
      sessionOpenPrice: entry,
      sessionOpenAtrDistance: 0.3,
      maxDirectionalAtr: 0.5,
      banner: null,
    },
    metrics: {
      m5Ema9: roundPrice(side === 'BUY' ? entry - 1.2 : entry + 1.2, digits),
      m5Ema21: roundPrice(side === 'BUY' ? entry - 2.4 : entry + 2.4, digits),
      m5Ema50: roundPrice(side === 'BUY' ? entry - 4.0 : entry + 4.0, digits),
      m5Rsi14: side === 'BUY' ? 56.0 : 44.0,
      m5Atr14: roundPrice(params.m5Atr14, 2),
      m15Rsi14: side === 'BUY' ? 58.0 : 42.0,
      m15Atr14: roundPrice(params.m15Atr14, 2),
      h1Atr14: roundPrice(params.m15Atr14 * 2, 2),
      m1Trend: side === 'BUY' ? 'UPTREND' : 'DOWNTREND',
      m5Trend: side === 'BUY' ? 'UPTREND' : 'DOWNTREND',
      m15Trend: side === 'BUY' ? 'UPTREND' : 'DOWNTREND',
      h1Trend: side === 'BUY' ? 'UPTREND' : 'DOWNTREND',
      vwap: roundPrice(side === 'BUY' ? entry - 1.8 : entry + 1.8, digits),
      nearestSupport: roundPrice(entry - 12, digits),
      nearestResistance: roundPrice(entry + 14, digits),
      headroomUsd: 14,
      m5Pattern: side === 'BUY' ? 'Bullish Engulfing' : 'Bearish Engulfing',
      m5Bos: `Simulasi BoS ${side === 'BUY' ? 'Bullish' : 'Bearish'} M5`,
    },
    protections: {
      marketOpenOk: true,
      spreadOk: true,
      newsOk: true,
      sessionOk: true,
      volatilityOk: true,
      overextensionOk: true,
      rsiOk: true,
      headroomOk: true,
      tickFlowOk: true,
      blockers: [],
    },
    reasons,
    signal,
    candleTimeMs: nowMs,
    timestampWib,
    isSimulation: true,
  };
}
