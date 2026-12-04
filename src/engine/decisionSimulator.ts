import { DxyProvider } from '../providers/dxyProvider.js';
import { MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatWibTimestamp } from '../utils/time.js';
import { DecisionValidationResult } from './decisionValidator.js';
import { evaluateFundamental } from './fundamentalAnalyzer.js';
import { MacroContextStore } from './macroContextStore.js';
import { validateTradeRisk } from './riskEngine.js';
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
      isBlackout: false,
      activeBlackoutEvents: [],
      todaysHighImpactUsdEvents: [],
      source: 'injected',
    },
    risk,
    signal,
    isNewsBlackout: false,
    timestampWib,
  };
}
