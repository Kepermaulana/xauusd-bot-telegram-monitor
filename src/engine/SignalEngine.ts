import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  detectPriceAction,
  detectSupportResistance,
  getLatestDefined,
} from '../indicators/technical.js';
import { Candle, MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatWibTimestamp } from '../utils/time.js';
import { calculateTradePlan, TradePlanResult } from './RiskCalculator.js';
import { SignalSide, TradeSignal } from './TradeSignal.js';

export type TrendDirection = 'BULLISH' | 'BEARISH' | 'SIDEWAYS';
export type MarketBias = 'BULLISH BIAS' | 'BEARISH BIAS' | 'WAIT & SEE';

export interface MarketOverview {
  symbol: string;
  bid: number;
  ask: number;
  spreadPoints: number;
  dailyChangePercent?: number;
  h4Trend: TrendDirection;
  h1Trend: TrendDirection;
  m15Rsi14: number;
  m15Atr14: number;
  m15Ema50: number;
  m15Ema200: number;
  nearestSupport: number | null;
  nearestResistance: number | null;
  bias: MarketBias;
  timestampWib: string;
}

export type LiveAction = 'BUY' | 'SELL' | 'WAIT';

export interface LiveAdvisory {
  overview: MarketOverview;
  action: LiveAction;
  headline: string;
  reasons: string[];
  spreadOk: boolean;
  plan: TradePlanResult | null;
}

