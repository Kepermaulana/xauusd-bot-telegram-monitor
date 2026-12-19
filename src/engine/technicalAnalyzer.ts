import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  calculateATR,
  calculateRSI,
  describeBearishPattern,
  describeBullishPattern,
  detectPriceAction,
  getLatestDefined,
} from '../indicators/technical.js';
import { detectH4H1SupportResistance, SRDetectionResult } from '../indicators/srDetector.js';
import {
  computeIntradayVwapContext,
  IntradayVwapContext,
} from '../indicators/vwapCalculator.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  roundPrice,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { SignalSide } from './TradeSignal.js';

export type StructureTrend = 'UPTREND' | 'DOWNTREND' | 'SIDEWAYS';
export type OverallStructureStatus = 'UPTREND' | 'DOWNTREND' | 'STRUCTURE_UNCLEAR';

export interface SwingPoint {
  index: number;
  timeMs: number;
  price: number;
}

export interface MarketStructureResult {
  trend: StructureTrend;
  label: string;
  swingHighs: SwingPoint[];
  swingLows: SwingPoint[];
}

export interface BreakOfStructureResult {
  direction: SignalSide | null;
  brokenLevel: number | null;
  detail: string;
}

export interface ImpulseDisplacementResult {
  side: SignalSide | null;
  swingHigh: number;
  swingLow: number;
  displacementUsd: number;
  atrMultiple: number;
  isSharpRejection: boolean;
  detail: string;
}

export interface LiquiditySweepResult {
  confirmed: boolean;
  side: SignalSide | null;
  sweptLevel: number | null;
  penetrationUsd: number;
  detail: string;
}

export interface VolatilityRegimeResult {
  atr14: number;
  atrSma50: number | null;
  ratio: number | null;
  isDeadMarket: boolean;
  detail: string;
}

export interface TechnicalAnalysisResult {
  d1Structure: MarketStructureResult;
  h4Structure: MarketStructureResult;
  h1Structure: MarketStructureResult;
  overallStructure: OverallStructureStatus;
  sr: SRDetectionResult;
  vwapContext: IntradayVwapContext;
  liquiditySweep: LiquiditySweepResult;
  volatilityRegime: VolatilityRegimeResult;
  distanceToSupportUsd: number | null;
  distanceToResistanceUsd: number | null;
  atr14: number;
  m15Rsi14: number;
  h1Rsi14: number;
  rsiBuyValid: boolean;
  rsiSellValid: boolean;
  bullishPattern: string | null;
  bearishPattern: string | null;
  m15Bos: BreakOfStructureResult;
  impulse: ImpulseDisplacementResult;
  candidateSide: SignalSide | null;
  tier2Direction: SignalSide | null;
  tier2Reasons: string[];
  passed: boolean;
  summary: string;
  reasons: string[];
  failedReasons: string[];
}

/**
 * Detects swing highs and swing lows using fractal pivots on closed candles.
 */
export function detectSwingPoints(
  candles: Candle[],
  leftBars = 2,
  rightBars = 2
): { swingHighs: SwingPoint[]; swingLows: SwingPoint[] } {
  const swingHighs: SwingPoint[] = [];
  const swingLows: SwingPoint[] = [];

  if (candles.length < leftBars + rightBars + 1) {
    return { swingHighs, swingLows };
  }

  for (let i = leftBars; i < candles.length - rightBars; i++) {
    const current = candles[i];
    let isHigh = true;
    let isLow = true;

    for (let offset = 1; offset <= leftBars; offset++) {
      if (candles[i - offset].high >= current.high) isHigh = false;
      if (candles[i - offset].low <= current.low) isLow = false;
    }
    for (let offset = 1; offset <= rightBars; offset++) {
      if (candles[i + offset].high > current.high) isHigh = false;
      if (candles[i + offset].low < current.low) isLow = false;
    }

    if (isHigh) {
      swingHighs.push({ index: i, timeMs: current.timeMs, price: roundPrice(current.high, 2) });
    }
    if (isLow) {
      swingLows.push({ index: i, timeMs: current.timeMs, price: roundPrice(current.low, 2) });
    }
  }

  return { swingHighs, swingLows };
}

