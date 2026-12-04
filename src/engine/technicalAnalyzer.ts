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
import { Candle, roundPrice } from '../providers/IMarketDataProvider.js';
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

export interface TechnicalAnalysisResult {
  d1Structure: MarketStructureResult;
  h4Structure: MarketStructureResult;
  h1Structure: MarketStructureResult;
  overallStructure: OverallStructureStatus;
  sr: SRDetectionResult;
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

function detectBreakOfStructure(closedM15: Candle[]): BreakOfStructureResult {
  if (closedM15.length < 10) {
    return { direction: null, brokenLevel: null, detail: 'Belum ada BoS M15' };
  }

  const lastClosed = closedM15[closedM15.length - 1];
  const prior = closedM15.slice(0, -1);
  const { swingHighs, swingLows } = detectSwingPoints(prior, 2, 2);

  const recentLow = swingLows[swingLows.length - 1];
  const recentHigh = swingHighs[swingHighs.length - 1];

  if (recentLow && lastClosed.close < recentLow.price) {
    return {
      direction: 'SELL',
      brokenLevel: recentLow.price,
      detail: `BoS Bearish M15 (close ${lastClosed.close.toFixed(2)} < swing low ${recentLow.price.toFixed(2)})`,
    };
  }

  if (recentHigh && lastClosed.close > recentHigh.price) {
    return {
      direction: 'BUY',
      brokenLevel: recentHigh.price,
      detail: `BoS Bullish M15 (close ${lastClosed.close.toFixed(2)} > swing high ${recentHigh.price.toFixed(2)})`,
    };
  }

  return { direction: null, brokenLevel: null, detail: 'Belum ada Break of Structure M15' };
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
 * Runs Stage 1 Technical Analysis strictly on closed candles (anti-repainting),
 * supporting both Tier 1 Swing (D1+H4) and Tier 2 Intraday Momentum (H4+H1 / BoS / Impulse).
 */
export function analyzeTechnicalStage(params: {
  d1Candles: Candle[];
  h4Candles: Candle[];
  h1Candles: Candle[];
  m15Candles: Candle[];
  currentPrice: number;
}): TechnicalAnalysisResult {
  const closedD1 = params.d1Candles.length > 5 ? params.d1Candles.slice(0, -1) : params.d1Candles;
  const closedH4 = params.h4Candles.length > 5 ? params.h4Candles.slice(0, -1) : params.h4Candles;
  const closedH1 = params.h1Candles.length > 5 ? params.h1Candles.slice(0, -1) : params.h1Candles;
  const closedM15 =
    params.m15Candles.length > 5 ? params.m15Candles.slice(0, -1) : params.m15Candles;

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

  const m15Pa = m15Prev && m15Last ? detectPriceAction(m15Prev, m15Last) : null;
  const h1Pa = h1Prev && h1Last ? detectPriceAction(h1Prev, h1Last) : null;

  const bullishPattern =
    (m15Pa ? describeBullishPattern(m15Pa) : null) ??
    (h1Pa ? describeBullishPattern(h1Pa) : null);
  const bearishPattern =
    (m15Pa ? describeBearishPattern(m15Pa) : null) ??
    (h1Pa ? describeBearishPattern(h1Pa) : null);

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

    if (sr.isAtSupport && bullishPattern && rsiBuyValid) {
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

    if (sr.isAtResistance && bearishPattern && rsiSellValid) {
      candidateSide = 'SELL';
    }
  }

  // Tier 2 Intraday Momentum Direction (used by Balanced mode when D1 conflicts or impulse triggers)
  let tier2Direction: SignalSide | null = null;
  const tier2Reasons: string[] = [];

  const h4H1Bearish = h4Structure.trend === 'DOWNTREND' && h1Structure.trend === 'DOWNTREND';
  const h1BosBearish = h1Structure.trend === 'DOWNTREND' && m15Bos.direction === 'SELL';
  const sharpBearish = impulse.side === 'SELL' && impulse.isSharpRejection;

  const h4H1Bullish = h4Structure.trend === 'UPTREND' && h1Structure.trend === 'UPTREND';
  const h1BosBullish = h1Structure.trend === 'UPTREND' && m15Bos.direction === 'BUY';
  const sharpBullish = impulse.side === 'BUY' && impulse.isSharpRejection;

  if (h4H1Bearish || h1BosBearish || sharpBearish) {
    tier2Direction = 'SELL';
    if (h4H1Bearish) tier2Reasons.push('H4 & H1 searah DOWNTREND');
    if (h1BosBearish) tier2Reasons.push(m15Bos.detail);
    if (sharpBearish) tier2Reasons.push(impulse.detail);
    if (bearishPattern) tier2Reasons.push(`Pola ${bearishPattern}`);
  } else if (h4H1Bullish || h1BosBullish || sharpBullish) {
    tier2Direction = 'BUY';
    if (h4H1Bullish) tier2Reasons.push('H4 & H1 searah UPTREND');
    if (h1BosBullish) tier2Reasons.push(m15Bos.detail);
    if (sharpBullish) tier2Reasons.push(impulse.detail);
    if (bullishPattern) tier2Reasons.push(`Pola ${bullishPattern}`);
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
