import { DxyProvider } from '../providers/dxyProvider.js';
import { MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatWibTimestamp } from '../utils/time.js';
import { DecisionValidationResult } from './decisionValidator.js';
import { evaluateFundamental } from './fundamentalAnalyzer.js';
import { MacroContextStore } from './macroContextStore.js';
import { validateTradeRisk } from './riskEngine.js';
import { evaluateTradingSession } from './sessionFilter.js';
import { StrategyMode } from './strategyModeStore.js';
import { TradeSignal } from './TradeSignal.js';

/**
 * Creates a deterministic simulated 3-Stage Decision payload for `/signal test`.
 */
export async function createSimulated3StageDecision(params: {
  symbol: string;
  tick: MarketTick;
  atr14: number;
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  strategyMode?: StrategyMode;
  dxyProvider: DxyProvider;
  macroStore: MacroContextStore;
}): Promise<DecisionValidationResult> {
  const nowMs = Date.now();
  const timestampWib = formatWibTimestamp(nowMs);
  const dxy = await params.dxyProvider.getDxySnapshot();
  const macro = params.macroStore.getState();
  const fundamental = evaluateFundamental(dxy, macro);

  const atr = Math.max(params.atr14, 2.0);
  const support = roundPrice(params.tick.ask - atr * 0.8, 2);
  const resistance = roundPrice(params.tick.ask + atr * 4.5, 2);

  const risk = validateTradeRisk({
    side: 'BUY',
    bid: params.tick.bid,
    ask: params.tick.ask,
    spreadPoints: params.tick.spreadPoints,
    maxSpreadPoints: Math.max(params.tick.spreadPoints, 50),
    atr14: atr,
    supportLevel: support,
    resistanceLevel: resistance,
    equityUsd: params.equityUsd,
    riskPercent: params.riskPercent,
    pointSize: params.pointSize,
    contractSize: params.contractSize,
    minLot: params.minLot,
    maxLot: params.maxLot,
    lotStep: params.lotStep,
  });

  const signal: TradeSignal = {
    symbol: params.symbol,
    timeframe: 'M15',
    side: 'BUY',
    entry: risk.entry,
    stopLoss: risk.stopLoss,
    takeProfit1: risk.takeProfit1,
    takeProfit2: risk.takeProfit2,
    rrr: risk.rrr,
    recommendedLot: risk.recommendedLot,
    spread: params.tick.spreadPoints,
    reasons: [
      '[SIMULASI TEST] 🏆 TIER 1: SWING CONFLUENCE (RISK 1%)',
      'D1 & H4 UPTREND (HH/HL)',
      `Zona Support H4/H1 (${support}) + Bullish Engulfing`,
      'RSI(14) 44.2 (Zona pullback sehat)',
      ...fundamental.reasons,
    ],
    timestampWib,
    candleTimeMs: nowMs,
  };

  return {
    decision: 'BUY',
    decisionLabel: 'STRONG BUY',
    strategyMode: params.strategyMode ?? 'balanced',
    tier: 'TIER_1_SWING',
    isCounterTrendD1: false,
    effectiveRiskPercent: params.riskPercent,
    confluenceScore: {
      total: 92,
      trendAndMacroScore: 32,
      locationAndBosScore: 35,
      triggerAndRsiScore: 25,
    },
    retestPlan: null,
    tick: params.tick,
    gate1Calendar: {
      passed: true,
      title: '1. Kalender Ekonomi',
      detail: 'Aman (Simulasi /signal test)',
    },
    gate2TrendAndMacro: {
      passed: true,
      title: '2. Tren & Fundamental',
      detail: `D1 & H4 UPTREND | Skor Fundamental ${fundamental.score >= 0 ? '+' : ''}${fundamental.score}/3`,
    },
    gate3EntryPoint: {
      passed: true,
      title: '3. Konfirmasi M15/H1',
      detail: `Support ${support} + Bullish Engulfing + RSI(14) 44.2`,
    },
    gate4Risk: {
      passed: true,
      title: '4. Risk & Spread',
      detail: `Spread ${params.tick.spreadPoints} pts | RRR 1:${risk.rrr.toFixed(1)} | Lot ${risk.recommendedLot.toFixed(2)}`,
    },
    technical: {
      d1Structure: { trend: 'UPTREND', label: 'UPTREND (HH & HL)', swingHighs: [], swingLows: [] },
      h4Structure: { trend: 'UPTREND', label: 'UPTREND (HH & HL)', swingHighs: [], swingLows: [] },
      h1Structure: { trend: 'UPTREND', label: 'UPTREND (HH & HL)', swingHighs: [], swingLows: [] },
      overallStructure: 'UPTREND',
      sr: {
        supports: [support],
        resistances: [resistance],
        nearestSupport: support,
        nearestResistance: resistance,
        zoneTolerance: roundPrice(atr * 0.35, 2),
        isAtSupport: true,
        isAtResistance: false,
      },
      vwapContext: {
        vwap: roundPrice(params.tick.bid - 2.4, 2),
        distanceFromVwapUsd: 2.4,
        pricePosition: 'ABOVE',
        pdh: roundPrice(params.tick.bid + 15.0, 2),
        pdl: roundPrice(params.tick.bid - 12.0, 2),
        asianHigh: roundPrice(params.tick.bid + 6.0, 2),
        asianLow: roundPrice(params.tick.bid - 5.0, 2),
        candlesUsedForVwap: 24,
      },
      liquiditySweep: {
        confirmed: true,
        side: 'BUY',
        sweptLevel: support,
        penetrationUsd: roundPrice(atr * 0.3, 2),
        detail: `Bullish Liquidity Sweep di bawah ${support.toFixed(2)}`,
      },
      volatilityRegime: {
        atr14: atr,
        atrSma50: atr,
        ratio: 1.0,
        isDeadMarket: false,
        detail: 'Volatilitas sehat (1.00x)',
      },
      distanceToSupportUsd: roundPrice(params.tick.bid - support, 2),
      distanceToResistanceUsd: roundPrice(resistance - params.tick.bid, 2),
      atr14: atr,
      m15Rsi14: 44.2,
      h1Rsi14: 48.5,
      rsiBuyValid: true,
      rsiSellValid: false,
      bullishPattern: 'Bullish Engulfing',
      bearishPattern: null,
      m15Bos: { direction: null, brokenLevel: null, detail: 'Belum ada BoS M15' },
      impulse: {
        side: null,
        swingHigh: resistance,
        swingLow: support,
        displacementUsd: 0,
        atrMultiple: 0,
        isSharpRejection: false,
        detail: 'Normal',
      },
      candidateSide: 'BUY',
      tier2Direction: null,
      tier2Reasons: [],
      passed: true,
      summary: `Support ${support} + Bullish Engulfing + RSI 44.2`,
      reasons: ['D1 & H4 UPTREND (HH/HL)', `Area Support (${support})`, 'Bullish Engulfing', 'RSI(14) 44.2'],
      failedReasons: [],
    },
    fundamental,
    calendar: {
      status: 'AMAN',
      phase: 'CLEAR',
      isPreNewsPositioning: false,
      isPreNewsCutoff: false,
      isBlackout: false,
      isPostNewsWindow: false,
      isTier2PostReleaseSpreadGuard: false,
      activePreNewsPositioningEvents: [],
      activePreNewsCutoffEvents: [],
      activeBlackoutEvents: [],
      activePostNewsEvents: [],
      activeTier2PostReleaseEvents: [],
      nextHighImpactEvent: null,
      evaluatedAtMs: nowMs,
      todaysHighImpactUsdEvents: [],
      weeklyUsdEvents: [],
      upcomingWeekEvents: [],
      source: 'injected',
    },
    session: evaluateTradingSession(nowMs),
    tickMicrostructure: {
      sampleCount: 30,
      ticksLast60s: 14,
      ticksPerMinute60s: 14,
      baselineTicksPerMinute: 10,
      velocityRatio: 1.4,
      velocityLabel: 'Aktif',
      netTickPressure: 0.35,
      pressureLabel: 'Bullish',
      currentSpreadPoints: params.tick.spreadPoints,
      medianSpreadPoints: params.tick.spreadPoints,
      isSpreadAnomaly: false,
      spreadAnomalyReason: null,
    },
    vwapEvaluation: {
      bonusPoints: 4,
      penaltyPoints: 0,
      blockedByOpposingDayLevel: false,
      reason: 'Lokasi BUY optimal: Above VWAP',
    },
    overextension: {
      isOverextended: false,
      blockedSide: null,
      h1Atr14: roundPrice(atr * 2, 2),
      vwapAtrDistance: 0.4,
      sessionOpenPrice: roundPrice(params.tick.bid - 2.0, 2),
      sessionOpenAtrDistance: 0.3,
      maxDirectionalAtr: 0.4,
      banner: null,
    },
    earlyImpulse: {
      triggered: false,
      side: null,
      timeframe: 'M15',
      breakoutBar: null,
      brokenLevel: null,
      brokenLevelLabel: null,
      hadCompression: false,
      hadOpposingSweep: false,
      bodyEfficiency: 0,
      atrMultiple: 0,
      tfAtr14: atr,
      suggestedSlPrice: null,
      reasons: [],
      failedReasons: [],
    },
    preNews: {
      activeWindow: false,
      triggered: false,
      side: null,
      eventId: null,
      eventTitle: null,
      eventTimeMs: null,
      eventTimeWib: null,
      confirmationType: null,
      candlePattern: null,
      vwapPrice: roundPrice(params.tick.bid - 2.4, 2),
      spreadOk: true,
      suggestedSupportLevel: support,
      suggestedResistanceLevel: resistance,
      reasons: [],
      rejectReason: null,
    },
    postNews: {
      activeWindow: false,
      triggered: false,
      side: null,
      eventTitle: null,
      eventTimeWib: null,
      breakoutBar: null,
      bodyEfficiency: 0,
      brokenLevel: null,
      h1Atr14: roundPrice(atr * 2, 2),
      extensionAtr: 0,
      isOverextended: false,
      overextendedBanner: null,
      spreadOk: true,
      m5Atr14: atr,
      suggestedSlPrice: null,
      reasons: [],
      rejectReason: null,
    },
    risk,
    signal,
    isNewsBlackout: false,
    timestampWib,
  };
}