/**
 * Classifies market structure from consecutive Swing Highs & Swing Lows (HH/HL vs LH/LL).
 */
export function classifyMarketStructure(candles: Candle[]): MarketStructureResult {
  const { swingHighs, swingLows } = detectSwingPoints(candles, 2, 2);

  if (swingHighs.length < 2 || swingLows.length < 2) {
    return {
      trend: 'SIDEWAYS',
      label: 'SIDEWAYS (Swing belum cukup)',
      swingHighs,
      swingLows,
    };
  }

  const prevHigh = swingHighs[swingHighs.length - 2];
  const lastHigh = swingHighs[swingHighs.length - 1];
  const prevLow = swingLows[swingLows.length - 2];
  const lastLow = swingLows[swingLows.length - 1];

  if (lastHigh.price > prevHigh.price && lastLow.price > prevLow.price) {
    return {
      trend: 'UPTREND',
      label: `UPTREND (HH ${lastHigh.price} > ${prevHigh.price} & HL ${lastLow.price} > ${prevLow.price})`,
      swingHighs,
      swingLows,
    };
  }

  if (lastHigh.price < prevHigh.price && lastLow.price < prevLow.price) {
    return {
      trend: 'DOWNTREND',
      label: `DOWNTREND (LH ${lastHigh.price} < ${prevHigh.price} & LL ${lastLow.price} < ${prevLow.price})`,
      swingHighs,
      swingLows,
    };
  }

  return {
    trend: 'SIDEWAYS',
    label: 'SIDEWAYS (Struktur campuran / konsolidasi)',
    swingHighs,
    swingLows,
  };
}

export function isRsiValidForBuy(currRsi: number, prevRsi: number | null): boolean {
  const { buyMax, buyHealthyMin, buyHealthyMax, buyOversoldExitMax } = STRATEGY_CONFIG.rsiFilter;
  if (currRsi > buyMax) {
    return false;
  }
  const exitingOversold =
    currRsi < buyHealthyMin ||
    (prevRsi !== null && prevRsi < buyHealthyMin && currRsi <= buyOversoldExitMax);
  const healthyPullback = currRsi >= buyHealthyMin && currRsi <= buyHealthyMax;
  return exitingOversold || healthyPullback;
}

export function isRsiValidForSell(currRsi: number, prevRsi: number | null): boolean {
  const { sellMin, sellHealthyMin, sellHealthyMax, sellOverboughtExitMin } =
    STRATEGY_CONFIG.rsiFilter;
  if (currRsi < sellMin) {
    return false;
  }
  const exitingOverbought =
    currRsi > sellHealthyMax ||
    (prevRsi !== null && prevRsi > sellHealthyMax && currRsi >= sellOverboughtExitMin);
  const healthyPullback = currRsi >= sellHealthyMin && currRsi <= sellHealthyMax;
  return exitingOverbought || healthyPullback;
}

export function detectBreakOfStructure(
  closedCandles: Candle[],
  tfLabel = 'M15',
  options?: { requireFreshCross?: boolean }
): BreakOfStructureResult {
  if (closedCandles.length < 10) {
    return { direction: null, brokenLevel: null, detail: `Belum ada BoS ${tfLabel}` };
  }

  const requireFreshCross = options?.requireFreshCross ?? false;
  const lastClosed = closedCandles[closedCandles.length - 1];
  const prevClosed = closedCandles[closedCandles.length - 2];
  const prior = closedCandles.slice(0, -1);
  const { swingHighs, swingLows } = detectSwingPoints(prior, 2, 2);

  const recentLow = swingLows[swingLows.length - 1];
  const recentHigh = swingHighs[swingHighs.length - 1];

  if (
    recentLow &&
    lastClosed.close < recentLow.price &&
    (!requireFreshCross || prevClosed.close >= recentLow.price)
  ) {
    return {
      direction: 'SELL',
      brokenLevel: recentLow.price,
      detail: `BoS Bearish ${tfLabel} (close ${lastClosed.close.toFixed(2)} < swing low ${recentLow.price.toFixed(2)})`,
    };
  }

  if (
    recentHigh &&
    lastClosed.close > recentHigh.price &&
    (!requireFreshCross || prevClosed.close <= recentHigh.price)
  ) {
    return {
      direction: 'BUY',
      brokenLevel: recentHigh.price,
      detail: `BoS Bullish ${tfLabel} (close ${lastClosed.close.toFixed(2)} > swing high ${recentHigh.price.toFixed(2)})`,
    };
  }

  return { direction: null, brokenLevel: null, detail: `Belum ada Break of Structure ${tfLabel}` };
}

