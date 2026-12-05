import { roundPrice } from '../providers/IMarketDataProvider.js';
import { SignalSide } from './TradeSignal.js';

export const XAUUSD_CONTRACT_SIZE_OZ = 100;

export interface LotCalculationInput {
  equityUsd: number;
  riskPercent: number;
  slDistancePrice: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}

export interface LotCalculationResult {
  riskUsd: number;
  slDistancePrice: number;
  recommendedLot: number;
  minLotClamped?: boolean;
  actualRiskUsd?: number;
  actualRiskPercent?: number;
}

export interface TradePlanInput {
  side: SignalSide;
  entry: number;
  atr: number;
  swingPrice?: number | null;
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  digits?: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}

export interface TradePlanResult {
  entry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  slDistancePrice: number;
  slPoints: number;
  rrr: number;
  rrrTp2: number;
  recommendedLot: number;
  riskUsd: number;
  minLotClamped?: boolean;
  actualRiskUsd?: number;
  actualRiskPercent?: number;
}

/**
 * Calculates XAU/USD recommended lot size.
 * Contract size = 100 oz per 1.00 lot ($1 price move = $100 per 1.00 lot).
 */
export function calculateLotSize(input: LotCalculationInput): LotCalculationResult {
  const contractSize = input.contractSize ?? XAUUSD_CONTRACT_SIZE_OZ;
  const minLot = input.minLot ?? 0.01;
  const maxLot = input.maxLot ?? 50;
  const lotStep = input.lotStep ?? 0.01;

  if (input.equityUsd <= 0 || input.riskPercent <= 0 || input.slDistancePrice <= 0) {
    return {
      riskUsd: 0,
      slDistancePrice: Math.max(0, input.slDistancePrice),
      recommendedLot: 0,
    };
  }

  const riskUsd = roundPrice(input.equityUsd * (input.riskPercent / 100), 2);
  const rawLot = riskUsd / (input.slDistancePrice * contractSize);
  const stepDecimals =
    lotStep > 0 ? Math.max(2, Math.min(4, Math.round(-Math.log10(lotStep)))) : 2;
  const steppedLot = Math.floor((rawLot + 1e-12) / lotStep) * lotStep;
  const minLotClamped = rawLot + 1e-12 < minLot;
  const clampedLot = Math.min(maxLot, Math.max(minLot, roundPrice(steppedLot, stepDecimals)));
  const actualRiskUsd = roundPrice(clampedLot * input.slDistancePrice * contractSize, 2);
  const actualRiskPercent =
    input.equityUsd > 0 ? roundPrice((actualRiskUsd / input.equityUsd) * 100, 2) : 0;

  return {
    riskUsd,
    slDistancePrice: roundPrice(input.slDistancePrice, 3),
    recommendedLot: clampedLot,
    minLotClamped,
    actualRiskUsd,
    actualRiskPercent,
  };
}

/**
 * Builds Stop Loss (max(ATR*1.5, SwingDistance)), TP1 (1:1.5), TP2 (1:2.5), and Lot Size.
 */
export function calculateTradePlan(input: TradePlanInput): TradePlanResult {
  const digits = input.digits ?? 2;
  const atrStop = input.atr * 1.5;

  let swingDistance = 0;
  if (input.swingPrice !== undefined && input.swingPrice !== null) {
    if (input.side === 'BUY' && input.swingPrice < input.entry) {
      swingDistance = input.entry - input.swingPrice;
    } else if (input.side === 'SELL' && input.swingPrice > input.entry) {
      swingDistance = input.swingPrice - input.entry;
    }
  }

  const slDistancePrice = roundPrice(Math.max(atrStop, swingDistance), digits);
  const stopLoss =
    input.side === 'BUY'
      ? roundPrice(input.entry - slDistancePrice, digits)
      : roundPrice(input.entry + slDistancePrice, digits);

  const rrr = 1.5;
  const rrrTp2 = 2.5;

  const takeProfit1 =
    input.side === 'BUY'
      ? roundPrice(input.entry + slDistancePrice * rrr, digits)
      : roundPrice(input.entry - slDistancePrice * rrr, digits);

  const takeProfit2 =
    input.side === 'BUY'
      ? roundPrice(input.entry + slDistancePrice * rrrTp2, digits)
      : roundPrice(input.entry - slDistancePrice * rrrTp2, digits);

  const lotCalc = calculateLotSize({
    equityUsd: input.equityUsd,
    riskPercent: input.riskPercent,
    slDistancePrice,
    contractSize: input.contractSize,
    minLot: input.minLot,
    maxLot: input.maxLot,
    lotStep: input.lotStep,
  });

  const slPoints = input.pointSize > 0 ? Math.round(slDistancePrice / input.pointSize) : 0;

  return {
    entry: roundPrice(input.entry, digits),
    stopLoss,
    takeProfit1,
    takeProfit2,
    slDistancePrice,
    slPoints,
    rrr,
    rrrTp2,
    recommendedLot: lotCalc.recommendedLot,
    riskUsd: lotCalc.riskUsd,
    minLotClamped: lotCalc.minLotClamped,
    actualRiskUsd: lotCalc.actualRiskUsd,
    actualRiskPercent: lotCalc.actualRiskPercent,
  };
}
