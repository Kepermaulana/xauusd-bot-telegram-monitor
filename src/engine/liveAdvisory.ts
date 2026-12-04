import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { detectH4H1SupportResistance } from '../indicators/srDetector.js';
import {
  calculateATR,
  calculateEMA,
  calculateRSI,
  detectPriceAction,
  detectSupportResistance,
  getLatestDefined,
} from '../indicators/technical.js';
import { Candle, MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';
import { TradePlanResult } from './RiskCalculator.js';
import { validateTradeRisk } from './riskEngine.js';
import { SignalSide } from './TradeSignal.js';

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

export function classifyTrend(candles: Candle[]): TrendDirection {
  const closes = candles.map((c) => c.close);
  const ema50 = getLatestDefined(calculateEMA(closes, STRATEGY_CONFIG.indicators.emaFastPeriod));
  const ema200 = getLatestDefined(calculateEMA(closes, STRATEGY_CONFIG.indicators.emaSlowPeriod));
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
  const m15Ema50 =
    getLatestDefined(calculateEMA(m15Closes, STRATEGY_CONFIG.indicators.emaFastPeriod)) ??
    tick.bid;
  const m15Ema200 =
    getLatestDefined(calculateEMA(m15Closes, STRATEGY_CONFIG.indicators.emaSlowPeriod)) ??
    tick.bid;
  const m15Rsi14 =
    getLatestDefined(calculateRSI(m15Closes, STRATEGY_CONFIG.indicators.rsiPeriod)) ?? 50;
  const m15Atr14 =
    getLatestDefined(calculateATR(m15Candles, STRATEGY_CONFIG.indicators.atrPeriod)) ?? 1.5;

  // Use unified H4/H1 S/R detector first, falling back to M15 pivots when higher TFs lack swings
  const h4h1Sr = detectH4H1SupportResistance({
    h4Candles,
    h1Candles,
    referencePrice: tick.bid,
    atr14: m15Atr14,
  });
  const m15FallbackSr =
    h4h1Sr.nearestSupport === null || h4h1Sr.nearestResistance === null
      ? detectSupportResistance(m15Candles)
      : null;

  const nearestSupport = h4h1Sr.nearestSupport ?? m15FallbackSr?.nearestSupport ?? null;
  const nearestResistance = h4h1Sr.nearestResistance ?? m15FallbackSr?.nearestResistance ?? null;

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
    nearestSupport,
    nearestResistance,
    bias,
    timestampWib: formatDualWibMt5Timestamp(tick.timestampMs),
  };
}