function detectImpulseDisplacement(
  closedM15: Candle[],
  currentPrice: number,
  atr14: number
): ImpulseDisplacementResult {
  const window = closedM15.slice(-STRATEGY_CONFIG.impulse.lookbackBars);
  if (window.length < 3 || atr14 <= 0) {
    return {
      side: null,
      swingHigh: roundPrice(currentPrice, 2),
      swingLow: roundPrice(currentPrice, 2),
      displacementUsd: 0,
      atrMultiple: 0,
      isSharpRejection: false,
      detail: 'Normal (belum ada impulse tajam)',
    };
  }

  let swingHigh = -Infinity;
  let highIdx = 0;
  let swingLow = Infinity;
  let lowIdx = 0;

  for (let i = 0; i < window.length; i++) {
    if (window[i].high >= swingHigh) {
      swingHigh = window[i].high;
      highIdx = i;
    }
    if (window[i].low <= swingLow) {
      swingLow = window[i].low;
      lowIdx = i;
    }
  }

  // Measure bearish drop after the peak (includes active retests below swingHigh)
  let lowestAfterHigh = currentPrice;
  for (let i = highIdx; i < window.length; i++) {
    if (window[i].low < lowestAfterHigh) {
      lowestAfterHigh = window[i].low;
    }
  }

  // Measure bullish rally after the trough (includes active retests above swingLow)
  let highestAfterLow = currentPrice;
  for (let i = lowIdx; i < window.length; i++) {
    if (window[i].high > highestAfterLow) {
      highestAfterLow = window[i].high;
    }
  }

  const dropAfterHigh = roundPrice(Math.max(0, swingHigh - lowestAfterHigh), 2);
  const riseAfterLow = roundPrice(Math.max(0, highestAfterLow - swingLow), 2);
  const threshold = atr14 * STRATEGY_CONFIG.impulse.atrMultiplier;

  if (
    dropAfterHigh >= threshold &&
    currentPrice < swingHigh &&
    (highIdx >= lowIdx || dropAfterHigh >= riseAfterLow)
  ) {
    const atrMultiple = roundPrice(dropAfterHigh / atr14, 2);
    return {
      side: 'SELL',
      swingHigh: roundPrice(swingHigh, 2),
      swingLow: roundPrice(lowestAfterHigh, 2),
      displacementUsd: dropAfterHigh,
      atrMultiple,
      isSharpRejection: true,
      detail: `Sharp Rejection SELL (-$${dropAfterHigh.toFixed(2)} / ${atrMultiple.toFixed(2)}x ATR dari ${swingHigh.toFixed(2)} ke ${lowestAfterHigh.toFixed(2)})`,
    };
  }

  if (
    riseAfterLow >= threshold &&
    currentPrice > swingLow &&
    (lowIdx >= highIdx || riseAfterLow > dropAfterHigh)
  ) {
    const atrMultiple = roundPrice(riseAfterLow / atr14, 2);
    return {
      side: 'BUY',
      swingHigh: roundPrice(highestAfterLow, 2),
      swingLow: roundPrice(swingLow, 2),
      displacementUsd: riseAfterLow,
      atrMultiple,
      isSharpRejection: true,
      detail: `Sharp Impulse BUY (+$${riseAfterLow.toFixed(2)} / ${atrMultiple.toFixed(2)}x ATR dari ${swingLow.toFixed(2)} ke ${highestAfterLow.toFixed(2)})`,
    };
  }

  return {
    side: null,
    swingHigh: roundPrice(swingHigh, 2),
    swingLow: roundPrice(swingLow, 2),
    displacementUsd: roundPrice(Math.max(dropAfterHigh, riseAfterLow), 2),
    atrMultiple: roundPrice(Math.max(dropAfterHigh, riseAfterLow) / atr14, 2),
    isSharpRejection: false,
    detail: 'Normal (tidak ada displacement > 1.2x ATR)',
  };
}

