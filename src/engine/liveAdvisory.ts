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
import {
  computeIntradayVwapContext,
  IntradayVwapContext,
} from '../indicators/vwapCalculator.js';
import { Candle, MarketTick, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';
import { CalendarCheckResult, CalendarStatus, resolveEventTier } from './economicCalendar.js';
import { FundamentalAnalysisResult } from './fundamentalAnalyzer.js';
import {
  evaluateEarlyImpulseBreakout,
  evaluateOverextensionGuard,
  evaluatePostNewsContinuation,
  OverextensionGuardResult,
} from './impulseBreakout.js';
import { TradePlanResult } from './RiskCalculator.js';
import { validateTradeRisk } from './riskEngine.js';
import { evaluateTradingSession, SessionEvaluation } from './sessionFilter.js';
import { detectLiquiditySweep } from './technicalAnalyzer.js';
import { TickMicrostructureSnapshot } from './tickMicrostructureAnalyzer.js';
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

export interface LiveAdvisoryQuantContext {
  m5Candles?: Candle[];
  d1Candles?: Candle[];
  calendar?: CalendarCheckResult;
  fundamental?: FundamentalAnalysisResult;
  tickMicrostructure?: TickMicrostructureSnapshot;
  nowMs?: number;
}

export interface LiveAdvisoryQuantMeta {
  session: SessionEvaluation;
  vwapContext: IntradayVwapContext;
  overextension: OverextensionGuardResult;
  calendarStatus: CalendarStatus;
  guardTag:
    | 'EARLY_IMPULSE'
    | 'PRE_NEWS_POSITIONING'
    | 'PRE_NEWS_CUTOFF'
    | 'POST_NEWS_MOMENTUM'
    | 'OVEREXTENDED'
    | 'NEWS_BLACKOUT'
    | 'STANDARD';
}

export interface LiveAdvisory {
  overview: MarketOverview;
  action: LiveAction;
  headline: string;
  reasons: string[];
  spreadOk: boolean;
  plan: TradePlanResult | null;
  quantMeta?: LiveAdvisoryQuantMeta;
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
  quantContext?: LiveAdvisoryQuantContext;
}): LiveAdvisory {
  const nowMs = input.quantContext?.nowMs ?? input.tick.timestampMs;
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

  const session = evaluateTradingSession(nowMs);
  const vwapContext = computeIntradayVwapContext({
    m15Candles: input.m15Candles,
    d1Candles: input.quantContext?.d1Candles,
    currentPrice: input.tick.bid,
  });
  const overextension = evaluateOverextensionGuard({
    price: input.tick.bid,
    h1Candles: input.h1Candles,
    m15Candles: input.m15Candles,
    vwapContext,
    session,
    nowMs,
  });

  const calendar = input.quantContext?.calendar;
  const calendarStatus: CalendarStatus = calendar?.status ?? 'AMAN';

  const makeMeta = (
    guardTag: LiveAdvisoryQuantMeta['guardTag'],
    ovOverride?: OverextensionGuardResult
  ): LiveAdvisoryQuantMeta => ({
    session,
    vwapContext,
    overextension: ovOverride ?? overextension,
    calendarStatus,
    guardTag,
  });

  // 1. Asymmetric News Guard — Phase 1B / Compact Guard Hard Blackout
  if (calendar?.isBlackout) {
    const evNames = calendar.activeBlackoutEvents.map((e) => e.title).join(', ') || 'USD News';
    const onlyTier2 = calendar.activeBlackoutEvents.every(
      (e) => resolveEventTier(e) === 'TIER2_MODERATE'
    );
    const windowStr = onlyTier2 ? 'T-10m s/d T+5m' : 'T-15m s/d T+5m';
    return {
      overview,
      action: 'WAIT',
      headline: `NEWS BLACKOUT (${evNames}) — Tahan Entry (${windowStr})`,
      reasons: [
        `${onlyTier2 ? 'Compact Guard' : 'Fase 1B Hard Blackout'} aktif untuk berita USD: ${evNames}`,
        `Trend H4: ${overview.h4Trend} | Trend H1: ${overview.h1Trend} | Spread: ${input.tick.spreadPoints} pts`,
      ],
      spreadOk,
      plan: null,
      quantMeta: makeMeta('NEWS_BLACKOUT'),
    };
  }

  // 1C. Compact News Guard post-release spread check (Tier-2 Moderate T+5m..T+15m)
  if (calendar?.isTier2PostReleaseSpreadGuard && calendar.activeTier2PostReleaseEvents.length > 0) {
    const ev = calendar.activeTier2PostReleaseEvents[0];
    const micro = input.quantContext?.tickMicrostructure;
    const dynamicLimit =
      micro && micro.medianSpreadPoints > 0 && micro.sampleCount >= 3
        ? roundPrice(
            micro.medianSpreadPoints * STRATEGY_CONFIG.newsGuard.postNewsMaxMedianSpreadRatio,
            1
          )
        : input.maxSpreadPoints;
    const wideSpread =
      !spreadOk ||
      Boolean(micro?.isSpreadAnomaly) ||
      Boolean(
        micro &&
          micro.sampleCount >= 3 &&
          micro.medianSpreadPoints > 0 &&
          input.tick.spreadPoints > dynamicLimit
      );
    if (wideSpread) {
      return {
        overview,
        action: 'WAIT',
        headline: `WAIT — Spread pasca-rilis ${ev.title} belum normal (${input.tick.spreadPoints} pts)`,
        reasons: [
          `Compact Guard pasca-rilis ${ev.title}: menunggu spread normal (<= ${dynamicLimit} pts)`,
          `Trend H4: ${overview.h4Trend} | Trend H1: ${overview.h1Trend}`,
        ],
        spreadOk: false,
        plan: null,
        quantMeta: makeMeta('STANDARD'),
      };
    }
  }

  // 1A. Pre-News Cutoff (T-45m to T-15m)
  if (calendar?.isPreNewsCutoff) {
    const ev = calendar.activePreNewsCutoffEvents[0];
    const minsLeft = ev ? Math.max(1, Math.round((ev.timeMs - nowMs) / 60_000)) : 0;
    const evTitle = ev?.title ?? 'USD News';
    return {
      overview,
      action: 'WAIT',
      headline: `PRE-NEWS CUTOFF (${evTitle} dalam ${minsLeft} menit) — Tahan Entry Baru`,
      reasons: [
        `Fase 1A Pre-News Cutoff (T-45m s/d T-15m): Terlalu dekat dengan rilis ${evTitle} dalam ${minsLeft} menit`,
        `Trend H4: ${overview.h4Trend} | Trend H1: ${overview.h1Trend} | Spread: ${input.tick.spreadPoints} pts`,
      ],
      spreadOk,
      plan: null,
      quantMeta: makeMeta('PRE_NEWS_CUTOFF'),
    };
  }

  // 2. Spread Guard (prioritize explicit spread alert when spread > MAX_SPREAD_POINTS)
  if (!spreadOk) {
    return {
      overview,
      action: 'WAIT',
      headline: `WAIT — Spread terlalu lebar (${input.tick.spreadPoints} > ${input.maxSpreadPoints} pts)`,
      reasons: [
        `Spread ${input.tick.spreadPoints} pts melebihi batas ${input.maxSpreadPoints} pts`,
        `Trend H4: ${overview.h4Trend} | Trend H1: ${overview.h1Trend}`,
      ],
      spreadOk,
      plan: null,
      quantMeta: makeMeta('STANDARD'),
    };
  }

  // 3. Asymmetric News Guard — Phase 2 Post-News Window (T+5m to T+30m)
  if (calendar?.isPostNewsWindow && input.quantContext?.tickMicrostructure) {
    const postNews = evaluatePostNewsContinuation({
      activePostNewsEvents: calendar.activePostNewsEvents,
      tick: input.tick,
      m5Candles: input.quantContext.m5Candles,
      m15Candles: input.m15Candles,
      h1Candles: input.h1Candles,
      vwapContext,
      tickMicrostructure: input.quantContext.tickMicrostructure,
      maxSpreadPoints: input.maxSpreadPoints,
      nowMs,
    });

    if (postNews.isOverextended && postNews.overextendedBanner) {
      return {
        overview,
        action: 'WAIT',
        headline: postNews.overextendedBanner,
        reasons: [
          `Fase 2 Post-News (${postNews.eventTitle ?? 'USD News'}) diblokir: harga sudah > 2.2x ATR H1`,
          `RSI(14) M15: ${overview.m15Rsi14.toFixed(1)} | ATR(14) H1: $${postNews.h1Atr14.toFixed(2)}`,
        ],
        spreadOk,
        plan: null,
        quantMeta: makeMeta('OVEREXTENDED', {
          ...overextension,
          isOverextended: true,
          blockedSide: postNews.side,
          h1Atr14: postNews.h1Atr14 || overextension.h1Atr14,
          maxDirectionalAtr: postNews.extensionAtr,
          banner: postNews.overextendedBanner,
        }),
      };
    }

    if (postNews.triggered && postNews.side) {
      const pnRisk = validateTradeRisk({
        side: postNews.side,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: postNews.m5Atr14,
        supportLevel: overview.nearestSupport,
        resistanceLevel: overview.nearestResistance,
        customSlPrice: postNews.suggestedSlPrice ?? undefined,
        equityUsd: input.equityUsd,
        riskPercent: STRATEGY_CONFIG.newsGuard.postNewsRiskPercent,
        pointSize: input.pointSize,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.risk.tier1MinRrr,
      });

      if (pnRisk.passed) {
        return {
          overview,
          action: postNews.side,
          headline: `⚡ POST-NEWS MOMENTUM ${postNews.side} (Risk ${STRATEGY_CONFIG.newsGuard.postNewsRiskPercent}%)`,
          reasons: postNews.reasons,
          spreadOk,
          plan: {
            entry: pnRisk.entry,
            stopLoss: pnRisk.stopLoss,
            takeProfit1: pnRisk.takeProfit1,
            takeProfit2: pnRisk.takeProfit2,
            slDistancePrice: pnRisk.slDistanceUsd,
            slPoints: pnRisk.slPoints,
            rrr: pnRisk.rrr,
            rrrTp2: pnRisk.rrrTp2,
            recommendedLot: pnRisk.recommendedLot,
            riskUsd: pnRisk.riskUsd,
          },
          quantMeta: makeMeta('POST_NEWS_MOMENTUM'),
        };
      }
    }

    return {
      overview,
      action: 'WAIT',
      headline: `⚡ POST-NEWS WINDOW — ${postNews.rejectReason ?? 'Menunggu konfirmasi M5 & spread normal'}`,
      reasons: [
        `Event: ${postNews.eventTitle ?? 'USD News'} (T+5m s/d T+30m)`,
        `Trend H4: ${overview.h4Trend} | H1: ${overview.h1Trend} | Spread: ${input.tick.spreadPoints} pts`,
      ],
      spreadOk,
      plan: null,
      quantMeta: makeMeta('POST_NEWS_MOMENTUM'),
    };
  }

  // 4. Overextension Exhaustion Guard (Anti-FOMO > 2.5x H1 ATR from VWAP / Session Open)
  if (input.quantContext && overextension.isOverextended && overextension.banner) {
    const biasMatchesBlocked =
      (overextension.blockedSide === 'BUY' && overview.bias !== 'BEARISH BIAS') ||
      (overextension.blockedSide === 'SELL' && overview.bias !== 'BULLISH BIAS');
    if (biasMatchesBlocked) {
      return {
        overview,
        action: 'WAIT',
        headline: overextension.banner,
        reasons: [
          `Harga terlalu jauh dari VWAP/Open Sesi (${overextension.maxDirectionalAtr >= 0 ? '+' : ''}${overextension.maxDirectionalAtr.toFixed(1)} ATR H1)`,
          `Trend H4: ${overview.h4Trend} | H1: ${overview.h1Trend} | RSI(14) M15: ${overview.m15Rsi14.toFixed(1)}`,
        ],
        spreadOk,
        plan: null,
        quantMeta: makeMeta('OVEREXTENDED'),
      };
    }
  }

  // 4. Early Impulse Breakout Detector (TIER 2B — disabled during Pre-News Positioning window)
  if (
    !calendar?.isPreNewsPositioning &&
    input.quantContext?.tickMicrostructure &&
    input.quantContext?.fundamental
  ) {
    const closedH1 = input.h1Candles.length > 5 ? input.h1Candles.slice(0, -1) : input.h1Candles;
    const h4h1Sr = detectH4H1SupportResistance({
      h4Candles: input.h4Candles.length > 5 ? input.h4Candles.slice(0, -1) : input.h4Candles,
      h1Candles: closedH1,
      referencePrice: input.tick.bid,
      atr14: overview.m15Atr14,
    });
    const liqSweep = detectLiquiditySweep({
      candles: closedM15.slice(-2),
      atr14: overview.m15Atr14,
      supportLevels: [...h4h1Sr.supports, vwapContext.pdl, vwapContext.asianLow].filter(
        (v): v is number => v !== null
      ),
      resistanceLevels: [...h4h1Sr.resistances, vwapContext.pdh, vwapContext.asianHigh].filter(
        (v): v is number => v !== null
      ),
    });

    const earlyImpulse = evaluateEarlyImpulseBreakout({
      tick: input.tick,
      m5Candles: input.quantContext.m5Candles,
      m15Candles: input.m15Candles,
      h1Candles: input.h1Candles,
      vwapContext,
      sr: h4h1Sr,
      liquiditySweep: liqSweep,
      tickMicrostructure: input.quantContext.tickMicrostructure,
      fundamental: input.quantContext.fundamental,
      session,
      overextension,
      maxSpreadPoints: input.maxSpreadPoints,
      nowMs,
    });

    if (earlyImpulse.triggered && earlyImpulse.side) {
      const eiRisk = validateTradeRisk({
        side: earlyImpulse.side,
        bid: input.tick.bid,
        ask: input.tick.ask,
        spreadPoints: input.tick.spreadPoints,
        maxSpreadPoints: input.maxSpreadPoints,
        atr14: earlyImpulse.tfAtr14,
        supportLevel: overview.nearestSupport,
        resistanceLevel: overview.nearestResistance,
        customSlPrice: earlyImpulse.suggestedSlPrice ?? undefined,
        equityUsd: input.equityUsd,
        riskPercent: STRATEGY_CONFIG.earlyImpulse.riskPercent,
        pointSize: input.pointSize,
        contractSize: input.contractSize,
        minLot: input.minLot,
        maxLot: input.maxLot,
        lotStep: input.lotStep,
        minRequiredRrr: STRATEGY_CONFIG.earlyImpulse.minRequiredRrr,
      });

      if (eiRisk.passed) {
        return {
          overview,
          action: earlyImpulse.side,
          headline: `🚀 EARLY IMPULSE ${earlyImpulse.side} (${earlyImpulse.timeframe}, Risk ${STRATEGY_CONFIG.earlyImpulse.riskPercent}%)`,
          reasons: earlyImpulse.reasons,
          spreadOk,
          plan: {
            entry: eiRisk.entry,
            stopLoss: eiRisk.stopLoss,
            takeProfit1: eiRisk.takeProfit1,
            takeProfit2: eiRisk.takeProfit2,
            slDistancePrice: eiRisk.slDistanceUsd,
            slPoints: eiRisk.slPoints,
            rrr: eiRisk.rrr,
            rrrTp2: eiRisk.rrrTp2,
            recommendedLot: eiRisk.recommendedLot,
            riskUsd: eiRisk.riskUsd,
          },
          quantMeta: makeMeta('EARLY_IMPULSE'),
        };
      }
    }
  }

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

    const isPreNewsMode = Boolean(calendar?.isPreNewsPositioning);
    const effectiveRiskPercent = isPreNewsMode
      ? Math.min(STRATEGY_CONFIG.newsGuard.preNewsRiskPercent, input.riskPercent)
      : input.riskPercent;
    const vwapAlignedForPreNews =
      !isPreNewsMode ||
      (vwapContext.vwap !== null &&
        (isBuy ? input.tick.bid > vwapContext.vwap : input.tick.bid < vwapContext.vwap));

    const plan = buildAdvisoryPlanFromRiskEngine({
      side,
      tick: input.tick,
      overview,
      swingPrice: swingExtreme,
      equityUsd: input.equityUsd,
      riskPercent: effectiveRiskPercent,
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
        quantMeta: makeMeta(isPreNewsMode ? 'PRE_NEWS_POSITIONING' : 'STANDARD'),
      };
    }

    if (isPreNewsMode && !vwapAlignedForPreNews) {
      reasons.push(
        `Harga belum berada di sisi Intraday VWAP yang tepat (${vwapContext.vwap?.toFixed(2) ?? 'N/A'}) untuk Pre-News ${side}`
      );
      return {
        overview,
        action: 'WAIT',
        headline: `⏳ PRE-NEWS POSITIONING — Tunggu harga ${isBuy ? 'di atas' : 'di bawah'} VWAP`,
        reasons,
        spreadOk,
        plan: null,
        quantMeta: makeMeta('PRE_NEWS_POSITIONING'),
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
        headline: isPreNewsMode
          ? `⏳ PRE-NEWS POSITIONING ${side} (Risk ${effectiveRiskPercent}%)`
          : `REKOMENDASI ${side} — Confluence Terpenuhi`,
        reasons,
        spreadOk,
        plan,
        quantMeta: makeMeta(isPreNewsMode ? 'PRE_NEWS_POSITIONING' : 'STANDARD'),
      };
    }

    if (!isPreNewsMode && (nearEma || nearSr)) {
      reasons.push(`Harga dekat area pullback (${overview.m15Ema50}), tunggu candle konfirmasi M15`);
      return {
        overview,
        action: side,
        headline: `SIAP ${side} (Pullback Zone — Pertimbangkan Konfirmasi M15)`,
        reasons,
        spreadOk,
        plan,
        quantMeta: makeMeta('STANDARD'),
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
      quantMeta: makeMeta('STANDARD'),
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
    quantMeta: makeMeta('STANDARD'),
  };
}
