import {
  formatAutoModeTransitionMessage,
  formatNewsBlackoutAlertMessage,
  formatOverextendedAlertMessage,
  formatWaitRetestAlertMessage,
} from '../bot/formatters.js';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { calculateEMA, getLatestDefined } from '../indicators/technical.js';
import {
  evaluateVwapLocation,
  VwapLocationEvaluation,
} from '../indicators/vwapCalculator.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  MarketTick,
  normalizeSpreadToStandardPoints,
  roundPrice,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { deriveDigitsFromPoint } from '../providers/symbolResolver.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';
import {
  CalendarCheckResult,
  EconomicCalendarService,
  resolveEventTier,
} from './economicCalendar.js';
import { evaluateFundamental, FundamentalAnalysisResult } from './fundamentalAnalyzer.js';
import {
  EarlyImpulseEvaluation,
  evaluateEarlyImpulseBreakout,
  evaluateOverextensionGuard,
  evaluatePostNewsContinuation,
  OverextensionGuardResult,
  PostNewsContinuationResult,
} from './impulseBreakout.js';
import { MacroContextStore } from './macroContextStore.js';
import {
  evaluatePreNewsPositioning,
  PreNewsPositioningEvaluation,
} from './preNewsPositioning.js';
import { calculateLotSize } from './RiskCalculator.js';
import { RiskValidationResult, validateTradeRisk } from './riskEngine.js';
import {
  evaluateTradingSession,
  getRequiredScoreForSession,
  SessionEvaluation,
} from './sessionFilter.js';
import { EffectiveStrategyMode, StrategyMode, StrategyModeStore } from './strategyModeStore.js';
import { analyzeTechnicalStage, TechnicalAnalysisResult } from './technicalAnalyzer.js';
import {
  TickDirectionCheck,
  TickMicrostructureAnalyzer,
  TickMicrostructureSnapshot,
} from './tickMicrostructureAnalyzer.js';
import { SignalSide, TradeSignal } from './TradeSignal.js';

export type DecisionVerdict = 'BUY' | 'SELL' | 'WAIT_RETEST' | 'WAIT_AND_SEE';

export type DecisionLabel =
  | 'STRONG BUY'
  | 'MODERATE BUY'
  | 'EARLY IMPULSE BUY'
  | 'PRE-NEWS POSITIONING BUY'
  | 'POST-NEWS MOMENTUM BUY'
  | 'STRONG SELL'
  | 'MODERATE SELL'
  | 'EARLY IMPULSE SELL'
  | 'PRE-NEWS POSITIONING SELL'
  | 'POST-NEWS MOMENTUM SELL'
  | 'WAIT RETEST'
  | 'WAIT & SEE';

export type SetupTier =
  | 'TIER_1_SWING'
  | 'TIER_2_INTRADAY'
  | 'TIER_2B_EARLY_IMPULSE'
  | 'TIER_2C_POST_NEWS'
  | 'PRE_NEWS_POSITIONING'
  | null;

export interface GateStatus {
  passed: boolean;
  title: string;
  detail: string;
}

export interface ConfluenceBreakdown {
  total: number;
  trendAndMacroScore: number; // max 35
  locationAndBosScore: number; // max 35
  triggerAndRsiScore: number; // max 30
}

export interface RetestPlan {
  side: SignalSide;
  zoneLow: number;
  zoneHigh: number;
  idealEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  projectedRrr: number;
  recommendedLot: number;
  riskPercent: number;
  reason: string;
}

export interface DecisionValidationResult {
  decision: DecisionVerdict;
  decisionLabel: DecisionLabel;
  strategyMode: StrategyMode;
  effectiveStrategyMode?: EffectiveStrategyMode;
  autoModeReason?: string | null;
  tier: SetupTier;
  isCounterTrendD1: boolean;
  effectiveRiskPercent: number;
  confluenceScore: ConfluenceBreakdown;
  retestPlan: RetestPlan | null;
  tick: MarketTick;
  gate1Calendar: GateStatus;
  gate2TrendAndMacro: GateStatus;
  gate3EntryPoint: GateStatus;
  gate4Risk: GateStatus;
  technical: TechnicalAnalysisResult;
  fundamental: FundamentalAnalysisResult;
  calendar: CalendarCheckResult;
  session: SessionEvaluation;
  tickMicrostructure: TickMicrostructureSnapshot;
  vwapEvaluation: VwapLocationEvaluation | null;
  overextension: OverextensionGuardResult;
  earlyImpulse: EarlyImpulseEvaluation;
  preNews: PreNewsPositioningEvaluation;
  postNews: PostNewsContinuationResult;
  risk: RiskValidationResult | null;
  signal: TradeSignal | null;
  isNewsBlackout: boolean;
  timestampWib: string;
}

export interface DecisionInput {
  symbol: string;
  tick: MarketTick;
  d1Candles: Candle[];
  h4Candles: Candle[];
  h1Candles: Candle[];
  m15Candles: Candle[];
  m5Candles?: Candle[];
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  digits?: number;
  maxSpreadPoints: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  strategyMode?: StrategyMode;
  tickMicrostructure?: TickMicrostructureSnapshot;
  nowMs?: number;
}

export interface AutoSignalCheckResult {
  validation: DecisionValidationResult;
  emittedSignal: TradeSignal | null;
  blackoutAlertMessage: string | null;
  retestAlertMessage: string | null;
  overextendedAlertMessage: string | null;
  modeTransitionMessage?: string | null;
  suppressedReason?: string;
}

export interface AutoModeStatus {
  configuredMode: StrategyMode;
  effectiveMode: EffectiveStrategyMode;
  pendingCandidateMode: EffectiveStrategyMode | null;
  pendingCandidateCount: number;
  requiredConfirmBars: number;
  lastReason: string | null;
}

const AUTO_MODE_CONFIRM_BARS = 2;

function computeConfluenceScore(params: {
  evaluatedSide: SignalSide | null;
  technical: TechnicalAnalysisResult;
  fundamental: FundamentalAnalysisResult;
  isOverextended: boolean;
  vwapEval: VwapLocationEvaluation | null;
  microCheck: TickDirectionCheck | null;
}): ConfluenceBreakdown {
  const { evaluatedSide, technical, fundamental, isOverextended, vwapEval, microCheck } = params;

  if (!evaluatedSide) {
    // Neutral / unclear baseline score for diagnostic visibility
    const neutralFundamental = Math.min(10, Math.abs(fundamental.score) * 2 + 4);
    const partialLocation = technical.sr.isAtSupport || technical.sr.isAtResistance ? 20 : 8;
    const partialTrigger = technical.bullishPattern || technical.bearishPattern ? 12 : 6;
    const total = Math.min(59, neutralFundamental + partialLocation + partialTrigger);
    return {
      total,
      trendAndMacroScore: neutralFundamental,
      locationAndBosScore: partialLocation,
      triggerAndRsiScore: partialTrigger,
    };
  }

  // 1. Trend Structure & Fundamental (max 35)
  let structurePts = 0;
  if (
    (evaluatedSide === 'BUY' && technical.overallStructure === 'UPTREND') ||
    (evaluatedSide === 'SELL' && technical.overallStructure === 'DOWNTREND')
  ) {
    structurePts = 25;
  } else if (
    (evaluatedSide === 'BUY' &&
      technical.h4Structure.trend === 'UPTREND' &&
      technical.h1Structure.trend === 'UPTREND') ||
    (evaluatedSide === 'SELL' &&
      technical.h4Structure.trend === 'DOWNTREND' &&
      technical.h1Structure.trend === 'DOWNTREND')
  ) {
    structurePts = 18;
  } else if (
    (evaluatedSide === 'BUY' && technical.h4Structure.trend === 'UPTREND') ||
    (evaluatedSide === 'SELL' && technical.h4Structure.trend === 'DOWNTREND')
  ) {
    structurePts = 15;
  } else {
    structurePts = 13;
  }

  let fundPts = 6;
  const fScore = fundamental.score;
  if (evaluatedSide === 'BUY') {
    if (fScore >= 2) fundPts = 10;
    else if (fScore === 1) fundPts = 8;
    else if (fScore === 0) fundPts = 6;
    else if (fScore === -1) fundPts = 3;
    else fundPts = 0;
  } else {
    if (fScore <= -2) fundPts = 10;
    else if (fScore === -1) fundPts = 8;
    else if (fScore === 0) fundPts = 6;
    else if (fScore === 1) fundPts = 3;
    else fundPts = 0;
  }
  const trendAndMacroScore = Math.min(35, structurePts + fundPts);

  // 2. Price Location vs S/R or BoS (max 35)
  let locationAndBosScore = 5;
  const atKeySr =
    evaluatedSide === 'BUY' ? technical.sr.isAtSupport : technical.sr.isAtResistance;
  const bosAligned = technical.m15Bos.direction === evaluatedSide;
  const impulseAligned =
    technical.impulse.side === evaluatedSide && technical.impulse.isSharpRejection;

  if (atKeySr) {
    locationAndBosScore = 35;
  } else if (!isOverextended && (bosAligned || impulseAligned)) {
    locationAndBosScore = 30;
  } else if (!isOverextended) {
    locationAndBosScore = 25;
  } else if (bosAligned || impulseAligned) {
    locationAndBosScore = 16;
  }

  // 3. Candle Pattern, Impulse & RSI(14) (max 30)
  let patternPts = 0;
  if (evaluatedSide === 'BUY') {
    if (technical.bullishPattern) patternPts = 15;
    else if (impulseAligned || bosAligned) patternPts = 12;
  } else {
    if (technical.bearishPattern) patternPts = 15;
    else if (impulseAligned || bosAligned) patternPts = 12;
  }

  let rsiPts = 0;
  if (evaluatedSide === 'BUY') {
    if (technical.rsiBuyValid) rsiPts = 15;
    else if (technical.m15Rsi14 <= 70) rsiPts = 11;
  } else {
    if (technical.rsiSellValid) rsiPts = 15;
    else if (technical.m15Rsi14 >= 30) rsiPts = 11;
  }
  const triggerAndRsiScore = Math.min(30, patternPts + rsiPts);

  let adjustment = 0;
  if (technical.liquiditySweep.confirmed && technical.liquiditySweep.side === evaluatedSide) {
    adjustment += STRATEGY_CONFIG.liquiditySweep.sweepBonusPoints;
  }
  if (vwapEval) {
    adjustment += vwapEval.bonusPoints - vwapEval.penaltyPoints;
  }
  if (microCheck) {
    adjustment += microCheck.bonusPoints;
  }

  const total = Math.max(
    0,
    Math.min(100, trendAndMacroScore + locationAndBosScore + triggerAndRsiScore + adjustment)
  );

  return {
    total,
    trendAndMacroScore,
    locationAndBosScore,
    triggerAndRsiScore,
  };
}