/**
 * Evaluates whether ATR(14) M15 has fallen below 0.70 * SMA(ATR(14), 50) (dead/low-liquidity market).
 */
export function evaluateVolatilityRegime(
  atrSeries: (number | null)[],
  currentAtr14: number
): VolatilityRegimeResult {
  const period = STRATEGY_CONFIG.conviction.volatilityRegimeAtrSmaPeriod;
  const minRatio = STRATEGY_CONFIG.conviction.minAtrRegimeRatio;
  const valid = atrSeries.filter((v): v is number => v !== null && Number.isFinite(v));

  if (valid.length < period) {
    return {
      atr14: currentAtr14,
      atrSma50: null,
      ratio: null,
      isDeadMarket: false,
      detail: 'Normal (histori ATR < 50 bar)',
    };
  }

  const recent = valid.slice(-period);
  const atrSma50 = roundPrice(recent.reduce((sum, v) => sum + v, 0) / recent.length, 2);
  const ratio = atrSma50 > 0 ? roundPrice(currentAtr14 / atrSma50, 2) : 1;
  const isDeadMarket = atrSma50 > 0 && currentAtr14 < minRatio * atrSma50;

  return {
    atr14: currentAtr14,
    atrSma50,
    ratio,
    isDeadMarket,
    detail: isDeadMarket
      ? `Pasar terlalu sepi: ATR(14) $${currentAtr14.toFixed(2)} < ${minRatio}x SMA50 ATR ($${atrSma50.toFixed(2)})`
      : `Volatilitas sehat (ATR/SMA50 = ${ratio.toFixed(2)}x)`,
  };
}

/**
 * Validates candle conviction ratios:
 * - Impulsive patterns (Engulfing / Marubozu): body / range >= 0.55
 * - Reversal pin bars (Hammer / Shooting Star / Pin Bar): dominant wick / range >= 0.60
 */
export function evaluateCandleConviction(
  prev: Candle | null,
  current: Candle | null
): { bullishPattern: string | null; bearishPattern: string | null } {
  if (!prev || !current) {
    return { bullishPattern: null, bearishPattern: null };
  }

  const range = current.high - current.low;
  if (range <= 0) {
    return { bullishPattern: null, bearishPattern: null };
  }

  const body = Math.abs(current.close - current.open);
  const bodyRatio = body / range;
  const bodyLow = Math.min(current.open, current.close);
  const bodyHigh = Math.max(current.open, current.close);
  const upperWickRatio = (current.high - bodyHigh) / range;
  const lowerWickRatio = (bodyLow - current.low) / range;

  const pa = detectPriceAction(prev, current);
  const minBody = STRATEGY_CONFIG.conviction.minImpulsiveBodyRatio;
  const minWick = STRATEGY_CONFIG.conviction.minPinBarDominantWickRatio;

  const isBullMarubozu =
    current.close > current.open && bodyRatio >= 0.7 && upperWickRatio <= 0.15 && lowerWickRatio <= 0.15;
  const isBearMarubozu =
    current.close < current.open && bodyRatio >= 0.7 && upperWickRatio <= 0.15 && lowerWickRatio <= 0.15;

  let bullishPattern: string | null = null;
  if (pa.bullishEngulfing && bodyRatio >= minBody) {
    bullishPattern = describeBullishPattern(pa);
  } else if ((pa.hammer || pa.bullishPinBar) && lowerWickRatio >= minWick) {
    bullishPattern = describeBullishPattern(pa);
  } else if (isBullMarubozu && bodyRatio >= minBody) {
    bullishPattern = 'Bullish Marubozu';
  }

  let bearishPattern: string | null = null;
  if (pa.bearishEngulfing && bodyRatio >= minBody) {
    bearishPattern = describeBearishPattern(pa);
  } else if ((pa.shootingStar || pa.bearishPinBar) && upperWickRatio >= minWick) {
    bearishPattern = describeBearishPattern(pa);
  } else if (isBearMarubozu && bodyRatio >= minBody) {
    bearishPattern = 'Bearish Marubozu';
  }

  return { bullishPattern, bearishPattern };
}