export function buildLiveAdvisory(input: {
  tick: MarketTick;
  m15Candles: Candle[];
  h1Candles: Candle[];
  h4Candles: Candle[];
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  maxSpreadPoints: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}): LiveAdvisory {
  const overview = buildMarketOverview(
    input.tick,
    input.m15Candles,
    input.h1Candles,
    input.h4Candles
  );
  const spreadOk = input.tick.spreadPoints <= input.maxSpreadPoints;
  const closedM15 = input.m15Candles.length > 2 ? input.m15Candles.slice(0, -1) : input.m15Candles;
  const latestClosed = closedM15[closedM15.length - 1];
  const prevClosed = closedM15[closedM15.length - 2];
  const pa =
    latestClosed && prevClosed
      ? detectPriceAction(prevClosed, latestClosed)
      : {
          bullishEngulfing: false,
          bearishEngulfing: false,
          bullishPinBar: false,
          bearishPinBar: false,
        };

  const pullbackZone = Math.max(overview.m15Atr14 * 1.25, 2.5);
  const recentSwings = closedM15.slice(-12);

  if (overview.bias === 'BULLISH BIAS') {
    const nearEma =
      Math.abs(input.tick.bid - overview.m15Ema50) <= pullbackZone ||
      (latestClosed ? Math.abs(latestClosed.low - overview.m15Ema50) <= pullbackZone : false);
    const nearSupport =
      overview.nearestSupport !== null &&
      Math.abs(input.tick.bid - overview.nearestSupport) <= pullbackZone;
    const rsiHealthy = overview.m15Rsi14 >= 35 && overview.m15Rsi14 <= 65;
    const hasPa = pa.bullishEngulfing || pa.bullishPinBar;

    const swingLow =
      recentSwings.length > 0 ? Math.min(...recentSwings.map((c) => c.low)) : null;
    const plan = calculateTradePlan({
      side: 'BUY',
      entry: input.tick.ask,
      atr: overview.m15Atr14,
      swingPrice: swingLow,
      equityUsd: input.equityUsd,
      riskPercent: input.riskPercent,
      pointSize: input.pointSize,
      contractSize: input.contractSize,
      minLot: input.minLot,
      maxLot: input.maxLot,
      lotStep: input.lotStep,
    });

    const reasons = [
      `H4 (${overview.h4Trend}) & H1 (${overview.h1Trend}) searah Uptrend`,
      `RSI(14) M15 di ${overview.m15Rsi14.toFixed(1)}`,
    ];

    if (!spreadOk) {
      return {
        overview,
        action: 'WAIT',
        headline: `WAIT — Spread terlalu lebar (${input.tick.spreadPoints} > ${input.maxSpreadPoints} pts)`,
        reasons,
        spreadOk,
        plan,
      };
    }

    if ((nearEma || nearSupport) && rsiHealthy && hasPa) {
      reasons.push(
        pa.bullishEngulfing
          ? 'Konfirmasi Bullish Engulfing di area support/EMA 50'
          : 'Konfirmasi Bullish Pin Bar di area support/EMA 50'
      );
      return {
        overview,
        action: 'BUY',
        headline: 'REKOMENDASI BUY — Confluence Terpenuhi',
        reasons,
        spreadOk,
        plan,
      };
    }

    if (nearEma || nearSupport) {
      reasons.push(`Harga dekat area pullback (${overview.m15Ema50}), tunggu candle konfirmasi M15`);
      return {
        overview,
        action: 'BUY',
        headline: 'SIAP BUY (Pullback Zone — Pertimbangkan Konfirmasi M15)',
        reasons,
        spreadOk,
        plan,
      };
    }

    reasons.push(`Harga masih di atas EMA 50 (${overview.m15Ema50}), tunggu pullback agar RRR optimal`);
    return {
      overview,
      action: 'WAIT',
      headline: 'BIAS BULLISH — Tunggu Pullback ke EMA 50 / Support',
      reasons,
      spreadOk,
      plan,
    };
  }

  if (overview.bias === 'BEARISH BIAS') {
    const nearEma =
      Math.abs(input.tick.bid - overview.m15Ema50) <= pullbackZone ||
      (latestClosed ? Math.abs(latestClosed.high - overview.m15Ema50) <= pullbackZone : false);
    const nearResistance =
      overview.nearestResistance !== null &&
      Math.abs(input.tick.bid - overview.nearestResistance) <= pullbackZone;
    const rsiHealthy = overview.m15Rsi14 >= 35 && overview.m15Rsi14 <= 65;
    const hasPa = pa.bearishEngulfing || pa.bearishPinBar;

    const swingHigh =
      recentSwings.length > 0 ? Math.max(...recentSwings.map((c) => c.high)) : null;
    const plan = calculateTradePlan({
      side: 'SELL',
      entry: input.tick.bid,
      atr: overview.m15Atr14,
      swingPrice: swingHigh,
      equityUsd: input.equityUsd,
      riskPercent: input.riskPercent,
      pointSize: input.pointSize,
      contractSize: input.contractSize,
      minLot: input.minLot,
      maxLot: input.maxLot,
      lotStep: input.lotStep,
    });

    const reasons = [
      `H4 (${overview.h4Trend}) & H1 (${overview.h1Trend}) searah Downtrend`,
      `RSI(14) M15 di ${overview.m15Rsi14.toFixed(1)}`,
    ];

    if (!spreadOk) {
      return {
        overview,
        action: 'WAIT',
        headline: `WAIT — Spread terlalu lebar (${input.tick.spreadPoints} > ${input.maxSpreadPoints} pts)`,
        reasons,
        spreadOk,
        plan,
      };
    }

    if ((nearEma || nearResistance) && rsiHealthy && hasPa) {
      reasons.push(
        pa.bearishEngulfing
          ? 'Konfirmasi Bearish Engulfing di area resistance/EMA 50'
          : 'Konfirmasi Bearish Pin Bar di area resistance/EMA 50'
      );
      return {
        overview,
        action: 'SELL',
        headline: 'REKOMENDASI SELL — Confluence Terpenuhi',
        reasons,
        spreadOk,
        plan,
      };
    }

    if (nearEma || nearResistance) {
      reasons.push(`Harga dekat area pullback (${overview.m15Ema50}), tunggu candle konfirmasi M15`);
      return {
        overview,
        action: 'SELL',
        headline: 'SIAP SELL (Pullback Zone — Pertimbangkan Konfirmasi M15)',
        reasons,
        spreadOk,
        plan,
      };
    }

    reasons.push(`Harga masih di bawah EMA 50 (${overview.m15Ema50}), tunggu pullback agar RRR optimal`);
    return {
      overview,
      action: 'WAIT',
      headline: 'BIAS BEARISH — Tunggu Pullback ke EMA 50 / Resistance',
      reasons,
      spreadOk,
      plan,
    };
  }

  return {
    overview,
    action: 'WAIT',
    headline: 'WAIT & SEE — Trend H4 & H1 Belum Searah',
    reasons: [
      `Trend H4: ${overview.h4Trend} | Trend H1: ${overview.h1Trend}`,
      `RSI(14) M15: ${overview.m15Rsi14.toFixed(1)} | ATR(14): $${overview.m15Atr14.toFixed(2)}`,
    ],
    spreadOk,
    plan: null,
  };
}