function buildRetestPlan(params: {
  side: SignalSide;
  tick: MarketTick;
  technical: TechnicalAnalysisResult;
  anchorLevel: number;
  equityUsd: number;
  riskPercent: number;
  digits?: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}): RetestPlan {
  const digits = params.digits ?? 2;
  const atrBuffer = roundPrice(
    Math.max(
      STRATEGY_CONFIG.risk.slMinBufferUsd,
      params.technical.atr14 * STRATEGY_CONFIG.risk.slAtrBufferMultiplier
    ),
    digits
  );

  if (params.side === 'SELL') {
    const swingHigh = roundPrice(
      Math.max(params.anchorLevel, params.technical.impulse.swingHigh),
      digits
    );
    const swingLow = roundPrice(
      Math.min(params.tick.bid, params.technical.impulse.swingLow),
      digits
    );
    const range = Math.max(params.technical.atr14, swingHigh - swingLow);
    const zoneLow = roundPrice(swingLow + range * STRATEGY_CONFIG.retest.fibLow, digits);
    const zoneHigh = roundPrice(swingLow + range * STRATEGY_CONFIG.retest.fibHigh, digits);
    const idealEntry = roundPrice((zoneLow + zoneHigh) / 2, digits);
    const stopLoss = roundPrice(swingHigh + atrBuffer, digits);
    const slDist = roundPrice(Math.max(STRATEGY_CONFIG.risk.slMinBufferUsd, stopLoss - idealEntry), digits);
    const takeProfit1 = roundPrice(idealEntry - slDist * STRATEGY_CONFIG.risk.tier1MinRrr, digits);
    const takeProfit2 = roundPrice(idealEntry - slDist * STRATEGY_CONFIG.risk.tp2RrrMultiplier, digits);
    const lotCalc = calculateLotSize({
      equityUsd: params.equityUsd,
      riskPercent: params.riskPercent,
      slDistancePrice: slDist,
      contractSize: params.contractSize,
      minLot: params.minLot,
      maxLot: params.maxLot,
      lotStep: params.lotStep,
    });

    return {
      side: 'SELL',
      zoneLow,
      zoneHigh,
      idealEntry,
      stopLoss,
      takeProfit1,
      takeProfit2,
      projectedRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
      recommendedLot: lotCalc.recommendedLot,
      riskPercent: params.riskPercent,
      reason:
        'Harga sudah bergerak jauh dari Resistance, jangan kejar market—tunggu koreksi ke zona retest 38.2%–61.8%.',
    };
  }

  const swingLow = roundPrice(
    Math.min(params.anchorLevel, params.technical.impulse.swingLow),
    digits
  );
  const swingHigh = roundPrice(
    Math.max(params.tick.ask, params.technical.impulse.swingHigh),
    digits
  );
  const range = Math.max(params.technical.atr14, swingHigh - swingLow);
  const zoneHigh = roundPrice(swingHigh - range * STRATEGY_CONFIG.retest.fibLow, digits);
  const zoneLow = roundPrice(swingHigh - range * STRATEGY_CONFIG.retest.fibHigh, digits);
  const idealEntry = roundPrice((zoneLow + zoneHigh) / 2, digits);
  const stopLoss = roundPrice(swingLow - atrBuffer, digits);
  const slDist = roundPrice(Math.max(STRATEGY_CONFIG.risk.slMinBufferUsd, idealEntry - stopLoss), digits);
  const takeProfit1 = roundPrice(idealEntry + slDist * STRATEGY_CONFIG.risk.tier1MinRrr, digits);
  const takeProfit2 = roundPrice(idealEntry + slDist * STRATEGY_CONFIG.risk.tp2RrrMultiplier, digits);
  const lotCalc = calculateLotSize({
    equityUsd: params.equityUsd,
    riskPercent: params.riskPercent,
    slDistancePrice: slDist,
    contractSize: params.contractSize,
    minLot: params.minLot,
    maxLot: params.maxLot,
    lotStep: params.lotStep,
  });

  return {
    side: 'BUY',
    zoneLow,
    zoneHigh,
    idealEntry,
    stopLoss,
    takeProfit1,
    takeProfit2,
    projectedRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
    recommendedLot: lotCalc.recommendedLot,
    riskPercent: params.riskPercent,
    reason:
      'Harga sudah bergerak jauh dari Support, jangan kejar market—tunggu koreksi ke zona retest 38.2%–61.8%.',
  };
}

interface PersistedSignalGuardState {
  lastEvaluatedCandleTimeMs: number | null;
  lastSignalEmittedAtMs: number | null;
  lastNotifiedBlackoutId: string | null;
  lastNotifiedRetestCandleTimeMs: number | null;
  lastNotifiedRetestSide: SignalSide | null;
  lastNotifiedRetestAtMs: number | null;
  lastNotifiedOverextendedCandleTimeMs: number | null;
  lastNotifiedOverextendedSide: SignalSide | null;
  lastNotifiedOverextendedAtMs: number | null;
  autoEffectiveMode?: EffectiveStrategyMode;
  autoCandidateMode?: EffectiveStrategyMode | null;
  autoCandidateCandleTimeMs?: number | null;
  autoCandidateCount?: number;
  autoLastReason?: string | null;
}

const SIGNAL_GUARD_KEY = 'signal_guard';

export class DecisionValidator {
  private readonly dxyProvider: DxyProvider;
  private readonly macroStore: MacroContextStore;
  private readonly calendarService: EconomicCalendarService;
  private readonly strategyModeStore?: StrategyModeStore;
  private readonly stateStore?: SqliteStateStore;
  private readonly tickAnalyzer: TickMicrostructureAnalyzer;
  private readonly defaultMode: StrategyMode;
  private readonly cooldownMs: number;
  private readonly preNewsRiskPercent: number;
  private lastEvaluatedCandleTimeMs: number | null = null;
  private lastSignalEmittedAtMs: number | null = null;
  private lastNotifiedBlackoutId: string | null = null;
  private lastNotifiedRetestCandleTimeMs: number | null = null;
  private lastNotifiedRetestSide: SignalSide | null = null;
  private lastNotifiedRetestAtMs: number | null = null;
  private lastNotifiedOverextendedCandleTimeMs: number | null = null;
  private lastNotifiedOverextendedSide: SignalSide | null = null;
  private lastNotifiedOverextendedAtMs: number | null = null;
  private autoEffectiveMode: EffectiveStrategyMode = 'strict';
  private autoCandidateMode: EffectiveStrategyMode | null = null;
  private autoCandidateCandleTimeMs: number | null = null;
  private autoCandidateCount = 0;
  private autoLastReason: string | null = null;

  constructor(params: {
    dxyProvider: DxyProvider;
    macroStore: MacroContextStore;
    calendarService: EconomicCalendarService;
    strategyModeStore?: StrategyModeStore;
    stateStore?: SqliteStateStore;
    tickAnalyzer?: TickMicrostructureAnalyzer;
    defaultMode?: StrategyMode;
    cooldownMinutes: number;
    preNewsRiskPercent?: number;
  }) {
    this.dxyProvider = params.dxyProvider;
    this.macroStore = params.macroStore;
    this.calendarService = params.calendarService;
    this.strategyModeStore = params.strategyModeStore;
    this.stateStore = params.stateStore;
    this.tickAnalyzer = params.tickAnalyzer ?? new TickMicrostructureAnalyzer();
    this.defaultMode = params.defaultMode ?? 'balanced';
    this.cooldownMs = params.cooldownMinutes * 60 * 1000;
    this.preNewsRiskPercent =
      params.preNewsRiskPercent ?? STRATEGY_CONFIG.newsGuard.preNewsRiskPercent;

    const saved = this.stateStore?.getJson<Partial<PersistedSignalGuardState>>(SIGNAL_GUARD_KEY);
    if (saved) {
      this.lastEvaluatedCandleTimeMs =
        typeof saved.lastEvaluatedCandleTimeMs === 'number'
          ? saved.lastEvaluatedCandleTimeMs
          : null;
      this.lastSignalEmittedAtMs =
        typeof saved.lastSignalEmittedAtMs === 'number' ? saved.lastSignalEmittedAtMs : null;
      this.lastNotifiedBlackoutId =
        typeof saved.lastNotifiedBlackoutId === 'string' ? saved.lastNotifiedBlackoutId : null;
      this.lastNotifiedRetestCandleTimeMs =
        typeof saved.lastNotifiedRetestCandleTimeMs === 'number'
          ? saved.lastNotifiedRetestCandleTimeMs
          : null;
      this.lastNotifiedRetestSide =
        saved.lastNotifiedRetestSide === 'BUY' || saved.lastNotifiedRetestSide === 'SELL'
          ? saved.lastNotifiedRetestSide
          : null;
      this.lastNotifiedRetestAtMs =
        typeof saved.lastNotifiedRetestAtMs === 'number' ? saved.lastNotifiedRetestAtMs : null;
      this.lastNotifiedOverextendedCandleTimeMs =
        typeof saved.lastNotifiedOverextendedCandleTimeMs === 'number'
          ? saved.lastNotifiedOverextendedCandleTimeMs
          : null;
      this.lastNotifiedOverextendedSide =
        saved.lastNotifiedOverextendedSide === 'BUY' || saved.lastNotifiedOverextendedSide === 'SELL'
          ? saved.lastNotifiedOverextendedSide
          : null;
      this.lastNotifiedOverextendedAtMs =
        typeof saved.lastNotifiedOverextendedAtMs === 'number'
          ? saved.lastNotifiedOverextendedAtMs
          : null;
      this.autoEffectiveMode =
        saved.autoEffectiveMode === 'balanced' || saved.autoEffectiveMode === 'strict'
          ? saved.autoEffectiveMode
          : 'strict';
      this.autoCandidateMode =
        saved.autoCandidateMode === 'balanced' || saved.autoCandidateMode === 'strict'
          ? saved.autoCandidateMode
          : null;
      this.autoCandidateCandleTimeMs =
        typeof saved.autoCandidateCandleTimeMs === 'number'
          ? saved.autoCandidateCandleTimeMs
          : null;
      this.autoCandidateCount =
        typeof saved.autoCandidateCount === 'number' && saved.autoCandidateCount >= 0
          ? saved.autoCandidateCount
          : 0;
      this.autoLastReason = typeof saved.autoLastReason === 'string' ? saved.autoLastReason : null;
    }
  }