/**
 * Detects institutional stop-hunt / Liquidity Sweep against key Support/Resistance, PDH/PDL,
 * or Asian Session High/Low levels within 0.15 - 0.65 * ATR(14) penetration.
 */
export function detectLiquiditySweep(params: {
  candles: Candle[];
  atr14: number;
  supportLevels: number[];
  resistanceLevels: number[];
  lookbackBars?: number;
}): LiquiditySweepResult {
  const { candles, atr14, supportLevels, resistanceLevels } = params;
  const empty: LiquiditySweepResult = {
    confirmed: false,
    side: null,
    sweptLevel: null,
    penetrationUsd: 0,
    detail: 'Belum ada Liquidity Sweep',
  };

  if (candles.length === 0 || atr14 <= 0) {
    return empty;
  }

  const minPen = atr14 * STRATEGY_CONFIG.liquiditySweep.minSweepAtrMultiplier;
  const maxPen = atr14 * STRATEGY_CONFIG.liquiditySweep.maxSweepAtrMultiplier;
  const probeCount = Math.max(1, Math.min(candles.length, params.lookbackBars ?? 2));
  const startIndex = candles.length - probeCount;
  const priorCloseTol = atr14 * 0.05;

  for (let i = candles.length - 1; i >= startIndex; i--) {
    const c = candles[i];
    const prevBar = i > 0 ? candles[i - 1] : null;
    for (const lvl of supportLevels) {
      const penetration = lvl - c.low;
      const priorHeldAbove =
        prevBar === null || (prevBar.close >= lvl - priorCloseTol && lvl - prevBar.low <= maxPen);
      const validOpenOrigin = c.open >= lvl - minPen;
      const sweepDirectionCandleOk = c.close >= c.open - atr14 * 0.25;
      if (
        penetration >= minPen &&
        penetration <= maxPen &&
        c.close > lvl &&
        priorHeldAbove &&
        validOpenOrigin &&
        sweepDirectionCandleOk
      ) {
        let heldAbove = true;
        for (let j = i + 1; j < candles.length; j++) {
          if (candles[j].close <= lvl || lvl - candles[j].low > maxPen) {
            heldAbove = false;
            break;
          }
        }
        if (heldAbove) {
          const penUsd = roundPrice(penetration, 2);
          return {
            confirmed: true,
            side: 'BUY',
            sweptLevel: lvl,
            penetrationUsd: penUsd,
            detail: `Bullish Liquidity Sweep di bawah ${lvl.toFixed(2)} (-$${penUsd.toFixed(2)}) & tutup kembali di atas level`,
          };
        }
      }
    }

    for (const lvl of resistanceLevels) {
      const penetration = c.high - lvl;
      const priorHeldBelow =
        prevBar === null || (prevBar.close <= lvl + priorCloseTol && prevBar.high - lvl <= maxPen);
      const validOpenOrigin = c.open <= lvl + minPen;
      const sweepDirectionCandleOk = c.close <= c.open + atr14 * 0.25;
      if (
        penetration >= minPen &&
        penetration <= maxPen &&
        c.close < lvl &&
        priorHeldBelow &&
        validOpenOrigin &&
        sweepDirectionCandleOk
      ) {
        let heldBelow = true;
        for (let j = i + 1; j < candles.length; j++) {
          if (candles[j].close >= lvl || candles[j].high - lvl > maxPen) {
            heldBelow = false;
            break;
          }
        }
        if (heldBelow) {
          const penUsd = roundPrice(penetration, 2);
          return {
            confirmed: true,
            side: 'SELL',
            sweptLevel: lvl,
            penetrationUsd: penUsd,
            detail: `Bearish Liquidity Sweep di atas ${lvl.toFixed(2)} (+$${penUsd.toFixed(2)}) & tutup kembali di bawah level`,
          };
        }
      }
    }
  }

  return empty;
}