export interface SignalEvaluationInput {
  symbol: string;
  tick: MarketTick;
  m15Candles: Candle[];
  h1Candles: Candle[];
  h4Candles: Candle[];
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  maxSpreadPoints: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
  nowMs?: number;
}

export interface SignalEvaluationResult {
  signal: TradeSignal | null;
  rejectedReason?: string;
}

export interface SignalEngineOptions {
  cooldownMinutes: number;
}

export function classifyTrend(candles: Candle[]): TrendDirection {
  const closes = candles.map((c) => c.close);
  const ema50 = getLatestDefined(calculateEMA(closes, 50));
  const ema200 = getLatestDefined(calculateEMA(closes, 200));
  const lastClose = closes[closes.length - 1];

  if (ema50 === null || ema200 === null || lastClose === undefined) {
    return 'SIDEWAYS';
  }

  if (lastClose > ema50 && ema50 > ema200) {
    return 'BULLISH';
  }
  if (lastClose < ema50 && ema50 < ema200) {
    return 'BEARISH';
  }
  return 'SIDEWAYS';
}

export function buildMarketOverview(
  tick: MarketTick,
  m15Candles: Candle[],
  h1Candles: Candle[],
  h4Candles: Candle[]
): MarketOverview {
  const h4Trend = classifyTrend(h4Candles);
  const h1Trend = classifyTrend(h1Candles);

  const m15Closes = m15Candles.map((c) => c.close);
  const m15Ema50 = getLatestDefined(calculateEMA(m15Closes, 50)) ?? tick.bid;
  const m15Ema200 = getLatestDefined(calculateEMA(m15Closes, 200)) ?? tick.bid;
  const m15Rsi14 = getLatestDefined(calculateRSI(m15Closes, 14)) ?? 50;
  const m15Atr14 = getLatestDefined(calculateATR(m15Candles, 14)) ?? 1.5;
  const sr = detectSupportResistance(m15Candles);

  let bias: MarketBias = 'WAIT & SEE';
  if (h4Trend === 'BULLISH' && h1Trend === 'BULLISH') {
    bias = 'BULLISH BIAS';
  } else if (h4Trend === 'BEARISH' && h1Trend === 'BEARISH') {
    bias = 'BEARISH BIAS';
  }

  return {
    symbol: tick.symbol,
    bid: tick.bid,
    ask: tick.ask,
    spreadPoints: tick.spreadPoints,
    dailyChangePercent: tick.dailyChangePercent,
    h4Trend,
    h1Trend,
    m15Rsi14: roundPrice(m15Rsi14, 1),
    m15Atr14: roundPrice(m15Atr14, 2),
    m15Ema50: roundPrice(m15Ema50, 2),
    m15Ema200: roundPrice(m15Ema200, 2),
    nearestSupport: sr.nearestSupport,
    nearestResistance: sr.nearestResistance,
    bias,
    timestampWib: formatWibTimestamp(tick.timestampMs),
  };
}

/**
 * Multi-Timeframe Confluence Signal Engine operating strictly on CLOSED M15 candles (anti-repainting).
 */
export class SignalEngine {
  private readonly cooldownMs: number;
  private lastEvaluatedCandleTimeMs: number | null = null;
  private lastSignalEmittedAtMs: number | null = null;

  constructor(options: SignalEngineOptions) {
    this.cooldownMs = options.cooldownMinutes * 60 * 1000;
  }