  private persistGuardState(): void {
    this.stateStore?.setJson<PersistedSignalGuardState>(SIGNAL_GUARD_KEY, {
      lastEvaluatedCandleTimeMs: this.lastEvaluatedCandleTimeMs,
      lastSignalEmittedAtMs: this.lastSignalEmittedAtMs,
      lastNotifiedBlackoutId: this.lastNotifiedBlackoutId,
      lastNotifiedRetestCandleTimeMs: this.lastNotifiedRetestCandleTimeMs,
      lastNotifiedRetestSide: this.lastNotifiedRetestSide,
      lastNotifiedRetestAtMs: this.lastNotifiedRetestAtMs,
      lastNotifiedOverextendedCandleTimeMs: this.lastNotifiedOverextendedCandleTimeMs,
      lastNotifiedOverextendedSide: this.lastNotifiedOverextendedSide,
      lastNotifiedOverextendedAtMs: this.lastNotifiedOverextendedAtMs,
      autoEffectiveMode: this.autoEffectiveMode,
      autoCandidateMode: this.autoCandidateMode,
      autoCandidateCandleTimeMs: this.autoCandidateCandleTimeMs,
      autoCandidateCount: this.autoCandidateCount,
      autoLastReason: this.autoLastReason,
    });
  }

  public getActiveStrategyMode(): StrategyMode {
    return this.strategyModeStore?.getMode() ?? this.defaultMode;
  }

  public getAutoModeStatus(): AutoModeStatus {
    const configuredMode = this.getActiveStrategyMode();
    return {
      configuredMode,
      effectiveMode: configuredMode === 'auto' ? this.autoEffectiveMode : configuredMode,
      pendingCandidateMode: configuredMode === 'auto' ? this.autoCandidateMode : null,
      pendingCandidateCount: configuredMode === 'auto' ? this.autoCandidateCount : 0,
      requiredConfirmBars: AUTO_MODE_CONFIRM_BARS,
      lastReason: configuredMode === 'auto' ? this.autoLastReason : null,
    };
  }

  private evaluateAutoRegime(params: {
    technical: TechnicalAnalysisResult;
    m15Candles: Candle[];
    bidPrice: number;
    session: SessionEvaluation;
    calendar: CalendarCheckResult;
    nowMs: number;
  }): { targetMode: EffectiveStrategyMode; reason: string } {
    const { technical, m15Candles, bidPrice, session, calendar, nowMs } = params;
    if (session.isBlackout) {
      return { targetMode: 'strict', reason: 'Sesi rollover blackout aktif' };
    }
    if (calendar.isBlackout) {
      return { targetMode: 'strict', reason: 'News blackout aktif' };
    }
    if (technical.volatilityRegime.isDeadMarket) {
      return { targetMode: 'strict', reason: 'Pasar terlalu sepi (dead market)' };
    }

    const h1Trend = technical.h1Structure.trend;
    const h1Dir: SignalSide | null =
      h1Trend === 'UPTREND' ? 'BUY' : h1Trend === 'DOWNTREND' ? 'SELL' : null;
    if (!h1Dir) {
      return { targetMode: 'strict', reason: 'H1 masih SIDEWAYS — tahan di STRICT' };
    }

    const h4AlignedWithH1 = technical.h4Structure.trend === h1Trend;
    const closedM15 = getClosedCandlesForTimeframe(m15Candles, TIMEFRAME_MS.M15, nowMs);
    const m15Closes = closedM15.map((c) => c.close);
    const m15Ema20 =
      m15Closes.length >= 20 ? getLatestDefined(calculateEMA(m15Closes, 20)) : null;
    const m15Ema50 =
      m15Closes.length >= 50 ? getLatestDefined(calculateEMA(m15Closes, 50)) : null;
    const m15LastClose = m15Closes.length > 0 ? m15Closes[m15Closes.length - 1] : null;
    const m15EmaAligned =
      m15LastClose !== null &&
      m15Ema20 !== null &&
      m15Ema50 !== null &&
      (h1Dir === 'BUY'
        ? m15LastClose > m15Ema20 && m15Ema20 >= m15Ema50
        : m15LastClose < m15Ema20 && m15Ema20 <= m15Ema50);
    const m15BosAligned = technical.m15Bos.direction === h1Dir;
    const m15Aligned = m15BosAligned || m15EmaAligned;

    const vwap = technical.vwapContext.vwap;
    const vwapAligned =
      vwap !== null && (h1Dir === 'BUY' ? bidPrice >= vwap : bidPrice <= vwap);

    if (!vwapAligned) {
      return {
        targetMode: 'strict',
        reason: `H1 ${h1Trend} tetapi harga belum searah Intraday VWAP`,
      };
    }

    if (!h4AlignedWithH1 && !m15Aligned) {
      return {
        targetMode: 'strict',
        reason: `H1 ${h1Trend} tetapi H4 & M15 belum mengonfirmasi`,
      };
    }

    const confirmations: string[] = [`H1 ${h1Trend}`];
    if (h4AlignedWithH1) confirmations.push(`H4 ${technical.h4Structure.trend}`);
    if (m15BosAligned) confirmations.push(`BoS M15 ${h1Dir}`);
    else if (m15EmaAligned) confirmations.push('EMA M15 selaras');
    confirmations.push(h1Dir === 'BUY' ? 'di atas VWAP' : 'di bawah VWAP');

    return {
      targetMode: 'balanced',
      reason: confirmations.join(' + '),
    };
  }