/**
 * Runs Stage 1 Technical Analysis strictly on closed candles (anti-repainting),
 * supporting both Tier 1 Swing (D1+H4) and Tier 2 Intraday Momentum (H4+H1 / BoS / Impulse).
 */
export function analyzeTechnicalStage(params: {
  d1Candles: Candle[];
  h4Candles: Candle[];
  h1Candles: Candle[];
  m15Candles: Candle[];
  currentPrice: number;
  nowMs?: number;
  digits?: number;
}): TechnicalAnalysisResult {
  const closedD1 = getClosedCandlesForTimeframe(params.d1Candles, TIMEFRAME_MS.D1, params.nowMs);
  const closedH4 = getClosedCandlesForTimeframe(params.h4Candles, TIMEFRAME_MS.H4, params.nowMs);
  const closedH1 = getClosedCandlesForTimeframe(params.h1Candles, TIMEFRAME_MS.H1, params.nowMs);
  const closedM15 = getClosedCandlesForTimeframe(
    params.m15Candles,
    TIMEFRAME_MS.M15,
    params.nowMs
  );

  const d1Structure = classifyMarketStructure(closedD1);
  const h4Structure = classifyMarketStructure(closedH4);
  const h1Structure = classifyMarketStructure(closedH1);

  let overallStructure: OverallStructureStatus = 'STRUCTURE_UNCLEAR';
  if (d1Structure.trend === 'UPTREND' && h4Structure.trend === 'UPTREND') {
    overallStructure = 'UPTREND';
  } else if (d1Structure.trend === 'DOWNTREND' && h4Structure.trend === 'DOWNTREND') {
    overallStructure = 'DOWNTREND';
  }

  const m15AtrSeries = calculateATR(closedM15, 14);
  const h1AtrSeries = calculateATR(closedH1, 14);
  const atr14 = roundPrice(
    getLatestDefined(m15AtrSeries) ?? getLatestDefined(h1AtrSeries) ?? 2.0,
    2
  );
  const volatilityRegime = evaluateVolatilityRegime(m15AtrSeries, atr14);

  const m15Last = closedM15[closedM15.length - 1] ?? null;
  const m15Prev = closedM15[closedM15.length - 2] ?? null;
  const h1Last = closedH1[closedH1.length - 1] ?? null;
  const h1Prev = closedH1[closedH1.length - 2] ?? null;

  const sr = detectH4H1SupportResistance({
    h4Candles: closedH4,
    h1Candles: closedH1,
    referencePrice: params.currentPrice,
    atr14,
    probeCandle: m15Last,
  });

  const vwapContext = computeIntradayVwapContext({
    m15Candles: params.m15Candles,
    d1Candles: params.d1Candles,
    currentPrice: params.currentPrice,
    nowMs: params.nowMs,
    digits: params.digits,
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
  const liquiditySweep = detectLiquiditySweep({
    candles: closedM15.slice(-2),
    atr14,
    supportLevels: sweepSupports,
    resistanceLevels: sweepResistances,
  });

  const distanceToSupportUsd =
    sr.nearestSupport !== null ? roundPrice(params.currentPrice - sr.nearestSupport, 2) : null;
  const distanceToResistanceUsd =
    sr.nearestResistance !== null
      ? roundPrice(sr.nearestResistance - params.currentPrice, 2)
      : null;

  const m15RsiSeries = calculateRSI(
    closedM15.map((c) => c.close),
    14
  );
  const h1RsiSeries = calculateRSI(
    closedH1.map((c) => c.close),
    14
  );

  const m15Rsi14 = roundPrice(getLatestDefined(m15RsiSeries) ?? 50, 1);
  const prevM15Rsi =
    m15RsiSeries.length >= 2 ? m15RsiSeries[m15RsiSeries.length - 2] : null;
  const h1Rsi14 = roundPrice(getLatestDefined(h1RsiSeries) ?? 50, 1);

  const m15Conviction = evaluateCandleConviction(m15Prev, m15Last);
  const h1Conviction = evaluateCandleConviction(h1Prev, h1Last);

  const bullishPattern = m15Conviction.bullishPattern ?? h1Conviction.bullishPattern;
  const bearishPattern = m15Conviction.bearishPattern ?? h1Conviction.bearishPattern;

  const rsiBuyValid = isRsiValidForBuy(m15Rsi14, prevM15Rsi);
  const rsiSellValid = isRsiValidForSell(m15Rsi14, prevM15Rsi);

  const m15Bos = detectBreakOfStructure(closedM15);
  const impulse = detectImpulseDisplacement(closedM15, params.currentPrice, atr14);

  const reasons: string[] = [];
  const failedReasons: string[] = [];
  let candidateSide: SignalSide | null = null;

  if (overallStructure === 'STRUCTURE_UNCLEAR') {
    failedReasons.push(
      `STRUCTURE_UNCLEAR: D1 (${d1Structure.trend}) & H4 (${h4Structure.trend}) belum searah`
    );
  } else if (overallStructure === 'UPTREND') {
    reasons.push('D1 & H4 UPTREND (HH/HL)');
    if (!sr.isAtSupport) {
      failedReasons.push(
        `Harga belum di zona Support (${sr.nearestSupport ?? 'N/A'} ± $${sr.zoneTolerance})`
      );
    } else {
      reasons.push(`Area Support H4/H1 (${sr.nearestSupport})`);
    }
    if (!bullishPattern) {
      failedReasons.push('Belum ada pola Bullish Engulfing / Hammer pada closed candle M15/H1');
    } else {
      reasons.push(`Pola ${bullishPattern}`);
    }
    if (!rsiBuyValid) {
      failedReasons.push(
        `RSI(14) M15 (${m15Rsi14}) tidak valid untuk BUY (Overbought >70 atau di luar zona 35-55)`
      );
    } else {
      reasons.push(`RSI(14) ${m15Rsi14} valid BUY`);
    }

    if (!volatilityRegime.isDeadMarket && sr.isAtSupport && bullishPattern && rsiBuyValid) {
      candidateSide = 'BUY';
    }
  } else if (overallStructure === 'DOWNTREND') {
    reasons.push('D1 & H4 DOWNTREND (LH/LL)');
    if (!sr.isAtResistance) {
      failedReasons.push(
        `Harga belum di zona Resistance (${sr.nearestResistance ?? 'N/A'} ± $${sr.zoneTolerance})`
      );
    } else {
      reasons.push(`Area Resistance H4/H1 (${sr.nearestResistance})`);
    }
    if (!bearishPattern) {
      failedReasons.push(
        'Belum ada pola Shooting Star / Bearish Engulfing pada closed candle M15/H1'
      );
    } else {
      reasons.push(`Pola ${bearishPattern}`);
    }
    if (!rsiSellValid) {
      failedReasons.push(
        `RSI(14) M15 (${m15Rsi14}) tidak valid untuk SELL (Oversold <30 atau di luar zona 45-65)`
      );
    } else {
      reasons.push(`RSI(14) ${m15Rsi14} valid SELL`);
    }

    if (!volatilityRegime.isDeadMarket && sr.isAtResistance && bearishPattern && rsiSellValid) {
      candidateSide = 'SELL';
    }
  }

  if (volatilityRegime.isDeadMarket) {
    failedReasons.unshift(volatilityRegime.detail);
  }

  // Tier 2 Intraday Momentum Direction (used by Balanced mode when D1 conflicts or impulse/sweep triggers)
  let tier2Direction: SignalSide | null = null;
  const tier2Reasons: string[] = [];

  const h4H1Bearish = h4Structure.trend === 'DOWNTREND' && h1Structure.trend === 'DOWNTREND';
  const h1BosBearish = h1Structure.trend === 'DOWNTREND' && m15Bos.direction === 'SELL';
  const sharpBearish = impulse.side === 'SELL' && impulse.isSharpRejection;
  const sweepBearish = liquiditySweep.confirmed && liquiditySweep.side === 'SELL' && Boolean(bearishPattern);

  const h4H1Bullish = h4Structure.trend === 'UPTREND' && h1Structure.trend === 'UPTREND';
  const h1BosBullish = h1Structure.trend === 'UPTREND' && m15Bos.direction === 'BUY';
  const sharpBullish = impulse.side === 'BUY' && impulse.isSharpRejection;
  const sweepBullish = liquiditySweep.confirmed && liquiditySweep.side === 'BUY' && Boolean(bullishPattern);

  const sellEligible =
    !volatilityRegime.isDeadMarket &&
    (h4H1Bearish || h1BosBearish || (!h4H1Bullish && (sharpBearish || sweepBearish)));
  const buyEligible =
    !volatilityRegime.isDeadMarket &&
    (h4H1Bullish || h1BosBullish || (!h4H1Bearish && (sharpBullish || sweepBullish)));

  const assignSell = () => {
    tier2Direction = 'SELL';
    if (h4H1Bearish) tier2Reasons.push('H4 & H1 searah DOWNTREND');
    if (h1BosBearish) tier2Reasons.push(m15Bos.detail);
    if (sharpBearish) tier2Reasons.push(impulse.detail);
    if (sweepBearish) tier2Reasons.push(liquiditySweep.detail);
    if (bearishPattern) tier2Reasons.push(`Pola ${bearishPattern}`);
  };
  const assignBuy = () => {
    tier2Direction = 'BUY';
    if (h4H1Bullish) tier2Reasons.push('H4 & H1 searah UPTREND');
    if (h1BosBullish) tier2Reasons.push(m15Bos.detail);
    if (sharpBullish) tier2Reasons.push(impulse.detail);
    if (sweepBullish) tier2Reasons.push(liquiditySweep.detail);
    if (bullishPattern) tier2Reasons.push(`Pola ${bullishPattern}`);
  };

  if (sellEligible && !buyEligible) {
    assignSell();
  } else if (buyEligible && !sellEligible) {
    assignBuy();
  } else if (sellEligible && buyEligible) {
    const sellScore =
      (h4H1Bearish ? 4 : 0) +
      (h1BosBearish ? 2 : 0) +
      (sweepBearish ? 2 : 0) +
      (sharpBearish ? 1 : 0);
    const buyScore =
      (h4H1Bullish ? 4 : 0) +
      (h1BosBullish ? 2 : 0) +
      (sweepBullish ? 2 : 0) +
      (sharpBullish ? 1 : 0);
    if (sellScore > buyScore) {
      assignSell();
    } else if (buyScore > sellScore) {
      assignBuy();
    }
  }

  const passed = candidateSide !== null;
  const summary = passed
    ? `${candidateSide} valid (${reasons.join(', ')})`
    : failedReasons[0] ?? 'Syarat teknikal belum terpenuhi';

  return {
    d1Structure,
    h4Structure,
    h1Structure,
    overallStructure,
    sr,
    vwapContext,
    liquiditySweep,
    volatilityRegime,
    distanceToSupportUsd,
    distanceToResistanceUsd,
    atr14,
    m15Rsi14,
    h1Rsi14,
    rsiBuyValid,
    rsiSellValid,
    bullishPattern,
    bearishPattern,
    m15Bos,
    impulse,
    candidateSide,
    tier2Direction,
    tier2Reasons,
    passed,
    summary,
    reasons,
    failedReasons,
  };
}