function buildAdvisoryPlanFromRiskEngine(params: {
  side: SignalSide;
  tick: MarketTick;
  overview: MarketOverview;
  swingPrice: number | null;
  equityUsd: number;
  riskPercent: number;
  pointSize: number;
  maxSpreadPoints: number;
  contractSize?: number;
  minLot?: number;
  maxLot?: number;
  lotStep?: number;
}): TradePlanResult {
  const supportLevel =
    params.side === 'BUY'
      ? (params.swingPrice ?? params.overview.nearestSupport)
      : params.overview.nearestSupport;
  const resistanceLevel =
    params.side === 'SELL'
      ? (params.swingPrice ?? params.overview.nearestResistance)
      : params.overview.nearestResistance;

  const risk = validateTradeRisk({
    side: params.side,
    bid: params.tick.bid,
    ask: params.tick.ask,
    spreadPoints: params.tick.spreadPoints,
    maxSpreadPoints: params.maxSpreadPoints,
    atr14: params.overview.m15Atr14,
    supportLevel,
    resistanceLevel,
    equityUsd: params.equityUsd,
    riskPercent: params.riskPercent,
    pointSize: params.pointSize,
    contractSize: params.contractSize,
    minLot: params.minLot,
    maxLot: params.maxLot,
    lotStep: params.lotStep,
    minRequiredRrr: STRATEGY_CONFIG.risk.tier2MinRrr,
  });

  return {
    entry: risk.entry,
    stopLoss: risk.stopLoss,
    takeProfit1: risk.takeProfit1,
    takeProfit2: risk.takeProfit2,
    slDistancePrice: risk.slDistanceUsd,
    slPoints: risk.slPoints,
    rrr: risk.rrr,
    rrrTp2: risk.rrrTp2,
    recommendedLot: risk.recommendedLot,
    riskUsd: risk.riskUsd,
  };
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

  const pullbackZone = Math.max(
    overview.m15Atr14 * STRATEGY_CONFIG.advisory.pullbackAtrMultiplier,
    STRATEGY_CONFIG.advisory.minPullbackUsd
  );
  const recentSwings = closedM15.slice(-STRATEGY_CONFIG.advisory.recentSwingLookback);
  const rsiHealthy =
    overview.m15Rsi14 >= STRATEGY_CONFIG.advisory.rsiMin &&
    overview.m15Rsi14 <= STRATEGY_CONFIG.advisory.rsiMax;

  if (overview.bias === 'BULLISH BIAS' || overview.bias === 'BEARISH BIAS') {
    const isBuy = overview.bias === 'BULLISH BIAS';
    const side: SignalSide = isBuy ? 'BUY' : 'SELL';
    const nearEma = isBuy
      ? Math.abs(input.tick.bid - overview.m15Ema50) <= pullbackZone ||
        (latestClosed ? Math.abs(latestClosed.low - overview.m15Ema50) <= pullbackZone : false)
      : Math.abs(input.tick.bid - overview.m15Ema50) <= pullbackZone ||
        (latestClosed ? Math.abs(latestClosed.high - overview.m15Ema50) <= pullbackZone : false);
    const keyLevel = isBuy ? overview.nearestSupport : overview.nearestResistance;
    const nearSr = keyLevel !== null && Math.abs(input.tick.bid - keyLevel) <= pullbackZone;
    const hasPa = isBuy
      ? pa.bullishEngulfing || pa.bullishPinBar
      : pa.bearishEngulfing || pa.bearishPinBar;
    const swingExtreme =
      recentSwings.length > 0
        ? isBuy
          ? Math.min(...recentSwings.map((c) => c.low))
          : Math.max(...recentSwings.map((c) => c.high))
        : null;

    const plan = buildAdvisoryPlanFromRiskEngine({
      side,
      tick: input.tick,
      overview,
      swingPrice: swingExtreme,
      equityUsd: input.equityUsd,
      riskPercent: input.riskPercent,
      pointSize: input.pointSize,
      maxSpreadPoints: input.maxSpreadPoints,
      contractSize: input.contractSize,
      minLot: input.minLot,
      maxLot: input.maxLot,
      lotStep: input.lotStep,
    });

    const reasons = [
      `H4 (${overview.h4Trend}) & H1 (${overview.h1Trend}) searah ${isBuy ? 'Uptrend' : 'Downtrend'}`,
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

    if ((nearEma || nearSr) && rsiHealthy && hasPa) {
      const paLabel = isBuy
        ? pa.bullishEngulfing
          ? 'Konfirmasi Bullish Engulfing di area support/EMA 50'
          : 'Konfirmasi Bullish Pin Bar di area support/EMA 50'
        : pa.bearishEngulfing
          ? 'Konfirmasi Bearish Engulfing di area resistance/EMA 50'
          : 'Konfirmasi Bearish Pin Bar di area resistance/EMA 50';
      reasons.push(paLabel);
      return {
        overview,
        action: side,
        headline: `REKOMENDASI ${side} — Confluence Terpenuhi`,
        reasons,
        spreadOk,
        plan,
      };
    }

    if (nearEma || nearSr) {
      reasons.push(`Harga dekat area pullback (${overview.m15Ema50}), tunggu candle konfirmasi M15`);
      return {
        overview,
        action: side,
        headline: `SIAP ${side} (Pullback Zone — Pertimbangkan Konfirmasi M15)`,
        reasons,
        spreadOk,
        plan,
      };
    }

    reasons.push(
      `Harga masih di ${isBuy ? 'atas' : 'bawah'} EMA 50 (${overview.m15Ema50}), tunggu pullback agar RRR optimal`
    );
    return {
      overview,
      action: 'WAIT',
      headline: isBuy
        ? 'BIAS BULLISH — Tunggu Pullback ke EMA 50 / Support'
        : 'BIAS BEARISH — Tunggu Pullback ke EMA 50 / Resistance',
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
