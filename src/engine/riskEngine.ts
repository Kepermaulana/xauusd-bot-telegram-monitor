import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { roundPrice } from '../providers/IMarketDataProvider.js';
import { calculateLotSize, XAUUSD_CONTRACT_SIZE_OZ } from './RiskCalculator.js';
import { SignalSide } from './TradeSignal.js';

export const MIN_REQUIRED_RRR = STRATEGY_CONFIG.risk.tier1MinRrr;

export interface RiskEngineInput {
  side: SignalSide;
  bid: number;
  ask: number;
  spreadPoints: number;
  maxSpreadPoints: number;
  atr14: number;
  supportLevel: number | null;
  resistanceLevel: number | null;
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  minRequiredRrr?: number;
  /** Optional explicit TP1 override or opposing structural target to enforce RRR */
  customTp1Price?: number;
  /** Optional explicit SL price override (e.g. breakout structure 1.0x ATR) */
  customSlPrice?: number;
  opposingSrPrice?: number | null;
}

export interface RiskValidationResult {
  passed: boolean;
  rejectReason?: string;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  slDistanceUsd: number;
  slPoints: number;
  rrr: number;
  rrrTp2: number;
  recommendedLot: number;
  riskUsd: number;
  contractSize: number;
  spreadPoints: number;
}

/**
 * Gate 4 Risk Engine (Hard Rule: RRR >= 1:2, Spread <= MAX_SPREAD_POINTS).
 * Calculates Stop Loss outside S/R zone with ATR(14)*0.5 buffer,
 * TP1 = 1:2, TP2 = 1:3, and 1% risk lot size (100 oz/lot).
 */
export function validateTradeRisk(input: RiskEngineInput): RiskValidationResult {
  const entry = roundPrice(input.side === 'BUY' ? input.ask : input.bid, 2);
  const atrBuffer = roundPrice(
    Math.max(
      STRATEGY_CONFIG.risk.slMinBufferUsd,
      input.atr14 * STRATEGY_CONFIG.risk.slAtrBufferMultiplier
    ),
    2
  );

  let stopLoss: number;
  if (input.customSlPrice !== undefined && Number.isFinite(input.customSlPrice)) {
    stopLoss = roundPrice(input.customSlPrice, 2);
  } else if (input.side === 'BUY') {
    if (input.supportLevel !== null && input.supportLevel < entry) {
      stopLoss = roundPrice(input.supportLevel - atrBuffer, 2);
    } else {
      stopLoss = roundPrice(
        entry -
          Math.max(
            input.atr14 * STRATEGY_CONFIG.risk.slFallbackAtrMultiplier,
            STRATEGY_CONFIG.risk.slFallbackMinUsd
          ),
        2
      );
    }
  } else {
    if (input.resistanceLevel !== null && input.resistanceLevel > entry) {
      stopLoss = roundPrice(input.resistanceLevel + atrBuffer, 2);
    } else {
      stopLoss = roundPrice(
        entry +
          Math.max(
            input.atr14 * STRATEGY_CONFIG.risk.slFallbackAtrMultiplier,
            STRATEGY_CONFIG.risk.slFallbackMinUsd
          ),
        2
      );
    }
  }

  const contractSize = input.contractSize ?? XAUUSD_CONTRACT_SIZE_OZ;
  const slDistanceUsd = roundPrice(Math.abs(entry - stopLoss), 2);
  if (slDistanceUsd <= 0) {
    return {
      passed: false,
      rejectReason: 'Jarak Stop Loss tidak valid (<= 0)',
      entry,
      stopLoss,
      takeProfit1: entry,
      takeProfit2: entry,
      slDistanceUsd: 0,
      slPoints: 0,
      rrr: 0,
      rrrTp2: 0,
      recommendedLot: 0,
      riskUsd: 0,
      contractSize,
      spreadPoints: input.spreadPoints,
    };
  }

  const requiredRrr = input.minRequiredRrr ?? MIN_REQUIRED_RRR;
  const defaultTp1 =
    input.side === 'BUY'
      ? roundPrice(entry + slDistanceUsd * requiredRrr, 2)
      : roundPrice(entry - slDistanceUsd * requiredRrr, 2);

  const takeProfit1 = input.customTp1Price !== undefined ? roundPrice(input.customTp1Price, 2) : defaultTp1;
  const takeProfit2 =
    input.side === 'BUY'
      ? roundPrice(entry + slDistanceUsd * STRATEGY_CONFIG.risk.tp2RrrMultiplier, 2)
      : roundPrice(entry - slDistanceUsd * STRATEGY_CONFIG.risk.tp2RrrMultiplier, 2);

  const tp1Distance =
    input.side === 'BUY' ? takeProfit1 - entry : entry - takeProfit1;
  let rrr = roundPrice(tp1Distance / slDistanceUsd, 2);

  // If an opposing major S/R wall blocks TP1 before requiredRrr, check structural RRR
  if (input.opposingSrPrice !== undefined && input.opposingSrPrice !== null) {
    const structuralReward =
      input.side === 'BUY'
        ? input.opposingSrPrice - entry
        : entry - input.opposingSrPrice;
    if (structuralReward > 0) {
      const structuralRrr = roundPrice(structuralReward / slDistanceUsd, 2);
      if (structuralRrr < requiredRrr) {
        rrr = structuralRrr;
      }
    } else if (structuralReward <= 0) {
      rrr = 0;
    }
  }

  const slPoints = input.pointSize > 0 ? Math.round(slDistanceUsd / input.pointSize) : 0;
  const lotCalc = calculateLotSize({
    equityUsd: input.equityUsd,
    riskPercent: input.riskPercent,
    slDistancePrice: slDistanceUsd,
    contractSize,
    minLot: input.minLot,
    maxLot: input.maxLot,
    lotStep: input.lotStep,
  });

  if (input.spreadPoints > input.maxSpreadPoints) {
    return {
      passed: false,
      rejectReason: `Spread terlalu lebar (${input.spreadPoints} > ${input.maxSpreadPoints} pts)`,
      entry,
      stopLoss,
      takeProfit1,
      takeProfit2,
      slDistanceUsd,
      slPoints,
      rrr,
      rrrTp2: 3.0,
      recommendedLot: lotCalc.recommendedLot,
      riskUsd: lotCalc.riskUsd,
      contractSize,
      spreadPoints: input.spreadPoints,
    };
  }

  if (rrr < requiredRrr) {
    return {
      passed: false,
      rejectReason: `Risk-to-Reward Ratio 1:${rrr.toFixed(2)} di bawah minimum wajib 1:${requiredRrr.toFixed(1)}`,
      entry,
      stopLoss,
      takeProfit1,
      takeProfit2,
      slDistanceUsd,
      slPoints,
      rrr,
      rrrTp2: 3.0,
      recommendedLot: lotCalc.recommendedLot,
      riskUsd: lotCalc.riskUsd,
      contractSize,
      spreadPoints: input.spreadPoints,
    };
  }

  return {
    passed: true,
    entry,
    stopLoss,
    takeProfit1,
    takeProfit2,
    slDistanceUsd,
    slPoints,
    rrr,
    rrrTp2: 3.0,
    recommendedLot: lotCalc.recommendedLot,
    riskUsd: lotCalc.riskUsd,
    contractSize,
    spreadPoints: input.spreadPoints,
  };
}