  public evaluate(input: SignalEvaluationInput): SignalEvaluationResult {
    const nowMs = input.nowMs ?? Date.now();

    if (input.m15Candles.length < 205 || input.h1Candles.length < 200 || input.h4Candles.length < 200) {
      return {
        signal: null,
        rejectedReason: 'Data candle historis belum cukup (minimal 205 M15, 200 H1, 200 H4)',
      };
    }

    // Drop the currently forming M15 candle to prevent repainting
    const closedM15 = input.m15Candles.slice(0, -1);
    const signalCandle = closedM15[closedM15.length - 1];
    const prevCandle = closedM15[closedM15.length - 2];

    if (this.lastEvaluatedCandleTimeMs === signalCandle.timeMs) {
      return { signal: null, rejectedReason: 'Candle M15 sudah pernah dievaluasi (dedup)' };
    }
    this.lastEvaluatedCandleTimeMs = signalCandle.timeMs;

    if (
      this.lastSignalEmittedAtMs !== null &&
      nowMs - this.lastSignalEmittedAtMs < this.cooldownMs
    ) {
      return { signal: null, rejectedReason: 'Masih dalam cooldown window sinyal' };
    }

    if (input.tick.spreadPoints > input.maxSpreadPoints) {
      return {
        signal: null,
        rejectedReason: `Spread terlalu lebar (${input.tick.spreadPoints} > ${input.maxSpreadPoints} pts)`,
      };
    }

    const h4Trend = classifyTrend(input.h4Candles);
    const h1Trend = classifyTrend(input.h1Candles);

    if (h4Trend === 'SIDEWAYS' || h1Trend === 'SIDEWAYS' || h4Trend !== h1Trend) {
      return {
        signal: null,
        rejectedReason: `Trend H4 (${h4Trend}) & H1 (${h1Trend}) belum searah`,
      };
    }

    const m15Closes = closedM15.map((c) => c.close);
    const ema50 = getLatestDefined(calculateEMA(m15Closes, 50));
    const ema200 = getLatestDefined(calculateEMA(m15Closes, 200));
    const rsi14 = getLatestDefined(calculateRSI(m15Closes, 14));
    const atr14 = getLatestDefined(calculateATR(closedM15, 14));

    if (ema50 === null || ema200 === null || rsi14 === null || atr14 === null) {
      return { signal: null, rejectedReason: 'Indikator M15 belum siap' };
    }

    const sr = detectSupportResistance(closedM15);
    const pa = detectPriceAction(prevCandle, signalCandle);
    const pullbackZone = Math.max(atr14 * 1.25, 2.5);

    let side: SignalSide | null = null;
    const reasons: string[] = [];

    if (h4Trend === 'BULLISH' && h1Trend === 'BULLISH') {
      const nearEma50 =
        Math.abs(signalCandle.low - ema50) <= pullbackZone ||
        Math.abs(signalCandle.close - ema50) <= pullbackZone;
      const nearSupport =
        sr.nearestSupport !== null &&
        Math.abs(signalCandle.low - sr.nearestSupport) <= pullbackZone;
      const rsiOk = rsi14 >= 35 && rsi14 <= 65;
      const paOk = pa.bullishEngulfing || pa.bullishPinBar;

      if ((nearEma50 || nearSupport) && rsiOk && paOk) {
        side = 'BUY';
        reasons.push('H4 & H1 Uptrend (Harga > EMA 50 > EMA 200)');
        reasons.push(
          nearEma50
            ? `Pullback M15 ke area EMA 50 (${roundPrice(ema50, 2)})`
            : `Pantulan area Support (${sr.nearestSupport})`
        );
        reasons.push(`RSI(14) sehat di ${roundPrice(rsi14, 1)}`);
        reasons.push(pa.bullishEngulfing ? 'Konfirmasi Bullish Engulfing' : 'Konfirmasi Bullish Pin Bar');
      }
    } else if (h4Trend === 'BEARISH' && h1Trend === 'BEARISH') {
      const nearEma50 =
        Math.abs(signalCandle.high - ema50) <= pullbackZone ||
        Math.abs(signalCandle.close - ema50) <= pullbackZone;
      const nearResistance =
        sr.nearestResistance !== null &&
        Math.abs(signalCandle.high - sr.nearestResistance) <= pullbackZone;
      const rsiOk = rsi14 >= 35 && rsi14 <= 65;
      const paOk = pa.bearishEngulfing || pa.bearishPinBar;

      if ((nearEma50 || nearResistance) && rsiOk && paOk) {
        side = 'SELL';
        reasons.push('H4 & H1 Downtrend (Harga < EMA 50 < EMA 200)');
        reasons.push(
          nearEma50
            ? `Pullback M15 ke area EMA 50 (${roundPrice(ema50, 2)})`
            : `Rejection area Resistance (${sr.nearestResistance})`
        );
        reasons.push(`RSI(14) sehat di ${roundPrice(rsi14, 1)}`);
        reasons.push(pa.bearishEngulfing ? 'Konfirmasi Bearish Engulfing' : 'Konfirmasi Bearish Pin Bar');
      }
    }

    if (!side) {
      return { signal: null, rejectedReason: 'Kondisi confluence entry M15 belum terpenuhi' };
    }

    const entry = side === 'BUY' ? input.tick.ask : input.tick.bid;
    const recentSwings = closedM15.slice(-12);
    const swingPrice =
      side === 'BUY'
        ? Math.min(...recentSwings.map((c) => c.low))
        : Math.max(...recentSwings.map((c) => c.high));

    const plan = calculateTradePlan({
      side,
      entry,
      atr: atr14,
      swingPrice,
      equityUsd: input.equityUsd,
      riskPercent: input.riskPercent,
      pointSize: input.pointSize,
      contractSize: input.contractSize,
      minLot: input.minLot,
      maxLot: input.maxLot,
      lotStep: input.lotStep,
    });

    if (plan.rrr < 1.5) {
      return { signal: null, rejectedReason: `RRR di bawah 1.5 (${plan.rrr})` };
    }

    this.lastSignalEmittedAtMs = nowMs;

    const signal: TradeSignal = {
      symbol: input.symbol,
      timeframe: 'M15',
      side,
      entry: plan.entry,
      stopLoss: plan.stopLoss,
      takeProfit1: plan.takeProfit1,
      takeProfit2: plan.takeProfit2,
      rrr: plan.rrr,
      recommendedLot: plan.recommendedLot,
      spread: input.tick.spreadPoints,
      reasons,
      timestampWib: formatWibTimestamp(nowMs),
      candleTimeMs: signalCandle.timeMs,
    };

    return { signal };
  }