  /**
   * Evaluates Hybrid Guardrail + 2-Tier Weighted Confluence Engine on demand (/analisa) or auto-signal.
   */
  public async validate(input: DecisionInput): Promise<DecisionValidationResult> {
    const nowMs = input.nowMs ?? Date.now();
    const digits = input.digits ?? deriveDigitsFromPoint(input.pointSize);
    const standardSpreadPoints = normalizeSpreadToStandardPoints(
      input.tick.spreadPoints,
      input.pointSize
    );
    const timestampWib = formatDualWibMt5Timestamp(nowMs);
    const strategyMode: StrategyMode = input.strategyMode ?? this.getActiveStrategyMode();

    const [calendar, dxy] = await Promise.all([
      this.calendarService.checkCalendar(nowMs),
      this.dxyProvider.getDxySnapshot(),
    ]);

    const session = evaluateTradingSession(nowMs);
    const tickMicrostructure =
      input.tickMicrostructure ??
      this.tickAnalyzer.analyze({
        maxSpreadPoints: input.maxSpreadPoints,
        fallbackSpreadPoints: input.tick.spreadPoints,
        pointSize: input.pointSize,
        nowMs,
      });

    const macro = this.macroStore.getState();
    const fundamental = evaluateFundamental(dxy, macro);
    const technical = analyzeTechnicalStage({
      d1Candles: input.d1Candles,
      h4Candles: input.h4Candles,
      h1Candles: input.h1Candles,
      m15Candles: input.m15Candles,
      currentPrice: input.tick.bid,
      nowMs,
      digits,
    });

    const autoRegime =
      strategyMode === 'auto'
        ? this.evaluateAutoRegime({
            technical,
            m15Candles: input.m15Candles,
            bidPrice: input.tick.bid,
            session,
            calendar,
            nowMs,
          })
        : null;
    const effectiveStrategyMode: EffectiveStrategyMode =
      strategyMode === 'auto' ? this.autoEffectiveMode : strategyMode;
    const autoModeReason = autoRegime?.reason ?? null;
    const displayModeTag =
      strategyMode === 'auto'
        ? `AUTO→${effectiveStrategyMode.toUpperCase()}`
        : effectiveStrategyMode.toUpperCase();

    // Rule 2: Overextension Exhaustion Guard (H1 ATR distance from VWAP & active Session Open)
    const baseOverextension = evaluateOverextensionGuard({
      price: input.tick.bid,
      h1Candles: input.h1Candles,
      m15Candles: input.m15Candles,
      vwapContext: technical.vwapContext,
      session,
      nowMs,
    });

    // Phase 0 Pre-News Positioning (T-180m to T-45m)
    const preNewsH4H1Side: SignalSide | null =
      technical.h4Structure.trend === 'UPTREND' && technical.h1Structure.trend === 'UPTREND'
        ? 'BUY'
        : technical.h4Structure.trend === 'DOWNTREND' && technical.h1Structure.trend === 'DOWNTREND'
          ? 'SELL'
          : null;
    const preNewsVwapEval = preNewsH4H1Side
      ? evaluateVwapLocation({
          side: preNewsH4H1Side,
          price: preNewsH4H1Side === 'BUY' ? input.tick.ask : input.tick.bid,
          atr14: technical.atr14,
          context: technical.vwapContext,
        })
      : null;
    const preNewsMicroCheck = preNewsH4H1Side
      ? this.tickAnalyzer.evaluateDirection(preNewsH4H1Side, tickMicrostructure)
      : null;

    const preNews = evaluatePreNewsPositioning({
      activePreNewsEvents: calendar.isPreNewsPositioning
        ? calendar.activePreNewsPositioningEvents
        : [],
      tick: input.tick,
      technical,
      tickMicrostructure,
      overextension: baseOverextension,
      vwapEvaluation: preNewsVwapEval,
      microCheck: preNewsMicroCheck,
      maxSpreadPoints: input.maxSpreadPoints,
      pointSize: input.pointSize,
      digits,
      nowMs,
    });

    // Asymmetric News Guard Phase 2: Post-News Continuation (T+5m to T+30m)
    const postNews = evaluatePostNewsContinuation({
      activePostNewsEvents: calendar.isPostNewsWindow ? calendar.activePostNewsEvents : [],
      tick: input.tick,
      m5Candles: input.m5Candles,
      m15Candles: input.m15Candles,
      h1Candles: input.h1Candles,
      vwapContext: technical.vwapContext,
      tickMicrostructure,
      maxSpreadPoints: input.maxSpreadPoints,
      pointSize: input.pointSize,
      digits,
      nowMs,
    });

    const overextension: OverextensionGuardResult =
      !baseOverextension.isOverextended && postNews.isOverextended && postNews.overextendedBanner
        ? {
            ...baseOverextension,
            isOverextended: true,
            blockedSide: postNews.side,
            h1Atr14: postNews.h1Atr14 || baseOverextension.h1Atr14,
            maxDirectionalAtr: postNews.extensionAtr,
            banner: postNews.overextendedBanner,
          }
        : baseOverextension;

    // Compact News Guard (Tier-2 Moderate): post-release spread normalization check (T+5m..T+15m)
    const tier2SpreadIssue: string | null = (() => {
      if (
        !calendar.isTier2PostReleaseSpreadGuard ||
        calendar.activeTier2PostReleaseEvents.length === 0
      ) {
        return null;
      }
      const ev = calendar.activeTier2PostReleaseEvents[0];
      const dynamicLimit =
        tickMicrostructure.medianSpreadPoints > 0 && tickMicrostructure.sampleCount >= 3
          ? roundPrice(
              tickMicrostructure.medianSpreadPoints *
                STRATEGY_CONFIG.newsGuard.postNewsMaxMedianSpreadRatio,
              1
            )
          : input.maxSpreadPoints;
      if (standardSpreadPoints > input.maxSpreadPoints) {
        return `Spread pasca-rilis ${ev.title} masih lebar (${standardSpreadPoints} > ${input.maxSpreadPoints} pts)`;
      }
      if (
        tickMicrostructure.sampleCount >= 3 &&
        tickMicrostructure.medianSpreadPoints > 0 &&
        standardSpreadPoints > dynamicLimit
      ) {
        return `Spread pasca-rilis ${ev.title} ${standardSpreadPoints} pts > 1.5x median (${tickMicrostructure.medianSpreadPoints} pts)`;
      }
      if (tickMicrostructure.isSpreadAnomaly) {
        return tickMicrostructure.spreadAnomalyReason ?? `Spread anomaly pasca-rilis ${ev.title}`;
      }
      return null;
    })();

    // Hard Guardrail #1: Hybrid 4-Phase (Tier-1) & Compact Guard (Tier-2) + Rollover Blackout
    const onlyTier2Blackout =
      calendar.activeBlackoutEvents.length > 0 &&
      calendar.activeBlackoutEvents.every((e) => resolveEventTier(e) === 'TIER2_MODERATE');
    const blackoutWindowTag = onlyTier2Blackout ? 'Compact Guard T-10m s/d T+5m' : 'T-15m s/d T+5m';

    const gate1Calendar: GateStatus = calendar.isBlackout
      ? {
          passed: false,
          title: '1. Kalender & Sesi',
          detail: `NEWS_BLACKOUT: ${calendar.activeBlackoutEvents.map((e) => e.title).join(', ')} (${blackoutWindowTag})`,
        }
      : calendar.isPreNewsCutoff
        ? {
            passed: false,
            title: '1. Kalender & Sesi',
            detail: (() => {
              const ev = calendar.activePreNewsCutoffEvents[0];
              const minsLeft = ev ? Math.max(1, Math.round((ev.timeMs - nowMs) / 60_000)) : 0;
              return `PRE_NEWS_CUTOFF: Terlalu dekat dengan rilis ${ev?.title ?? 'USD News'} dalam ${minsLeft} menit`;
            })(),
          }
        : tier2SpreadIssue
          ? {
              passed: false,
              title: '1. Kalender & Sesi',
              detail: tier2SpreadIssue,
            }
          : session.isBlackout
            ? {
                passed: false,
                title: '1. Kalender & Sesi',
                detail: session.detail,
              }
            : calendar.isPostNewsWindow
              ? {
                  passed: postNews.triggered,
                  title: '1. Kalender & Sesi',
                  detail: postNews.triggered
                    ? `⚡ POST-NEWS MOMENTUM (${postNews.eventTitle ?? 'USD News'}): Spread aman & breakout M5 terkonfirmasi`
                    : `⚡ POST-NEWS MOMENTUM DITAHAN: ${postNews.rejectReason ?? 'Syarat keamanan pasca-berita belum terpenuhi'}`,
                }
              : calendar.isPreNewsPositioning
                ? {
                    passed: true,
                    title: '1. Kalender & Sesi',
                    detail: (() => {
                      const ev = calendar.activePreNewsPositioningEvents[0];
                      const minsLeft = ev
                        ? Math.max(1, Math.round((ev.timeMs - nowMs) / 60_000))
                        : 0;
                      return `${session.displayLabel} (${session.wibClock}) | PRE-NEWS POSITIONING (${ev?.title ?? 'USD News'} dalam ${minsLeft} menit)`;
                    })(),
                  }
                : {
                    passed: true,
                    title: '1. Kalender & Sesi',
                    detail: `${session.displayLabel} (${session.wibClock}) | News Normal (${calendar.todaysHighImpactUsdEvents.length} event USD hari ini)`,
                  };

    // Tier 1 Swing Eligibility Check (disabled during active Pre-News / Cutoff / Post-News / Tier-2 spread hold)
    const isStandardWindow =
      !calendar.isBlackout &&
      !calendar.isPreNewsCutoff &&
      !calendar.isPostNewsWindow &&
      !calendar.isPreNewsPositioning &&
      !tier2SpreadIssue;

    const tier1TrendValid =
      technical.overallStructure === 'UPTREND' || technical.overallStructure === 'DOWNTREND';
    const tier1FundOpposed =
      (technical.overallStructure === 'UPTREND' && fundamental.score <= -2) ||
      (technical.overallStructure === 'DOWNTREND' && fundamental.score >= 2);
    const tier1Direction: SignalSide | null =
      isStandardWindow && tier1TrendValid && !tier1FundOpposed ? technical.candidateSide : null;

    // Rule 1: Early Impulse Breakout Detector (TIER 2B — Momentum Expansion)
    const earlyImpulse = evaluateEarlyImpulseBreakout({
      tick: input.tick,
      m5Candles: input.m5Candles,
      m15Candles: input.m15Candles,
      h1Candles: input.h1Candles,
      vwapContext: technical.vwapContext,
      sr: technical.sr,
      liquiditySweep: technical.liquiditySweep,
      tickMicrostructure,
      fundamental,
      session,
      overextension,
      maxSpreadPoints: input.maxSpreadPoints,
      pointSize: input.pointSize,
      digits,
      nowMs,
    });

    let tier1Risk: RiskValidationResult | null = null;
    if (tier1Direction) {
      tier1Risk = validateTradeRisk({
        side: tier1Direction,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: technical.atr14,
        supportLevel: technical.sr.nearestSupport,
        resistanceLevel: technical.sr.nearestResistance,
        equityUsd: input.equityUsd,
        riskPercent: input.riskPercent,
        pointSize: input.pointSize,
        digits,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
      });
    }

    const tier1Overextended =
      tier1Direction !== null &&
      overextension.isOverextended &&
      overextension.blockedSide === tier1Direction;

    const tier1Passed =
      isStandardWindow &&
      !session.isBlackout &&
      !tier1Overextended &&
      tier1Direction !== null &&
      tier1Risk !== null &&
      tier1Risk.passed;

    // Tier 2B & Tier 2 Intraday Momentum Check (Balanced Mode when Tier 1 does not trigger in standard window)
    const tier2Side =
      effectiveStrategyMode === 'balanced' && !tier1Passed && isStandardWindow
        ? technical.tier2Direction
        : null;

    let tier: SetupTier = null;
    let evaluatedSide: SignalSide | null = null;
    let isCounterTrendD1 = false;
    let isOverextended = false;
    let effectiveRiskPercent = input.riskPercent;
    let risk: RiskValidationResult | null = null;
    let retestPlan: RetestPlan | null = null;

    if (tier1Passed && tier1Direction && tier1Risk) {
      tier = 'TIER_1_SWING';
      evaluatedSide = tier1Direction;
      effectiveRiskPercent = input.riskPercent;
      risk = tier1Risk;
    } else if (calendar.isPostNewsWindow) {
      // Phase 2 Post-News Continuation Window: only allow entry when ALL safety checks pass (0.5% risk)
      if (!session.isBlackout && postNews.triggered && postNews.side) {
        const pnSide = postNews.side;
        const pnRiskPct = STRATEGY_CONFIG.newsGuard.postNewsRiskPercent;
        const pnRisk = validateTradeRisk({
          side: pnSide,
          bid: input.tick.bid,
          ask: input.tick.ask,
          spreadPoints: input.tick.spreadPoints,
          maxSpreadPoints: input.maxSpreadPoints,
          atr14: postNews.m5Atr14,
          supportLevel: technical.sr.nearestSupport,
          resistanceLevel: technical.sr.nearestResistance,
          customSlPrice: postNews.suggestedSlPrice ?? undefined,
          equityUsd: input.equityUsd,
          riskPercent: pnRiskPct,
          pointSize: input.pointSize,
          digits,
          contractSize: input.contractSize,
          minLot: input.minLot,
          maxLot: input.maxLot,
          lotStep: input.lotStep,
          minRequiredRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
        });

        evaluatedSide = pnSide;
        effectiveRiskPercent = pnRiskPct;
        risk = pnRisk;
        isCounterTrendD1 =
          (pnSide === 'SELL' && technical.d1Structure.trend === 'UPTREND') ||
          (pnSide === 'BUY' && technical.d1Structure.trend === 'DOWNTREND');
        if (pnRisk.passed) {
          tier = 'TIER_2C_POST_NEWS';
        }
      } else if (postNews.side) {
        evaluatedSide = postNews.side;
      }
    } else if (calendar.isPreNewsCutoff || calendar.isBlackout) {
      // Phase 1A Pre-News Cutoff (T-45m..T-15m) & Phase 1B News Blackout (T-15m..T+5m): block all new entries
      tier = null;
    } else if (calendar.isPreNewsPositioning) {
      // Phase 0 Pre-News Early Positioning (T-180m..T-45m): strict trend + VWAP + S/R or Sweep + Conviction, 0.5% risk, RRR >= 1:2
      const preNewsRiskPct =
        input.riskPercent >= 1.0
          ? Math.min(this.preNewsRiskPercent, roundPrice(input.riskPercent * 0.5, 2))
          : Math.min(this.preNewsRiskPercent, input.riskPercent);

      if (!session.isBlackout && preNews.triggered && preNews.side) {
        const pnPosSide = preNews.side;
        const pnPosRisk = validateTradeRisk({
          side: pnPosSide,
          bid: input.tick.bid,
          ask: input.tick.ask,
          spreadPoints: input.tick.spreadPoints,
          maxSpreadPoints: input.maxSpreadPoints,
          atr14: technical.atr14,
          supportLevel: preNews.suggestedSupportLevel,
          resistanceLevel: preNews.suggestedResistanceLevel,
          equityUsd: input.equityUsd,
          riskPercent: preNewsRiskPct,
          pointSize: input.pointSize,
          digits,
          contractSize: input.contractSize,
          minLot: input.minLot,
          maxLot: input.maxLot,
          lotStep: input.lotStep,
          minRequiredRrr: STRATEGY_CONFIG.newsGuard.preNewsMinRrr,
        });

        evaluatedSide = pnPosSide;
        effectiveRiskPercent = preNewsRiskPct;
        risk = pnPosRisk;
        isCounterTrendD1 =
          (pnPosSide === 'SELL' && technical.d1Structure.trend === 'UPTREND') ||
          (pnPosSide === 'BUY' && technical.d1Structure.trend === 'DOWNTREND');
        if (pnPosRisk.passed) {
          tier = 'PRE_NEWS_POSITIONING';
        }
      } else if (preNews.side) {
        evaluatedSide = preNews.side;
        effectiveRiskPercent = preNewsRiskPct;
        risk = validateTradeRisk({
          side: preNews.side,
          bid: input.tick.bid,
          ask: input.tick.ask,
          spreadPoints: input.tick.spreadPoints,
          maxSpreadPoints: input.maxSpreadPoints,
          atr14: technical.atr14,
          supportLevel: preNews.suggestedSupportLevel,
          resistanceLevel: preNews.suggestedResistanceLevel,
          equityUsd: input.equityUsd,
          riskPercent: preNewsRiskPct,
          pointSize: input.pointSize,
          digits,
          contractSize: input.contractSize,
          minLot: input.minLot,
          maxLot: input.maxLot,
          lotStep: input.lotStep,
          minRequiredRrr: STRATEGY_CONFIG.newsGuard.preNewsMinRrr,
        });
      }
    } else if (
      isStandardWindow &&
      effectiveStrategyMode === 'balanced' &&
      !session.isBlackout &&
      earlyImpulse.triggered &&
      earlyImpulse.side
    ) {
      const earlySide = earlyImpulse.side;
      const earlyRiskPct = STRATEGY_CONFIG.earlyImpulse.riskPercent;
      const earlyRisk = validateTradeRisk({
        side: earlySide,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: earlyImpulse.tfAtr14,
        supportLevel: technical.sr.nearestSupport,
        resistanceLevel: technical.sr.nearestResistance,
        customSlPrice: earlyImpulse.suggestedSlPrice ?? undefined,
        equityUsd: input.equityUsd,
        riskPercent: earlyRiskPct,
        pointSize: input.pointSize,
        digits,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.earlyImpulse.minRequiredRrr,
      });

      evaluatedSide = earlySide;
      effectiveRiskPercent = earlyRiskPct;
      risk = earlyRisk;
      isCounterTrendD1 =
        (earlySide === 'SELL' && technical.d1Structure.trend === 'UPTREND') ||
        (earlySide === 'BUY' && technical.d1Structure.trend === 'DOWNTREND');
      if (earlyRisk.passed) {
        tier = 'TIER_2B_EARLY_IMPULSE';
      }
    } else if (effectiveStrategyMode === 'balanced' && tier2Side) {
      evaluatedSide = tier2Side;
      isCounterTrendD1 =
        (tier2Side === 'SELL' && technical.d1Structure.trend === 'UPTREND') ||
        (tier2Side === 'BUY' && technical.d1Structure.trend === 'DOWNTREND');
      effectiveRiskPercent = roundPrice(
        input.riskPercent * STRATEGY_CONFIG.risk.tier2RiskMultiplier,
        2
      );

      const alignedSweepLevel =
        technical.liquiditySweep.confirmed &&
        technical.liquiditySweep.side === tier2Side &&
        technical.liquiditySweep.sweptLevel !== null
          ? technical.liquiditySweep.sweptLevel
          : null;

      const anchorLevel =
        alignedSweepLevel !== null
          ? alignedSweepLevel
          : tier2Side === 'SELL'
            ? (technical.sr.nearestResistance ?? technical.impulse.swingHigh)
            : (technical.sr.nearestSupport ?? technical.impulse.swingLow);
      const opposingSr =
        tier2Side === 'SELL'
          ? technical.sr.nearestSupport !== null && technical.sr.nearestSupport < input.tick.bid
            ? technical.sr.nearestSupport
            : null
          : technical.sr.nearestResistance !== null &&
              technical.sr.nearestResistance > input.tick.ask
            ? technical.sr.nearestResistance
            : null;

      const hasBearishTrigger =
        Boolean(technical.bearishPattern) ||
        (technical.liquiditySweep.confirmed && technical.liquiditySweep.side === 'SELL');
      const hasBullishTrigger =
        Boolean(technical.bullishPattern) ||
        (technical.liquiditySweep.confirmed && technical.liquiditySweep.side === 'BUY');
      const hasConfirmedCandleTrigger =
        tier2Side === 'SELL' ? hasBearishTrigger : hasBullishTrigger;

      // For sharp impulse continuations without a fresh rejection candle/sweep, measure extension from impulse origin
      const effectiveOverextensionAnchor =
        technical.impulse.isSharpRejection &&
        technical.impulse.side === tier2Side &&
        !hasConfirmedCandleTrigger
          ? tier2Side === 'SELL'
            ? Math.max(anchorLevel, technical.impulse.swingHigh)
            : Math.min(anchorLevel, technical.impulse.swingLow)
          : anchorLevel;

      const distanceFromAnchor =
        tier2Side === 'SELL'
          ? Math.max(0, effectiveOverextensionAnchor - input.tick.bid)
          : Math.max(0, input.tick.ask - effectiveOverextensionAnchor);
      const retestProximityLimit = Math.max(
        technical.sr.zoneTolerance * 2,
        technical.atr14 * STRATEGY_CONFIG.retest.proximityAtrMultiplier
      );

      const vwapValue = technical.vwapContext.vwap;
      const vwapOverextended =
        vwapValue !== null &&
        !hasConfirmedCandleTrigger &&
        (tier2Side === 'SELL'
          ? vwapValue - input.tick.bid > technical.atr14 * 2.5
          : input.tick.ask - vwapValue > technical.atr14 * 2.5);
      const h1Overextended =
        overextension.isOverextended && overextension.blockedSide === tier2Side;

      isOverextended =
        distanceFromAnchor > retestProximityLimit || vwapOverextended || h1Overextended;

      const slSupportLevel =
        tier2Side === 'BUY'
          ? anchorLevel < input.tick.ask
            ? anchorLevel
            : (technical.sr.nearestSupport ?? anchorLevel)
          : technical.sr.nearestSupport;
      const slResistanceLevel =
        tier2Side === 'SELL'
          ? anchorLevel > input.tick.bid
            ? anchorLevel
            : (technical.sr.nearestResistance ?? anchorLevel)
          : technical.sr.nearestResistance;

      risk = validateTradeRisk({
        side: tier2Side,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: technical.atr14,
        supportLevel: slSupportLevel,
        resistanceLevel: slResistanceLevel,
        opposingSrPrice: opposingSr,
        equityUsd: input.equityUsd,
        riskPercent: effectiveRiskPercent,
        pointSize: input.pointSize,
        digits,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.risk.tier2MinRrr,
      });

      const rsiExtremeBlocked =
        (tier2Side === 'BUY' && technical.m15Rsi14 > 70) ||
        (tier2Side === 'SELL' && technical.m15Rsi14 < 30);

      const spreadOk = !tickMicrostructure.isSpreadAnomaly;
      const momentumStrong =
        technical.impulse.isSharpRejection ||
        technical.m15Bos.direction === tier2Side ||
        (technical.h4Structure.trend === (tier2Side === 'BUY' ? 'UPTREND' : 'DOWNTREND') &&
          technical.h1Structure.trend === (tier2Side === 'BUY' ? 'UPTREND' : 'DOWNTREND'));

      const h4h1Aligned =
        technical.h4Structure.trend === (tier2Side === 'BUY' ? 'UPTREND' : 'DOWNTREND') &&
        technical.h1Structure.trend === (tier2Side === 'BUY' ? 'UPTREND' : 'DOWNTREND');
      const hasTriggerForDirectEntry =
        hasConfirmedCandleTrigger ||
        (h4h1Aligned && technical.m15Bos.direction === tier2Side);

      if (!calendar.isBlackout && !session.isBlackout && spreadOk && momentumStrong) {
        if (!risk.passed || isOverextended || rsiExtremeBlocked || !hasTriggerForDirectEntry) {
          retestPlan = buildRetestPlan({
            side: tier2Side,
            tick: input.tick,
            technical,
            anchorLevel,
            equityUsd: input.equityUsd,
            riskPercent: effectiveRiskPercent,
            digits,
            contractSize: input.contractSize,
            minLot: input.minLot,
            maxLot: input.maxLot,
            lotStep: input.lotStep,
          });
        } else {
          tier = 'TIER_2_INTRADAY';
        }
      }
    } else if (tier1Direction || technical.overallStructure !== 'STRUCTURE_UNCLEAR') {
      const diagSide: SignalSide =
        tier1Direction ?? (technical.overallStructure === 'UPTREND' ? 'BUY' : 'SELL');
      evaluatedSide = diagSide;
      risk = validateTradeRisk({
        side: diagSide,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: technical.atr14,
        supportLevel: technical.sr.nearestSupport,
        resistanceLevel: technical.sr.nearestResistance,
        equityUsd: input.equityUsd,
        riskPercent: input.riskPercent,
        pointSize: input.pointSize,
        digits,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: 2.0,
      });
    }

    const vwapEvaluation = evaluatedSide
      ? evaluateVwapLocation({
          side: evaluatedSide,
          price: evaluatedSide === 'BUY' ? input.tick.ask : input.tick.bid,
          atr14: technical.atr14,
          context: technical.vwapContext,
        })
      : null;

    const microCheck = evaluatedSide
      ? this.tickAnalyzer.evaluateDirection(evaluatedSide, tickMicrostructure)
      : null;

    if (evaluatedSide && overextension.isOverextended && overextension.blockedSide === evaluatedSide) {
      isOverextended = true;
    }

    const confluenceScore = computeConfluenceScore({
      evaluatedSide,
      technical,
      fundamental,
      isOverextended,
      vwapEval: vwapEvaluation,
      microCheck,
    });

    // Gate 2 Diagnostic Status
    let gate2Passed = false;
    let gate2Detail = '';
    if (tier === 'TIER_1_SWING') {
      gate2Passed = true;
      gate2Detail = `Tier 1 Swing: D1 (${technical.d1Structure.trend}) & H4 (${technical.h4Structure.trend}) searah | Fundamental: ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`;
    } else if (tier === 'PRE_NEWS_POSITIONING') {
      gate2Passed = true;
      gate2Detail = `⏳ PRE-NEWS POSITIONING (H4 & H1 ${technical.h4Structure.trend}, Risk ${effectiveRiskPercent}%): ${preNews.eventTitle ?? 'USD News'} | Fund ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`;
    } else if (tier === 'TIER_2C_POST_NEWS') {
      gate2Passed = true;
      gate2Detail = `⚡ POST-NEWS MOMENTUM (M5, Risk ${effectiveRiskPercent}%): ${postNews.eventTitle ?? 'USD News'} | Fund ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`;
    } else if (tier === 'TIER_2B_EARLY_IMPULSE') {
      gate2Passed = true;
      gate2Detail = `Tier 2B Early Impulse (${earlyImpulse.timeframe}): ${session.displayLabel} | Fund ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`;
    } else if (tier === 'TIER_2_INTRADAY' || retestPlan) {
      gate2Passed = true;
      const counterTag = isCounterTrendD1 ? ' | ⚠️ COUNTER-TREND D1' : '';
      gate2Detail = `Tier 2 Intraday: D1 ${technical.d1Structure.trend} | H4 ${technical.h4Structure.trend} | H1 ${technical.h1Structure.trend} | Fund ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3${counterTag}`;
    } else if (calendar.isPreNewsPositioning) {
      gate2Passed = preNewsH4H1Side !== null;
      gate2Detail =
        preNewsH4H1Side !== null
          ? `Pre-News: H4 & H1 searah ${technical.h4Structure.trend} | Fundamental ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`
          : `Pre-News ditahan: H4 (${technical.h4Structure.trend}) & H1 (${technical.h1Structure.trend}) belum searah`;
    } else if (technical.overallStructure === 'STRUCTURE_UNCLEAR') {
      gate2Detail = `Konflik struktur D1 (${technical.d1Structure.trend}) vs H4 (${technical.h4Structure.trend}) | H1 (${technical.h1Structure.trend}) | Mode ${displayModeTag}`;
    } else if (tier1FundOpposed) {
      gate2Detail = `D1 & H4 ${technical.overallStructure}, ditolak Fundamental kuat (${fundamental.score}/3)`;
    } else {
      gate2Passed = true;
      gate2Detail = `D1 & H4 ${technical.overallStructure} | Fundamental ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`;
    }

    const gate2TrendAndMacro: GateStatus = {
      passed: gate2Passed,
      title: '2. Tren & Fundamental',
      detail: gate2Detail,
    };

    const requiredScore = getRequiredScoreForSession(session, effectiveStrategyMode);
    const scoreGateBlocked =
      (tier === 'TIER_1_SWING' || tier === 'TIER_2_INTRADAY') &&
      confluenceScore.total < requiredScore;

    // Gate 3 Diagnostic Status
    const overextensionGateBlocked =
      overextension.isOverextended &&
      (evaluatedSide === null || overextension.blockedSide === evaluatedSide);
    const gate3Passed =
      !technical.volatilityRegime.isDeadMarket &&
      !overextensionGateBlocked &&
      !(vwapEvaluation?.blockedByOpposingDayLevel ?? false) &&
      !(microCheck?.opposed ?? false) &&
      !scoreGateBlocked &&
      (tier === 'TIER_1_SWING'
        ? technical.passed
        : tier === 'TIER_2_INTRADAY' ||
          tier === 'TIER_2B_EARLY_IMPULSE' ||
          tier === 'TIER_2C_POST_NEWS' ||
          tier === 'PRE_NEWS_POSITIONING');

    let gate3RejectDetail =
      scoreGateBlocked
        ? `Confluence Score ${confluenceScore.total}/100 belum mencapai batas minimum mode ${displayModeTag} (${requiredScore})`
        : retestPlan
          ? `Momentum ${retestPlan.side} valid, harga terlalu jauh dari S/R — tunggu retest ${retestPlan.zoneLow.toFixed(2)}–${retestPlan.zoneHigh.toFixed(2)}`
          : calendar.isPreNewsPositioning && !preNews.triggered && preNews.rejectReason
            ? preNews.rejectReason
            : calendar.isPostNewsWindow && !postNews.triggered && postNews.rejectReason
              ? postNews.rejectReason
              : technical.failedReasons[0] ?? 'Entry point S/R + Candlestick + RSI belum terpenuhi';
    if (overextensionGateBlocked && overextension.banner) {
      gate3RejectDetail = overextension.banner;
    } else if (technical.volatilityRegime.isDeadMarket) {
      gate3RejectDetail = technical.volatilityRegime.detail;
    } else if (vwapEvaluation?.blockedByOpposingDayLevel && vwapEvaluation.reason) {
      gate3RejectDetail = vwapEvaluation.reason;
    } else if (microCheck?.opposed && microCheck.reason) {
      gate3RejectDetail = microCheck.reason;
    }

    const gate3EntryPoint: GateStatus = gate3Passed
      ? {
          passed: true,
          title: '3. Konfirmasi M15/H1',
          detail:
            tier === 'TIER_1_SWING'
              ? technical.summary
              : tier === 'PRE_NEWS_POSITIONING'
                ? preNews.reasons.join(' | ')
                : tier === 'TIER_2C_POST_NEWS'
                  ? postNews.reasons.join(' | ')
                  : tier === 'TIER_2B_EARLY_IMPULSE'
                    ? earlyImpulse.reasons.join(' | ')
                    : technical.tier2Reasons.join(' | ') || technical.summary,
        }
      : {
          passed: false,
          title: '3. Konfirmasi M15/H1',
          detail: gate3RejectDetail,
        };

    // Gate 4 Diagnostic Status
    const minRrrRequired = tier === 'TIER_2_INTRADAY' ? 1.5 : 2.0;
    const spreadGuardPassed =
      !tickMicrostructure.isSpreadAnomaly &&
      !tier2SpreadIssue &&
      (!calendar.isPreNewsPositioning || preNews.spreadOk);
    const gate4Risk: GateStatus = risk
      ? risk.passed && !isOverextended && !overextensionGateBlocked && spreadGuardPassed
        ? {
            passed: true,
            title: '4. Risk & Spread',
            detail: `Spread ${risk.spreadPoints}/${input.maxSpreadPoints} pts (Median ${tickMicrostructure.medianSpreadPoints} pts) | RRR 1:${risk.rrr.toFixed(2)} (Min 1:${tier === 'TIER_2_INTRADAY' ? '1.5' : '2.0'}) | Lot ${risk.recommendedLot.toFixed(2)} (${effectiveRiskPercent}%${risk.minLotClamped && risk.actualRiskPercent !== undefined ? ` -> aktual ${risk.actualRiskPercent}% karena min lot` : ''})`,
          }
        : {
            passed: false,
            title: '4. Risk & Spread',
            detail:
              tier2SpreadIssue
                ? tier2SpreadIssue
                : !spreadGuardPassed && calendar.isPreNewsPositioning && preNews.rejectReason
                  ? preNews.rejectReason
                  : !spreadGuardPassed && tickMicrostructure.spreadAnomalyReason
                    ? tickMicrostructure.spreadAnomalyReason
                    : overextensionGateBlocked && overextension.banner
                      ? overextension.banner
                      : isOverextended && risk.passed
                        ? `Anti-chasing: entry langsung terlalu jauh dari S/R (tunggu retest agar RRR optimal)`
                        : risk.rejectReason ?? `Spread ${risk.spreadPoints} pts / RRR 1:${risk.rrr.toFixed(2)}`,
          }
      : {
          passed: false,
          title: '4. Risk & Spread',
          detail: !spreadGuardPassed && tickMicrostructure.spreadAnomalyReason
            ? tickMicrostructure.spreadAnomalyReason
            : overextensionGateBlocked && overextension.banner
              ? overextension.banner
              : `Spread ${standardSpreadPoints}/${input.maxSpreadPoints} pts | Menunggu arah struktur (Min RRR 1:${minRrrRequired.toFixed(1)})`,
        };

    // Final Verdict & Session-Adjusted Score Mapping
    let decision: DecisionVerdict = 'WAIT_AND_SEE';
    let decisionLabel: DecisionLabel = 'WAIT & SEE';
    let signal: TradeSignal | null = null;

    const hardGuardrailsOk =
      !calendar.isBlackout &&
      !calendar.isPreNewsCutoff &&
      !tier2SpreadIssue &&
      !session.isBlackout &&
      !technical.volatilityRegime.isDeadMarket &&
      !tickMicrostructure.isSpreadAnomaly &&
      !overextensionGateBlocked &&
      !(vwapEvaluation?.blockedByOpposingDayLevel ?? false) &&
      !(microCheck?.opposed ?? false) &&
      risk !== null &&
      risk.passed &&
      !isOverextended;

    if (
      hardGuardrailsOk &&
      evaluatedSide &&
      risk &&
      tier === 'PRE_NEWS_POSITIONING' &&
      calendar.isPreNewsPositioning &&
      preNews.triggered
    ) {
      decision = evaluatedSide;
      decisionLabel =
        evaluatedSide === 'BUY' ? 'PRE-NEWS POSITIONING BUY' : 'PRE-NEWS POSITIONING SELL';
      const closedM15 = getClosedCandlesForTimeframe(
        input.m15Candles,
        TIMEFRAME_MS.M15,
        nowMs
      );
      const lastClosedTime = closedM15[closedM15.length - 1]?.timeMs ?? nowMs;
      signal = {
        symbol: input.symbol,
        timeframe: 'M15',
        side: evaluatedSide,
        entry: risk.entry,
        stopLoss: risk.stopLoss,
        takeProfit1: risk.takeProfit1,
        takeProfit2: risk.takeProfit2,
        rrr: risk.rrr,
        recommendedLot: risk.recommendedLot,
        spread: risk.spreadPoints,
        reasons: [
          `⏳ SETUP: PRE-NEWS EARLY POSITIONING (RISK ${effectiveRiskPercent}%)`,
          ...preNews.reasons,
          ...fundamental.reasons,
          ...(risk.minLotClamped && risk.actualRiskPercent !== undefined
            ? [`⚠️ Lot terkunci min broker (aktual risk ${risk.actualRiskPercent}% > target ${effectiveRiskPercent}%)`]
            : []),
          `Confluence Score: ${confluenceScore.total}/100`,
          `Kalender: ${calendar.status}`,
        ],
        timestampWib,
        candleTimeMs: lastClosedTime,
      };
    } else if (
      hardGuardrailsOk &&
      evaluatedSide &&
      risk &&
      tier === 'TIER_2C_POST_NEWS' &&
      calendar.isPostNewsWindow &&
      postNews.triggered
    ) {
      decision = evaluatedSide;
      decisionLabel =
        evaluatedSide === 'BUY' ? 'POST-NEWS MOMENTUM BUY' : 'POST-NEWS MOMENTUM SELL';
      const breakoutTimeMs = postNews.breakoutBar?.timeMs ?? nowMs;
      signal = {
        symbol: input.symbol,
        timeframe: 'M5',
        side: evaluatedSide,
        entry: risk.entry,
        stopLoss: risk.stopLoss,
        takeProfit1: risk.takeProfit1,
        takeProfit2: risk.takeProfit2,
        rrr: risk.rrr,
        recommendedLot: risk.recommendedLot,
        spread: risk.spreadPoints,
        reasons: [
          `⚡ POST-NEWS MOMENTUM (M5, RISK ${effectiveRiskPercent}%)`,
          ...postNews.reasons,
          ...fundamental.reasons,
          ...(risk.minLotClamped && risk.actualRiskPercent !== undefined
            ? [`⚠️ Lot terkunci min broker (aktual risk ${risk.actualRiskPercent}% > target ${effectiveRiskPercent}%)`]
            : []),
          `Kalender: ${calendar.status}`,
        ],
        timestampWib,
        candleTimeMs: breakoutTimeMs,
      };
    } else if (
      hardGuardrailsOk &&
      evaluatedSide &&
      risk &&
      tier === 'TIER_2B_EARLY_IMPULSE' &&
      effectiveStrategyMode === 'balanced' &&
      earlyImpulse.triggered
    ) {
      decision = evaluatedSide;
      decisionLabel = evaluatedSide === 'BUY' ? 'EARLY IMPULSE BUY' : 'EARLY IMPULSE SELL';
      const breakoutTimeMs = earlyImpulse.breakoutBar?.timeMs ?? nowMs;
      signal = {
        symbol: input.symbol,
        timeframe: earlyImpulse.timeframe,
        side: evaluatedSide,
        entry: risk.entry,
        stopLoss: risk.stopLoss,
        takeProfit1: risk.takeProfit1,
        takeProfit2: risk.takeProfit2,
        rrr: risk.rrr,
        recommendedLot: risk.recommendedLot,
        spread: risk.spreadPoints,
        reasons: [
          `🚀 TIER 2B: MOMENTUM EXPANSION (${earlyImpulse.timeframe}, RISK ${effectiveRiskPercent}%)`,
          ...earlyImpulse.reasons,
          ...fundamental.reasons,
          ...(risk.minLotClamped && risk.actualRiskPercent !== undefined
            ? [`⚠️ Lot terkunci min broker (aktual risk ${risk.actualRiskPercent}% > target ${effectiveRiskPercent}%)`]
            : []),
          `Kalender: ${calendar.status}`,
        ],
        timestampWib,
        candleTimeMs: breakoutTimeMs,
      };
    } else if (
      hardGuardrailsOk &&
      evaluatedSide &&
      risk &&
      confluenceScore.total >= requiredScore &&
      (tier === 'TIER_1_SWING' || (tier === 'TIER_2_INTRADAY' && effectiveStrategyMode === 'balanced'))
    ) {
        const isStrong = confluenceScore.total >= STRATEGY_CONFIG.confluence.strongScore;
        decision = evaluatedSide;
        decisionLabel =
          evaluatedSide === 'BUY'
            ? isStrong
              ? 'STRONG BUY'
              : 'MODERATE BUY'
            : isStrong
              ? 'STRONG SELL'
              : 'MODERATE SELL';

        const closedM15 = getClosedCandlesForTimeframe(
          input.m15Candles,
          TIMEFRAME_MS.M15,
          nowMs
        );
        const lastClosedTime = closedM15[closedM15.length - 1]?.timeMs ?? nowMs;

          const tierReasons: string[] = [];
          if (tier === 'TIER_2_INTRADAY') {
            tierReasons.push(`⚡ TIER 2: INTRADAY MOMENTUM (RISK ${effectiveRiskPercent}%)`);
            if (isCounterTrendD1) {
              tierReasons.push(`⚠️ COUNTER-TREND D1 (D1 masih ${technical.d1Structure.trend})`);
            }
            tierReasons.push(...technical.tier2Reasons);
          } else {
            tierReasons.push(`🏆 TIER 1: SWING CONFLUENCE (RISK ${effectiveRiskPercent}%)`);
            tierReasons.push(...technical.reasons);
          }

          signal = {
            symbol: input.symbol,
            timeframe: 'M15',
            side: evaluatedSide,
            entry: risk.entry,
            stopLoss: risk.stopLoss,
            takeProfit1: risk.takeProfit1,
            takeProfit2: risk.takeProfit2,
            rrr: risk.rrr,
            recommendedLot: risk.recommendedLot,
            spread: risk.spreadPoints,
            reasons: [
              ...tierReasons,
              ...fundamental.reasons,
              ...(risk.minLotClamped && risk.actualRiskPercent !== undefined
                ? [`⚠️ Lot terkunci min broker (aktual risk ${risk.actualRiskPercent}% > target ${effectiveRiskPercent}%)`]
                : []),
              `Confluence Score: ${confluenceScore.total}/100`,
              `Kalender: ${calendar.status}`,
            ],
            timestampWib,
            candleTimeMs: lastClosedTime,
          };
    } else if (
      isStandardWindow &&
      !session.isBlackout &&
      !technical.volatilityRegime.isDeadMarket &&
      !tickMicrostructure.isSpreadAnomaly &&
      effectiveStrategyMode === 'balanced' &&
      retestPlan
    ) {
      decision = 'WAIT_RETEST';
      decisionLabel = 'WAIT RETEST';
    }

    return {
      decision,
      decisionLabel,
      strategyMode,
      effectiveStrategyMode,
      autoModeReason,
      tier: signal ? tier : null,
      isCounterTrendD1,
      effectiveRiskPercent,
      confluenceScore,
      retestPlan,
      tick: input.tick,
      gate1Calendar,
      gate2TrendAndMacro,
      gate3EntryPoint,
      gate4Risk,
      technical,
      fundamental,
      calendar,
      session,
      tickMicrostructure,
      vwapEvaluation,
      overextension,
      earlyImpulse,
      preNews,
      postNews,
      risk,
      signal,
      isNewsBlackout: calendar.isBlackout,
      timestampWib,
    };
  }

