import {
  formatNewsBlackoutAlertMessage,
  formatWaitRetestAlertMessage,
} from '../bot/formatters.js';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  evaluateVwapLocation,
  VwapLocationEvaluation,
} from '../indicators/vwapCalculator.js';
import { Candle, MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';
import { CalendarCheckResult, EconomicCalendarService } from './economicCalendar.js';
import { evaluateFundamental, FundamentalAnalysisResult } from './fundamentalAnalyzer.js';
import { MacroContextStore } from './macroContextStore.js';
import { calculateLotSize } from './RiskCalculator.js';
import { RiskValidationResult, validateTradeRisk } from './riskEngine.js';
import {
  evaluateTradingSession,
  getRequiredScoreForSession,
  SessionEvaluation,
} from './sessionFilter.js';
import { StrategyMode, StrategyModeStore } from './strategyModeStore.js';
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
  | 'STRONG SELL'
  | 'MODERATE SELL'
  | 'WAIT RETEST'
  | 'WAIT & SEE';

export type SetupTier = 'TIER_1_SWING' | 'TIER_2_INTRADAY' | null;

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
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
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
  suppressedReason?: string;
}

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
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}): RetestPlan {
  const atrBuffer = roundPrice(
    Math.max(
      STRATEGY_CONFIG.risk.slMinBufferUsd,
      params.technical.atr14 * STRATEGY_CONFIG.risk.slAtrBufferMultiplier
    ),
    2
  );

  if (params.side === 'SELL') {
    const swingHigh = roundPrice(
      Math.max(params.anchorLevel, params.technical.impulse.swingHigh),
      2
    );
    const swingLow = roundPrice(
      Math.min(params.tick.bid, params.technical.impulse.swingLow),
      2
    );
    const range = Math.max(params.technical.atr14, swingHigh - swingLow);
    const zoneLow = roundPrice(swingLow + range * STRATEGY_CONFIG.retest.fibLow, 2);
    const zoneHigh = roundPrice(swingLow + range * STRATEGY_CONFIG.retest.fibHigh, 2);
    const idealEntry = roundPrice((zoneLow + zoneHigh) / 2, 2);
    const stopLoss = roundPrice(swingHigh + atrBuffer, 2);
    const slDist = roundPrice(Math.max(STRATEGY_CONFIG.risk.slMinBufferUsd, stopLoss - idealEntry), 2);
    const takeProfit1 = roundPrice(idealEntry - slDist * STRATEGY_CONFIG.risk.tier1MinRrr, 2);
    const takeProfit2 = roundPrice(idealEntry - slDist * STRATEGY_CONFIG.risk.tp2RrrMultiplier, 2);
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
    2
  );
  const swingHigh = roundPrice(
    Math.max(params.tick.ask, params.technical.impulse.swingHigh),
    2
  );
  const range = Math.max(params.technical.atr14, swingHigh - swingLow);
  const zoneHigh = roundPrice(swingHigh - range * STRATEGY_CONFIG.retest.fibLow, 2);
  const zoneLow = roundPrice(swingHigh - range * STRATEGY_CONFIG.retest.fibHigh, 2);
  const idealEntry = roundPrice((zoneLow + zoneHigh) / 2, 2);
  const stopLoss = roundPrice(swingLow - atrBuffer, 2);
  const slDist = roundPrice(Math.max(STRATEGY_CONFIG.risk.slMinBufferUsd, idealEntry - stopLoss), 2);
  const takeProfit1 = roundPrice(idealEntry + slDist * STRATEGY_CONFIG.risk.tier1MinRrr, 2);
  const takeProfit2 = roundPrice(idealEntry + slDist * STRATEGY_CONFIG.risk.tp2RrrMultiplier, 2);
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
  private lastEvaluatedCandleTimeMs: number | null = null;
  private lastSignalEmittedAtMs: number | null = null;
  private lastNotifiedBlackoutId: string | null = null;
  private lastNotifiedRetestCandleTimeMs: number | null = null;
  private lastNotifiedRetestSide: SignalSide | null = null;
  private lastNotifiedRetestAtMs: number | null = null;

  constructor(params: {
    dxyProvider: DxyProvider;
    macroStore: MacroContextStore;
    calendarService: EconomicCalendarService;
    strategyModeStore?: StrategyModeStore;
    stateStore?: SqliteStateStore;
    tickAnalyzer?: TickMicrostructureAnalyzer;
    defaultMode?: StrategyMode;
    cooldownMinutes: number;
  }) {
    this.dxyProvider = params.dxyProvider;
    this.macroStore = params.macroStore;
    this.calendarService = params.calendarService;
    this.strategyModeStore = params.strategyModeStore;
    this.stateStore = params.stateStore;
    this.tickAnalyzer = params.tickAnalyzer ?? new TickMicrostructureAnalyzer();
    this.defaultMode = params.defaultMode ?? 'balanced';
    this.cooldownMs = params.cooldownMinutes * 60 * 1000;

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
    });
  }

  public getActiveStrategyMode(): StrategyMode {
    return this.strategyModeStore?.getMode() ?? this.defaultMode;
  }

  /**
   * Evaluates Hybrid Guardrail + 2-Tier Weighted Confluence Engine on demand (/analisa) or auto-signal.
   */
  public async validate(input: DecisionInput): Promise<DecisionValidationResult> {
    const nowMs = input.nowMs ?? Date.now();
    const timestampWib = formatWibTimestamp(nowMs);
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
    });

    // Hard Guardrail #1: Economic Calendar & Rollover Blackout
    const gate1Calendar: GateStatus = calendar.isBlackout
      ? {
          passed: false,
          title: '1. Kalender & Sesi',
          detail: `NEWS_BLACKOUT: ${calendar.activeBlackoutEvents.map((e) => e.title).join(', ')} (±30m)`,
        }
      : session.isBlackout
        ? {
            passed: false,
            title: '1. Kalender & Sesi',
            detail: session.detail,
          }
        : {
            passed: true,
            title: '1. Kalender & Sesi',
            detail: `${session.displayLabel} (${session.wibClock}) | News Aman (${calendar.todaysHighImpactUsdEvents.length} event USD hari ini)`,
          };

    // Tier 1 Swing Eligibility Check
    const tier1TrendValid =
      technical.overallStructure === 'UPTREND' || technical.overallStructure === 'DOWNTREND';
    const tier1FundOpposed =
      (technical.overallStructure === 'UPTREND' && fundamental.score <= -2) ||
      (technical.overallStructure === 'DOWNTREND' && fundamental.score >= 2);
    const tier1Direction: SignalSide | null =
      tier1TrendValid && !tier1FundOpposed ? technical.candidateSide : null;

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
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
      });
    }

    const tier1Passed =
      !calendar.isBlackout &&
      tier1Direction !== null &&
      tier1Risk !== null &&
      tier1Risk.passed;

    // Tier 2 Intraday Momentum Check (Balanced Mode only when Tier 1 does not trigger)
    const tier2Side =
      strategyMode === 'balanced' && !tier1Passed ? technical.tier2Direction : null;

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
    } else if (strategyMode === 'balanced' && tier2Side) {
      evaluatedSide = tier2Side;
      isCounterTrendD1 =
        (tier2Side === 'SELL' && technical.d1Structure.trend === 'UPTREND') ||
        (tier2Side === 'BUY' && technical.d1Structure.trend === 'DOWNTREND');
      effectiveRiskPercent = roundPrice(
        input.riskPercent * STRATEGY_CONFIG.risk.tier2RiskMultiplier,
        2
      );

      const anchorLevel =
        tier2Side === 'SELL'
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

      isOverextended = distanceFromAnchor > retestProximityLimit || vwapOverextended;

      risk = validateTradeRisk({
        side: tier2Side,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: technical.atr14,
        supportLevel: tier2Side === 'BUY' ? anchorLevel : technical.sr.nearestSupport,
        resistanceLevel:
          tier2Side === 'SELL' ? anchorLevel : technical.sr.nearestResistance,
        opposingSrPrice: opposingSr,
        equityUsd: input.equityUsd,
        riskPercent: effectiveRiskPercent,
        pointSize: input.pointSize,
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
    } else if (tier === 'TIER_2_INTRADAY' || retestPlan) {
      gate2Passed = true;
      const counterTag = isCounterTrendD1 ? ' | ⚠️ COUNTER-TREND D1' : '';
      gate2Detail = `Tier 2 Intraday: D1 ${technical.d1Structure.trend} | H4 ${technical.h4Structure.trend} | H1 ${technical.h1Structure.trend} | Fund ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3${counterTag}`;
    } else if (technical.overallStructure === 'STRUCTURE_UNCLEAR') {
      gate2Detail = `Konflik struktur D1 (${technical.d1Structure.trend}) vs H4 (${technical.h4Structure.trend}) | H1 (${technical.h1Structure.trend}) | Mode ${strategyMode.toUpperCase()}`;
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

    // Gate 3 Diagnostic Status
    const gate3Passed =
      !technical.volatilityRegime.isDeadMarket &&
      !(vwapEvaluation?.blockedByOpposingDayLevel ?? false) &&
      !(microCheck?.opposed ?? false) &&
      (tier === 'TIER_1_SWING' ? technical.passed : tier === 'TIER_2_INTRADAY');

    let gate3RejectDetail =
      retestPlan
        ? `Momentum ${retestPlan.side} valid, harga terlalu jauh dari S/R — tunggu retest ${retestPlan.zoneLow.toFixed(2)}–${retestPlan.zoneHigh.toFixed(2)}`
        : technical.failedReasons[0] ?? 'Entry point S/R + Candlestick + RSI belum terpenuhi';
    if (technical.volatilityRegime.isDeadMarket) {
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
              : technical.tier2Reasons.join(' | ') || technical.summary,
        }
      : {
          passed: false,
          title: '3. Konfirmasi M15/H1',
          detail: gate3RejectDetail,
        };

    // Gate 4 Diagnostic Status
    const minRrrRequired = tier === 'TIER_2_INTRADAY' || strategyMode === 'balanced' ? 1.5 : 2.0;
    const spreadGuardPassed = !tickMicrostructure.isSpreadAnomaly;
    const gate4Risk: GateStatus = risk
      ? risk.passed && !isOverextended && spreadGuardPassed
        ? {
            passed: true,
            title: '4. Risk & Spread',
            detail: `Spread ${risk.spreadPoints}/${input.maxSpreadPoints} pts (Median ${tickMicrostructure.medianSpreadPoints} pts) | RRR 1:${risk.rrr.toFixed(2)} (Min 1:${tier === 'TIER_1_SWING' ? '2.0' : '1.5'}) | Lot ${risk.recommendedLot.toFixed(2)} (${effectiveRiskPercent}%)`,
          }
        : {
            passed: false,
            title: '4. Risk & Spread',
            detail: !spreadGuardPassed && tickMicrostructure.spreadAnomalyReason
              ? tickMicrostructure.spreadAnomalyReason
              : isOverextended && risk.passed
                ? `Anti-chasing: entry langsung terlalu jauh dari S/R (tunggu retest agar RRR optimal)`
                : risk.rejectReason ?? `Spread ${risk.spreadPoints} pts / RRR 1:${risk.rrr.toFixed(2)}`,
          }
      : {
          passed: false,
          title: '4. Risk & Spread',
          detail: !spreadGuardPassed && tickMicrostructure.spreadAnomalyReason
            ? tickMicrostructure.spreadAnomalyReason
            : `Spread ${input.tick.spreadPoints}/${input.maxSpreadPoints} pts | Menunggu arah struktur (Min RRR 1:${minRrrRequired.toFixed(1)})`,
        };

    // Final Verdict & Session-Adjusted Score Mapping
    let decision: DecisionVerdict = 'WAIT_AND_SEE';
    let decisionLabel: DecisionLabel = 'WAIT & SEE';
    let signal: TradeSignal | null = null;

    const requiredScore = getRequiredScoreForSession(session, strategyMode);
    const hardGuardrailsOk =
      !calendar.isBlackout &&
      !session.isBlackout &&
      !technical.volatilityRegime.isDeadMarket &&
      !tickMicrostructure.isSpreadAnomaly &&
      !(vwapEvaluation?.blockedByOpposingDayLevel ?? false) &&
      !(microCheck?.opposed ?? false) &&
      risk !== null &&
      risk.passed &&
      !isOverextended;

    if (
      hardGuardrailsOk &&
      evaluatedSide &&
      risk &&
      confluenceScore.total >= requiredScore
    ) {
      if (tier === 'TIER_1_SWING' || (tier === 'TIER_2_INTRADAY' && strategyMode === 'balanced')) {
        const isStrong = confluenceScore.total >= STRATEGY_CONFIG.confluence.strongScore;
        if (tier === 'TIER_1_SWING' && confluenceScore.total < getRequiredScoreForSession(session, 'strict')) {
          decision = 'WAIT_AND_SEE';
          decisionLabel = 'WAIT & SEE';
        } else {
          decision = evaluatedSide;
          decisionLabel =
            evaluatedSide === 'BUY'
              ? isStrong
                ? 'STRONG BUY'
                : 'MODERATE BUY'
              : isStrong
                ? 'STRONG SELL'
                : 'MODERATE SELL';

          const closedM15 =
            input.m15Candles.length > 5 ? input.m15Candles.slice(0, -1) : input.m15Candles;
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
            spread: input.tick.spreadPoints,
            reasons: [
              ...tierReasons,
              ...fundamental.reasons,
              `Confluence Score: ${confluenceScore.total}/100`,
              `Kalender: ${calendar.status}`,
            ],
            timestampWib,
            candleTimeMs: lastClosedTime,
          };
        }
      }
    } else if (
      !calendar.isBlackout &&
      !session.isBlackout &&
      !technical.volatilityRegime.isDeadMarket &&
      !tickMicrostructure.isSpreadAnomaly &&
      strategyMode === 'balanced' &&
      retestPlan
    ) {
      decision = 'WAIT_RETEST';
      decisionLabel = 'WAIT RETEST';
    }

    return {
      decision,
      decisionLabel,
      strategyMode,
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
      risk,
      signal,
      isNewsBlackout: calendar.isBlackout,
      timestampWib,
    };
  }

  /**
   * Stateful background evaluation on closed M15 candle with deduplication & cooldown.
   */
  public async evaluateForAutoSignal(input: DecisionInput): Promise<AutoSignalCheckResult> {
    const nowMs = input.nowMs ?? Date.now();
    const closedM15 =
      input.m15Candles.length > 5 ? input.m15Candles.slice(0, -1) : input.m15Candles;
    const latestClosed = closedM15[closedM15.length - 1];

    const validation = await this.validate(input);

    let guardDirty = false;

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

    let retestAlertMessage: string | null = null;
    if (
      validation.decision === 'WAIT_RETEST' &&
      validation.retestPlan &&
      latestClosed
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

    if (!validation.signal || !latestClosed) {
      if (guardDirty) {
        this.persistGuardState();
      }
      return {
        validation,
        emittedSignal: null,
        blackoutAlertMessage,
        retestAlertMessage,
        suppressedReason:
          validation.decision === 'WAIT_RETEST'
            ? `WAIT RETEST zona ${validation.retestPlan?.zoneLow.toFixed(2)}-${validation.retestPlan?.zoneHigh.toFixed(2)}`
            : `Skor ${validation.confluenceScore.total}/100 belum memenuhi syarat entry`,
      };
    }

    if (this.lastEvaluatedCandleTimeMs === latestClosed.timeMs) {
      if (guardDirty) {
        this.persistGuardState();
      }
      return {
        validation,
        emittedSignal: null,
        blackoutAlertMessage,
        retestAlertMessage,
        suppressedReason: 'Candle M15 sudah pernah memicu sinyal (dedup)',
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
        suppressedReason: 'Masih dalam cooldown window sinyal',
      };
    }

    this.lastEvaluatedCandleTimeMs = latestClosed.timeMs;
    this.lastSignalEmittedAtMs = nowMs;
    this.persistGuardState();

    return {
      validation,
      emittedSignal: validation.signal,
      blackoutAlertMessage,
      retestAlertMessage,
    };
  }

  public resetState(): void {
    this.lastEvaluatedCandleTimeMs = null;
    this.lastSignalEmittedAtMs = null;
    this.lastNotifiedBlackoutId = null;
    this.lastNotifiedRetestCandleTimeMs = null;
    this.lastNotifiedRetestSide = null;
    this.lastNotifiedRetestAtMs = null;
    this.persistGuardState();
  }
}