  public resetState(): void {
    this.lastEvaluatedCandleTimeMs = null;
    this.lastSignalEmittedAtMs = null;
  }
}

export function createSimulatedSignal(
  symbol: string,
  tick: MarketTick,
  atr: number,
  equityUsd: number,
  riskPercent: number,
  pointSize: number
): TradeSignal {
  const plan = calculateTradePlan({
    side: 'BUY',
    entry: tick.ask,
    atr: Math.max(atr, 2.0),
    swingPrice: tick.ask - Math.max(atr * 1.6, 3.2),
    equityUsd,
    riskPercent,
    pointSize,
  });

  return {
    symbol,
    timeframe: 'M15',
    side: 'BUY',
    entry: plan.entry,
    stopLoss: plan.stopLoss,
    takeProfit1: plan.takeProfit1,
    takeProfit2: plan.takeProfit2,
    rrr: plan.rrr,
    recommendedLot: plan.recommendedLot,
    spread: tick.spreadPoints,
    reasons: [
      '[SIMULASI TEST] H4 & H1 Uptrend (EMA 50 > EMA 200)',
      'Pullback M15 ke area EMA 50 + konfirmasi Bullish Engulfing',
      'RSI(14) berada di zona momentum sehat',
    ],
    timestampWib: formatWibTimestamp(Date.now()),
    candleTimeMs: Date.now(),
  };
}