  /**
   * Stateful background evaluation on closed candle with deduplication & cooldown.
   */
  public async evaluateForAutoSignal(input: DecisionInput): Promise<AutoSignalCheckResult> {
    const nowMs = input.nowMs ?? Date.now();
    const closedM15 = getClosedCandlesForTimeframe(
      input.m15Candles,
      TIMEFRAME_MS.M15,
      nowMs
    );
    const latestClosed = closedM15[closedM15.length - 1];

    let validation = await this.validate(input);
    let guardDirty = false;
    let modeTransitionMessage: string | null = null;

    if (validation.strategyMode === 'auto' && latestClosed) {
      const evalRegime = this.evaluateAutoRegime({
        technical: validation.technical,
        m15Candles: input.m15Candles,
        bidPrice: input.tick.bid,
        session: validation.session,
        calendar: validation.calendar,
        nowMs,
      });
      if (this.autoLastReason !== evalRegime.reason) {
        this.autoLastReason = evalRegime.reason;
        guardDirty = true;
      }
      if (this.autoCandidateCandleTimeMs !== latestClosed.timeMs) {
        this.autoCandidateCandleTimeMs = latestClosed.timeMs;
        guardDirty = true;
        if (evalRegime.targetMode === this.autoEffectiveMode) {
          this.autoCandidateMode = null;
          this.autoCandidateCount = 0;
        } else {
          if (this.autoCandidateMode === evalRegime.targetMode) {
            this.autoCandidateCount += 1;
          } else {
            this.autoCandidateMode = evalRegime.targetMode;
            this.autoCandidateCount = 1;
          }
          if (this.autoCandidateCount >= AUTO_MODE_CONFIRM_BARS) {
            const fromMode = this.autoEffectiveMode;
            this.autoEffectiveMode = evalRegime.targetMode;
            this.autoCandidateMode = null;
            this.autoCandidateCount = 0;
            modeTransitionMessage = formatAutoModeTransitionMessage({
              symbol: input.symbol,
              fromMode,
              toMode: this.autoEffectiveMode,
              reason: evalRegime.reason,
              timestampWib: validation.timestampWib,
            });
            validation = await this.validate(input);
          }
        }
      }
    }

    const triggerCandleTimeMs = validation.signal?.candleTimeMs ?? latestClosed?.timeMs ?? null;

    let blackoutAlertMessage: string | null = null;
    if (validation.isNewsBlackout && validation.calendar.activeBlackoutEvents.length > 0) {
      const event = validation.calendar.activeBlackoutEvents[0];
      if (this.lastNotifiedBlackoutId !== event.id) {
        this.lastNotifiedBlackoutId = event.id;
        guardDirty = true;
        blackoutAlertMessage = formatNewsBlackoutAlertMessage({
          title: event.title,
          timeWib: event.timeWib,
        });
      }
    }

    let overextendedAlertMessage: string | null = null;
    if (
      validation.overextension.isOverextended &&
      validation.overextension.banner &&
      validation.overextension.blockedSide &&
      latestClosed
    ) {
      const ovSide = validation.overextension.blockedSide;
      const sameCandleAndSide =
        this.lastNotifiedOverextendedCandleTimeMs === latestClosed.timeMs &&
        this.lastNotifiedOverextendedSide === ovSide;
      const withinOvCooldown =
        this.lastNotifiedOverextendedSide === ovSide &&
        this.lastNotifiedOverextendedAtMs !== null &&
        nowMs - this.lastNotifiedOverextendedAtMs < this.cooldownMs;

      if (!sameCandleAndSide && !withinOvCooldown) {
        this.lastNotifiedOverextendedCandleTimeMs = latestClosed.timeMs;
        this.lastNotifiedOverextendedSide = ovSide;
        this.lastNotifiedOverextendedAtMs = nowMs;
        guardDirty = true;
        overextendedAlertMessage = formatOverextendedAlertMessage({
          symbol: input.symbol,
          banner: validation.overextension.banner,
          bid: input.tick.bid,
          ask: input.tick.ask,
          vwap: validation.technical.vwapContext.vwap,
          h1Atr14: validation.overextension.h1Atr14,
        });
      }
    }

    let retestAlertMessage: string | null = null;
    if (
      validation.decision === 'WAIT_RETEST' &&
      validation.retestPlan &&
      latestClosed &&
      !validation.overextension.isOverextended
    ) {
      const rp = validation.retestPlan;
      const sameCandleAndSide =
        this.lastNotifiedRetestCandleTimeMs === latestClosed.timeMs &&
        this.lastNotifiedRetestSide === rp.side;
      const withinRetestCooldown =
        this.lastNotifiedRetestSide === rp.side &&
        this.lastNotifiedRetestAtMs !== null &&
        nowMs - this.lastNotifiedRetestAtMs < this.cooldownMs;

      if (!sameCandleAndSide && !withinRetestCooldown) {
        this.lastNotifiedRetestCandleTimeMs = latestClosed.timeMs;
        this.lastNotifiedRetestSide = rp.side;
        this.lastNotifiedRetestAtMs = nowMs;
        guardDirty = true;
        retestAlertMessage = formatWaitRetestAlertMessage({
          symbol: input.symbol,
          strategyMode: validation.strategyMode,
          confluenceScoreTotal: validation.confluenceScore.total,
          bid: input.tick.bid,
          ask: input.tick.ask,
          side: rp.side,
          zoneLow: rp.zoneLow,
          zoneHigh: rp.zoneHigh,
          stopLoss: rp.stopLoss,
          takeProfit1: rp.takeProfit1,
          riskPercent: rp.riskPercent,
          recommendedLot: rp.recommendedLot,
          reason: rp.reason,
        });
      }
    }

    if (!validation.signal || triggerCandleTimeMs === null) {
      if (guardDirty) {
        this.persistGuardState();
      }
      return {
        validation,
        emittedSignal: null,
        blackoutAlertMessage,
        retestAlertMessage,
        overextendedAlertMessage,
        modeTransitionMessage,
        suppressedReason: !validation.gate1Calendar.passed
          ? validation.gate1Calendar.detail
          : validation.calendar.isPreNewsPositioning && validation.preNews.rejectReason
            ? validation.preNews.rejectReason
            : validation.overextension.isOverextended && validation.overextension.banner
              ? validation.overextension.banner
              : validation.decision === 'WAIT_RETEST'
                ? `WAIT RETEST zona ${validation.retestPlan?.zoneLow.toFixed(2)}-${validation.retestPlan?.zoneHigh.toFixed(2)}`
                : `Skor ${validation.confluenceScore.total}/100 belum memenuhi syarat entry`,
      };
    }

    if (this.lastEvaluatedCandleTimeMs === triggerCandleTimeMs) {
      if (guardDirty) {
        this.persistGuardState();
      }
      return {
        validation,
        emittedSignal: null,
        blackoutAlertMessage,
        retestAlertMessage,
        overextendedAlertMessage,
        modeTransitionMessage,
        suppressedReason: `Candle ${validation.signal.timeframe} sudah pernah memicu sinyal (dedup)`,
      };
    }

    if (
      this.lastSignalEmittedAtMs !== null &&
      nowMs - this.lastSignalEmittedAtMs < this.cooldownMs
    ) {
      if (guardDirty) {
        this.persistGuardState();
      }
      return {
        validation,
        emittedSignal: null,
        blackoutAlertMessage,
        retestAlertMessage,
        overextendedAlertMessage,
        modeTransitionMessage,
        suppressedReason: 'Masih dalam cooldown window sinyal',
      };
    }

    this.lastEvaluatedCandleTimeMs = triggerCandleTimeMs;
    this.lastSignalEmittedAtMs = nowMs;
    this.persistGuardState();

    if (
      validation.tier === 'PRE_NEWS_POSITIONING' &&
      validation.preNews.eventTimeMs !== null &&
      validation.preNews.eventTitle
    ) {
      const eventKey = validation.preNews.eventId ?? String(validation.preNews.eventTimeMs);
      this.stateStore?.insertPreNewsSignal({
        id: `${eventKey}:${validation.signal.candleTimeMs}:${validation.signal.side}`,
        eventTitle: validation.preNews.eventTitle,
        eventTimeUtcMs: validation.preNews.eventTimeMs,
        direction: validation.signal.side,
        entryPrice: validation.signal.entry,
        stopLoss: validation.signal.stopLoss,
        takeProfit1: validation.signal.takeProfit1,
        createdAtMs: nowMs,
      });
    }

    return {
      validation,
      emittedSignal: validation.signal,
      blackoutAlertMessage,
      retestAlertMessage,
      overextendedAlertMessage,
      modeTransitionMessage,
    };
  }

  public resetState(): void {
    this.lastEvaluatedCandleTimeMs = null;
    this.lastSignalEmittedAtMs = null;
    this.lastNotifiedBlackoutId = null;
    this.lastNotifiedRetestCandleTimeMs = null;
    this.lastNotifiedRetestSide = null;
    this.lastNotifiedRetestAtMs = null;
    this.lastNotifiedOverextendedCandleTimeMs = null;
    this.lastNotifiedOverextendedSide = null;
    this.lastNotifiedOverextendedAtMs = null;
    this.autoEffectiveMode = 'strict';
    this.autoCandidateMode = null;
    this.autoCandidateCandleTimeMs = null;
    this.autoCandidateCount = 0;
    this.autoLastReason = null;
    this.persistGuardState();
  }
}
