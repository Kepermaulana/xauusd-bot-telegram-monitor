import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { detectH4H1SupportResistance, SRDetectionResult } from '../indicators/srDetector.js';
import { calculateATR, getLatestDefined } from '../indicators/technical.js';
import { getServerTradingDayKey, IntradayVwapContext } from '../indicators/vwapCalculator.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  MarketTick,
  normalizeSpreadToStandardPoints,
  roundPrice,
  STANDARD_XAU_POINT_SIZE,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { WIB_TIMEZONE } from '../utils/time.js';
import { EconomicEvent } from './economicCalendar.js';
import { FundamentalAnalysisResult } from './fundamentalAnalyzer.js';
import { SessionEvaluation } from './sessionFilter.js';
import { LiquiditySweepResult } from './technicalAnalyzer.js';
import { TickMicrostructureSnapshot } from './tickMicrostructureAnalyzer.js';
import { SignalSide } from './TradeSignal.js';

export { getClosedCandlesForTimeframe };

export interface PostNewsContinuationResult {
  activeWindow: boolean;
  triggered: boolean;
  side: SignalSide | null;
  eventTitle: string | null;
  eventTimeWib: string | null;
  breakoutBar: Candle | null;
  bodyEfficiency: number;
  brokenLevel: number | null;
  h1Atr14: number;
  extensionAtr: number;
  isOverextended: boolean;
  overextendedBanner: string | null;
  spreadOk: boolean;
  m5Atr14: number;
  suggestedSlPrice: number | null;
  reasons: string[];
  rejectReason: string | null;
}

export interface OverextensionGuardResult {
  isOverextended: boolean;
  blockedSide: SignalSide | null;
  h1Atr14: number;
  vwapAtrDistance: number | null;
  sessionOpenPrice: number | null;
  sessionOpenAtrDistance: number | null;
  maxDirectionalAtr: number;
  banner: string | null;
}

export interface EarlyImpulseEvaluation {
  triggered: boolean;
  side: SignalSide | null;
  timeframe: 'M5' | 'M15';
  breakoutBar: Candle | null;
  brokenLevel: number | null;
  brokenLevelLabel: string | null;
  hadCompression: boolean;
  hadOpposingSweep: boolean;
  bodyEfficiency: number;
  atrMultiple: number;
  tfAtr14: number;
  suggestedSlPrice: number | null;
  reasons: string[];
  failedReasons: string[];
}

const WIB_HM_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: WIB_TIMEZONE,
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function getWibMinutesOfDay(timeMs: number): number {
  const parts = WIB_HM_FORMATTER.formatToParts(new Date(timeMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const rawHour = Number(map.get('hour') ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get('minute') ?? '0');
  return hour * 60 + minute;
}

export function computeCandleBodyEfficiency(candle: Candle): number {
  const range = candle.high - candle.low;
  if (range <= 1e-9) {
    return 0;
  }
  return roundPrice(Math.abs(candle.close - candle.open) / range, 3);
}

function resolveSessionStartMinutes(session: SessionEvaluation): number {
  switch (session.session) {
    case 'LONDON_KILLZONE':
      return 14 * 60;
    case 'NY_OVERLAP_KILLZONE':
      return 19 * 60;
    case 'ASIAN_RANGE':
      return 6 * 60;
    case 'LATE_NY':
      return 19 * 60;
    case 'ROLLOVER_BLACKOUT':
      return 4 * 60;
  }
}

function findActiveSessionOpenPrice(
  candles: Candle[],
  session: SessionEvaluation,
  nowMs: number
): number | null {
  if (candles.length === 0) {
    return null;
  }
  const todayKey = getServerTradingDayKey(nowMs);
  const startMin = resolveSessionStartMinutes(session);
  const sessionBars = candles.filter((c) => {
    if (getServerTradingDayKey(c.timeMs) !== todayKey) {
      return false;
    }
    return getWibMinutesOfDay(c.timeMs) >= startMin;
  });

  if (sessionBars.length > 0) {
    return roundPrice(sessionBars[0].open, 2);
  }
  return null;
}

/**
 * Rule 2: Overextension Exhaustion Guard (Anti-FOMO Pucuk).
 * Measures price extension from Intraday VWAP and active Session Open in H1 ATR(14) units.
 * Blocks new directional entries when extension exceeds 2.5 * H1 ATR(14).
 */
export function evaluateOverextensionGuard(params: {
  price: number;
  h1Candles: Candle[];
  m15Candles: Candle[];
  vwapContext: IntradayVwapContext;
  session: SessionEvaluation;
  nowMs: number;
  preferredSide?: SignalSide | null;
}): OverextensionGuardResult {
  const closedH1 = getClosedCandlesForTimeframe(params.h1Candles, TIMEFRAME_MS.H1, params.nowMs);
  const closedM15 = getClosedCandlesForTimeframe(
    params.m15Candles,
    TIMEFRAME_MS.M15,
    params.nowMs
  );

  const h1AtrRaw = getLatestDefined(
    calculateATR(closedH1, STRATEGY_CONFIG.indicators.atrPeriod)
  );
  const m15AtrFallback = getLatestDefined(
    calculateATR(closedM15, STRATEGY_CONFIG.indicators.atrPeriod)
  );
  const h1Atr14 = roundPrice(h1AtrRaw ?? (m15AtrFallback ? m15AtrFallback * 2 : 5.0), 2);

  const sessionOpenPrice = findActiveSessionOpenPrice(
    closedM15.length > 0 ? closedM15 : closedH1,
    params.session,
    params.nowMs
  );

  const vwapAtrDistance =
    params.vwapContext.vwap !== null && h1Atr14 > 0
      ? roundPrice((params.price - params.vwapContext.vwap) / h1Atr14, 2)
      : null;

  const sessionOpenAtrDistance =
    sessionOpenPrice !== null && h1Atr14 > 0
      ? roundPrice((params.price - sessionOpenPrice) / h1Atr14, 2)
      : null;

  const limit = STRATEGY_CONFIG.overextension.maxH1AtrFromVwapOrSessionOpen;
  const upVwap = vwapAtrDistance ?? 0;
  const upOpen = sessionOpenAtrDistance ?? 0;
  const maxUpAtr = Math.max(upVwap, upOpen);
  const maxDownAtr = Math.min(upVwap, upOpen);

  let blockedSide: SignalSide | null = null;
  let maxDirectionalAtr = 0;

  if (maxUpAtr > limit && params.preferredSide !== 'SELL') {
    blockedSide = 'BUY';
    maxDirectionalAtr = roundPrice(maxUpAtr, 1);
  } else if (Math.abs(maxDownAtr) > limit && maxDownAtr < 0 && params.preferredSide !== 'BUY') {
    blockedSide = 'SELL';
    maxDirectionalAtr = roundPrice(maxDownAtr, 1);
  }

  const isOverextended = blockedSide !== null;
  let banner: string | null = null;

  if (isOverextended) {
    const vwapExceeds =
      vwapAtrDistance !== null &&
      ((blockedSide === 'BUY' && vwapAtrDistance > limit) ||
        (blockedSide === 'SELL' && vwapAtrDistance < -limit));
    const displayAtr = vwapExceeds && vwapAtrDistance !== null ? vwapAtrDistance : maxDirectionalAtr;
    const sign = displayAtr >= 0 ? '+' : '';
    const anchorName = vwapExceeds ? 'VWAP' : 'Open Sesi';
    banner = `🛑 OVEREXTENDED (${sign}${displayAtr.toFixed(1)} ATR dari ${anchorName}) — DILARANG KEJAR HARGA, TUNGGU KONSOLIDASI / PULLBACK`;
  }

  return {
    isOverextended,
    blockedSide,
    h1Atr14,
    vwapAtrDistance,
    sessionOpenPrice,
    sessionOpenAtrDistance,
    maxDirectionalAtr,
    banner,
  };
}

function detectRecentSweepInWindow(
  priorBars: Candle[],
  side: SignalSide,
  levels: Array<number | null>
): boolean {
  const validLevels = levels.filter((lvl): lvl is number => lvl !== null && Number.isFinite(lvl));
  if (validLevels.length === 0 || priorBars.length === 0) {
    return false;
  }

  for (const bar of priorBars) {
    for (const lvl of validLevels) {
      if (side === 'BUY' && bar.low < lvl && bar.close >= lvl) {
        return true;
      }
      if (side === 'SELL' && bar.high > lvl && bar.close <= lvl) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Rule 1: Early Impulse Breakout Detector (TIER 2B — MOMENTUM EXPANSION).
 * Captures high-conviction London/NY breakouts early before overextension occurs.
 */
export function evaluateEarlyImpulseBreakout(params: {
  tick: MarketTick;
  m5Candles?: Candle[];
  m15Candles: Candle[];
  h1Candles: Candle[];
  vwapContext: IntradayVwapContext;
  sr: SRDetectionResult;
  liquiditySweep: LiquiditySweepResult;
  tickMicrostructure: TickMicrostructureSnapshot;
  fundamental: FundamentalAnalysisResult;
  session: SessionEvaluation;
  overextension: OverextensionGuardResult;
  maxSpreadPoints: number;
  pointSize?: number;
  digits?: number;
  nowMs: number;
}): EarlyImpulseEvaluation {
  const cfg = STRATEGY_CONFIG.earlyImpulse;
  const pointSize = params.pointSize ?? STANDARD_XAU_POINT_SIZE;
  const digits = params.digits ?? 2;
  const useM5 = Boolean(params.m5Candles && params.m5Candles.length >= 20);
  const timeframe: 'M5' | 'M15' = useM5 ? 'M5' : 'M15';
  const rawBars = useM5 ? params.m5Candles! : params.m15Candles;
  const tfMs = useM5 ? TIMEFRAME_MS.M5 : TIMEFRAME_MS.M15;

  const emptyResult = (reason: string): EarlyImpulseEvaluation => ({
    triggered: false,
    side: null,
    timeframe,
    breakoutBar: null,
    brokenLevel: null,
    brokenLevelLabel: null,
    hadCompression: false,
    hadOpposingSweep: false,
    bodyEfficiency: 0,
    atrMultiple: 0,
    tfAtr14: 0,
    suggestedSlPrice: null,
    reasons: [],
    failedReasons: [reason],
  });

  if (
    params.session.isBlackout ||
    (params.session.session !== 'LONDON_KILLZONE' &&
      params.session.session !== 'NY_OVERLAP_KILLZONE')
  ) {
    return emptyResult('Early Impulse hanya aktif di London Killzone / NY Overlap WIB');
  }

  const closedBars = getClosedCandlesForTimeframe(rawBars, tfMs, params.nowMs);
  if (closedBars.length < 16) {
    return emptyResult(`Candle closed ${timeframe} belum cukup (${closedBars.length}/16)`);
  }

  const breakoutBar = closedBars[closedBars.length - 1];
  const prevBar = closedBars[closedBars.length - 2];
  const priorHistory = closedBars.slice(0, -1);

  const normalAtrRaw =
    getLatestDefined(calculateATR(priorHistory, STRATEGY_CONFIG.indicators.atrPeriod)) ??
    getLatestDefined(calculateATR(closedBars, STRATEGY_CONFIG.indicators.atrPeriod));
  const tfAtr14 = roundPrice(normalAtrRaw ?? 2.0, 2);

  const barRange = breakoutBar.high - breakoutBar.low;
  const bodyEfficiency = computeCandleBodyEfficiency(breakoutBar);
  const atrMultiple = tfAtr14 > 0 ? roundPrice(barRange / tfAtr14, 2) : 0;

  if (bodyEfficiency < cfg.minBodyEfficiency) {
    return {
      ...emptyResult(
        `Body Efficiency ${timeframe} ${bodyEfficiency.toFixed(2)} < ${cfg.minBodyEfficiency}`
      ),
      breakoutBar,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  if (atrMultiple < cfg.minAtrMultiplier || atrMultiple > cfg.maxAtrMultiplier) {
    return {
      ...emptyResult(
        `Ukuran candle ${timeframe} ${atrMultiple.toFixed(2)}x ATR di luar rentang ${cfg.minAtrMultiplier}x–${cfg.maxAtrMultiplier}x`
      ),
      breakoutBar,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  const candidateSide: SignalSide | null =
    breakoutBar.close > breakoutBar.open
      ? 'BUY'
      : breakoutBar.close < breakoutBar.open
        ? 'SELL'
        : null;

  if (!candidateSide) {
    return emptyResult(`Candle ${timeframe} netral (Doji)`);
  }

  // Evaluate compression or opposite-side sweep before the breakout candle
  const compressionWindow = priorHistory.slice(-cfg.compressionLookbackBars);
  const avgPriorRange =
    compressionWindow.length > 0
      ? compressionWindow.reduce((sum, b) => sum + (b.high - b.low), 0) / compressionWindow.length
      : tfAtr14;
  const hadCompression =
    compressionWindow.length >= 3 && avgPriorRange <= tfAtr14 * cfg.compressionMaxAtrRatio;

  const sweepLookback = priorHistory.slice(-8);
  const hadOpposingSweep =
    (params.liquiditySweep.confirmed && params.liquiditySweep.side === candidateSide) ||
    detectRecentSweepInWindow(
      sweepLookback,
      candidateSide,
      candidateSide === 'BUY'
        ? [params.vwapContext.asianLow, params.vwapContext.vwap, params.sr.nearestSupport]
        : [params.vwapContext.asianHigh, params.vwapContext.vwap, params.sr.nearestResistance]
    );

  if (!hadCompression && !hadOpposingSweep) {
    return {
      ...emptyResult('Belum ada kompresi volatilitas / liquidity sweep sebelum breakout'),
      breakoutBar,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  // Structural breakout check against Asian High/Low, Intraday VWAP, or H1 S/R
  const closedH1 = getClosedCandlesForTimeframe(
    params.h1Candles,
    TIMEFRAME_MS.H1,
    params.nowMs
  );
  const h1SrAtOrigin = detectH4H1SupportResistance({
    h4Candles: [],
    h1Candles: closedH1,
    referencePrice: prevBar.close,
    atr14: tfAtr14,
  });

  const candidateLevels: Array<{ label: string; level: number | null }> =
    candidateSide === 'BUY'
      ? [
          { label: 'Asian High', level: params.vwapContext.asianHigh },
          { label: 'Intraday VWAP', level: params.vwapContext.vwap },
          { label: 'Resistance H1', level: h1SrAtOrigin.nearestResistance ?? params.sr.nearestResistance },
        ]
      : [
          { label: 'Asian Low', level: params.vwapContext.asianLow },
          { label: 'Intraday VWAP', level: params.vwapContext.vwap },
          { label: 'Support H1', level: h1SrAtOrigin.nearestSupport ?? params.sr.nearestSupport },
        ];

  let brokenLevel: number | null = null;
  let brokenLevelLabel: string | null = null;

  for (const item of candidateLevels) {
    if (item.level === null) {
      continue;
    }
    const brokeUp =
      candidateSide === 'BUY' &&
      breakoutBar.close > item.level &&
      (breakoutBar.open <= item.level || prevBar.close <= item.level);
    const brokeDown =
      candidateSide === 'SELL' &&
      breakoutBar.close < item.level &&
      (breakoutBar.open >= item.level || prevBar.close >= item.level);

    if (brokeUp || brokeDown) {
      brokenLevel = item.level;
      brokenLevelLabel = item.label;
      break;
    }
  }

  if (brokenLevel === null || !brokenLevelLabel) {
    return {
      ...emptyResult(
        `Candle ${timeframe} belum menutup breakout di ${candidateSide === 'BUY' ? 'atas' : 'bawah'} Asian High/Low, VWAP, atau S/R H1`
      ),
      breakoutBar,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  // Live Tick Velocity (or closed candle volume expansion on periodic polling), Directional Pressure & Spread Safety
  const micro = params.tickMicrostructure;
  const standardSpreadPoints = normalizeSpreadToStandardPoints(params.tick.spreadPoints, pointSize);
  if (micro.isSpreadAnomaly || standardSpreadPoints > params.maxSpreadPoints) {
    return {
      ...emptyResult(
        micro.spreadAnomalyReason ??
          `Spread ${standardSpreadPoints} pts > batas ${params.maxSpreadPoints} pts`
      ),
      breakoutBar,
      brokenLevel,
      brokenLevelLabel,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  const priorVolumes = priorHistory
    .slice(-10)
    .map((b) => b.volume)
    .filter((v) => v > 0);
  const avgPriorVolume =
    priorVolumes.length >= 3
      ? priorVolumes.reduce((sum, v) => sum + v, 0) / priorVolumes.length
      : 0;
  const hasCandleVolumeSpike =
    avgPriorVolume > 0 && breakoutBar.volume >= avgPriorVolume * 1.5;

  const velocityPassed =
    (micro.sampleCount >= 3 && micro.velocityRatio >= cfg.minTickVelocityRatio) ||
    hasCandleVolumeSpike;

  if (!velocityPassed) {
    return {
      ...emptyResult(
        `Tick velocity ${micro.velocityRatio.toFixed(2)}x < ${cfg.minTickVelocityRatio}x (sample ${micro.sampleCount})`
      ),
      breakoutBar,
      brokenLevel,
      brokenLevelLabel,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  const pressureAligned =
    candidateSide === 'BUY'
      ? micro.netTickPressure >= cfg.minNetTickPressure
      : micro.netTickPressure <= -cfg.minNetTickPressure;
  const pressureOpposed =
    candidateSide === 'BUY'
      ? micro.netTickPressure <= -cfg.minNetTickPressure
      : micro.netTickPressure >= cfg.minNetTickPressure;

  if (!pressureAligned && !(hasCandleVolumeSpike && !pressureOpposed)) {
    return {
      ...emptyResult(
        `Net tick pressure (${micro.netTickPressure.toFixed(2)}) belum mengonfirmasi ${candidateSide}`
      ),
      breakoutBar,
      brokenLevel,
      brokenLevelLabel,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  // Macro / DXY opposition guard
  const fundOpposed =
    candidateSide === 'BUY'
      ? params.fundamental.score <= -cfg.maxFundamentalOpposingScore ||
        (params.fundamental.dxy.trend === 'STRENGTHENING' &&
          (params.fundamental.dxy.changePercent ?? 0) >= cfg.maxDxyOpposingChangePercent)
      : params.fundamental.score >= cfg.maxFundamentalOpposingScore ||
        (params.fundamental.dxy.trend === 'WEAKENING' &&
          (params.fundamental.dxy.changePercent ?? 0) <= -cfg.maxDxyOpposingChangePercent);

  if (fundOpposed) {
    return {
      ...emptyResult(
        `Fundamental/DXY berlawanan keras (Skor ${params.fundamental.score}/3, DXY ${params.fundamental.dxy.trend})`
      ),
      breakoutBar,
      brokenLevel,
      brokenLevelLabel,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  // Rule 2 Overextension Guard
  if (params.overextension.isOverextended && params.overextension.blockedSide === candidateSide) {
    return {
      ...emptyResult(
        params.overextension.banner ?? 'Harga sudah overextended dari VWAP / Open Sesi'
      ),
      breakoutBar,
      brokenLevel,
      brokenLevelLabel,
      hadCompression,
      hadOpposingSweep,
      bodyEfficiency,
      atrMultiple,
      tfAtr14,
    };
  }

  const entry = candidateSide === 'BUY' ? params.tick.ask : params.tick.bid;
  const slDist = Math.max(STRATEGY_CONFIG.risk.slFallbackMinUsd, tfAtr14 * cfg.slAtrMultiplier);
  const suggestedSlPrice =
    candidateSide === 'BUY'
      ? roundPrice(entry - slDist, digits)
      : roundPrice(entry + slDist, digits);

  const volumeRatio =
    avgPriorVolume > 0 ? roundPrice(breakoutBar.volume / avgPriorVolume, 2) : 0;
  const reasons = [
    `Breakout ${timeframe} menembus ${brokenLevelLabel} (${brokenLevel.toFixed(digits)})`,
    ...(hadOpposingSweep ? ['Didahului Liquidity Sweep sisi berlawanan'] : []),
    ...(hadCompression ? ['Didahului kompresi volatilitas'] : []),
    `Conviction ${timeframe}: Body Efficiency ${(bodyEfficiency * 100).toFixed(0)}%, Range ${atrMultiple.toFixed(2)}x ATR(14)`,
    hasCandleVolumeSpike && micro.velocityRatio < cfg.minTickVelocityRatio
      ? `Volume Breakout ${volumeRatio.toFixed(2)}x rata-rata | Net Pressure ${micro.netTickPressure >= 0 ? '+' : ''}${micro.netTickPressure.toFixed(2)}`
      : `Tick Velocity ${micro.velocityRatio.toFixed(2)}x | Net Pressure ${micro.netTickPressure >= 0 ? '+' : ''}${micro.netTickPressure.toFixed(2)}`,
  ];

  return {
    triggered: true,
    side: candidateSide,
    timeframe,
    breakoutBar,
    brokenLevel,
    brokenLevelLabel,
    hadCompression,
    hadOpposingSweep,
    bodyEfficiency,
    atrMultiple,
    tfAtr14,
    suggestedSlPrice,
    reasons,
    failedReasons: [],
  };
}

/**
 * Asymmetric News Guard Phase 2: Post-News Continuation Window (T+5m to T+30m).
 * Allows 0.5% risk momentum entries only when spread normalized (<= max & <= 1.5x median),
 * at least 1 closed M5 candle post-release broke pre-news structure with Body Efficiency >= 0.65,
 * and price remains within 2.2x H1 ATR of Intraday VWAP and pre-news price.
 */
export function evaluatePostNewsContinuation(params: {
  activePostNewsEvents: EconomicEvent[];
  tick: MarketTick;
  m5Candles?: Candle[];
  m15Candles: Candle[];
  h1Candles: Candle[];
  vwapContext: IntradayVwapContext;
  tickMicrostructure: TickMicrostructureSnapshot;
  maxSpreadPoints: number;
  pointSize?: number;
  digits?: number;
  nowMs: number;
}): PostNewsContinuationResult {
  const cfg = STRATEGY_CONFIG.newsGuard;
  const pointSize = params.pointSize ?? STANDARD_XAU_POINT_SIZE;
  const digits = params.digits ?? 2;
  const event = params.activePostNewsEvents[params.activePostNewsEvents.length - 1];

  const baseEmpty = (rejectReason: string | null): PostNewsContinuationResult => ({
    activeWindow: Boolean(event),
    triggered: false,
    side: null,
    eventTitle: event?.title ?? null,
    eventTimeWib: event?.timeWib ?? null,
    breakoutBar: null,
    bodyEfficiency: 0,
    brokenLevel: null,
    h1Atr14: 0,
    extensionAtr: 0,
    isOverextended: false,
    overextendedBanner: null,
    spreadOk: false,
    m5Atr14: 0,
    suggestedSlPrice: null,
    reasons: [],
    rejectReason,
  });

  if (!event) {
    return baseEmpty(null);
  }

  // 1. Spread normalization check (<= maxSpreadPoints AND <= 1.5x 15m median spread)
  const micro = params.tickMicrostructure;
  const standardSpreadPoints = normalizeSpreadToStandardPoints(params.tick.spreadPoints, pointSize);
  const dynamicSpreadLimit =
    micro.medianSpreadPoints > 0 && micro.sampleCount >= 3
      ? roundPrice(micro.medianSpreadPoints * cfg.postNewsMaxMedianSpreadRatio, 1)
      : params.maxSpreadPoints;
  const exceedsMax = standardSpreadPoints > params.maxSpreadPoints;
  const exceedsMedianRatio =
    micro.sampleCount >= 3 &&
    micro.medianSpreadPoints > 0 &&
    standardSpreadPoints > dynamicSpreadLimit;

  if (exceedsMax || exceedsMedianRatio || micro.isSpreadAnomaly) {
    const reason = exceedsMax
      ? `Spread pasca-berita masih lebar (${standardSpreadPoints} > ${params.maxSpreadPoints} pts)`
      : exceedsMedianRatio
        ? `Spread pasca-berita ${standardSpreadPoints} pts > ${cfg.postNewsMaxMedianSpreadRatio}x median (${micro.medianSpreadPoints} pts)`
        : micro.spreadAnomalyReason ?? 'Spread anomaly pasca-berita';
    return baseEmpty(reason);
  }

  // 2. At least 1 closed M5 candle after news release with Body Efficiency >= 0.65 breaking pre-news structure
  const closedM5 = getClosedCandlesForTimeframe(
    params.m5Candles ?? [],
    TIMEFRAME_MS.M5,
    params.nowMs
  );
  if (closedM5.length < 4) {
    return {
      ...baseEmpty('Candle closed M5 pasca-berita belum tersedia'),
      spreadOk: true,
    };
  }

  const preNewsM5 = closedM5.filter((c) => c.timeMs < event.timeMs);
  const postNewsM5 = closedM5.filter((c) => c.timeMs >= event.timeMs);

  if (postNewsM5.length === 0) {
    return {
      ...baseEmpty('Menunggu minimal 1 closed candle M5 setelah rilis berita'),
      spreadOk: true,
    };
  }

  const preWindow = preNewsM5.slice(-12);
  if (preWindow.length === 0) {
    return {
      ...baseEmpty('Struktur M5 pra-rilis berita tidak tersedia'),
      spreadOk: true,
    };
  }

  const preNewsHigh = Math.max(...preWindow.map((c) => c.high));
  const preNewsLow = Math.min(...preWindow.map((c) => c.low));
  const preNewsPrice = preWindow[preWindow.length - 1].close;

  let matchedBar: Candle | null = null;
  let matchedSide: SignalSide | null = null;
  let matchedEff = 0;
  let brokenLevel: number | null = null;

  for (let i = postNewsM5.length - 1; i >= 0; i--) {
    const bar = postNewsM5[i];
    const eff = computeCandleBodyEfficiency(bar);
    if (eff < cfg.postNewsMinBodyEfficiency) {
      continue;
    }
    if (bar.close > bar.open && bar.close > preNewsHigh) {
      matchedBar = bar;
      matchedSide = 'BUY';
      matchedEff = eff;
      brokenLevel = roundPrice(preNewsHigh, 2);
      break;
    }
    if (bar.close < bar.open && bar.close < preNewsLow) {
      matchedBar = bar;
      matchedSide = 'SELL';
      matchedEff = eff;
      brokenLevel = roundPrice(preNewsLow, 2);
      break;
    }
  }

  if (!matchedBar || !matchedSide || brokenLevel === null) {
    const latestEff = computeCandleBodyEfficiency(postNewsM5[postNewsM5.length - 1]);
    return {
      ...baseEmpty(
        `Belum ada closed M5 pasca-berita menembus struktur pra-rilis (${preNewsLow.toFixed(2)}–${preNewsHigh.toFixed(2)}) dengan Body Efficiency >= ${cfg.postNewsMinBodyEfficiency} (terakhir: ${latestEff.toFixed(2)})`
      ),
      spreadOk: true,
      bodyEfficiency: latestEff,
    };
  }

  // 3. Post-News Overextension Guard (<= 2.2 * H1 ATR(14) from Intraday VWAP & pre-news price)
  const closedH1 = getClosedCandlesForTimeframe(
    params.h1Candles,
    TIMEFRAME_MS.H1,
    params.nowMs
  );
  const closedM15 = getClosedCandlesForTimeframe(
    params.m15Candles,
    TIMEFRAME_MS.M15,
    params.nowMs
  );
  const h1AtrRaw = getLatestDefined(calculateATR(closedH1, STRATEGY_CONFIG.indicators.atrPeriod));
  const m15AtrFallback = getLatestDefined(
    calculateATR(closedM15, STRATEGY_CONFIG.indicators.atrPeriod)
  );
  const h1Atr14 = roundPrice(h1AtrRaw ?? (m15AtrFallback ? m15AtrFallback * 2 : 5.0), 2);

  const currentPrice = matchedSide === 'BUY' ? params.tick.ask : params.tick.bid;
  const vwapDistAtr =
    params.vwapContext.vwap !== null && h1Atr14 > 0
      ? Math.abs(currentPrice - params.vwapContext.vwap) / h1Atr14
      : 0;
  const preNewsDistAtr = h1Atr14 > 0 ? Math.abs(currentPrice - preNewsPrice) / h1Atr14 : 0;
  const extensionAtr = roundPrice(Math.max(vwapDistAtr, preNewsDistAtr), 2);

  if (extensionAtr > cfg.postNewsMaxH1AtrExtension) {
    const signedAtr =
      matchedSide === 'BUY' ? `+${extensionAtr.toFixed(1)}` : `-${extensionAtr.toFixed(1)}`;
    const banner = `🛑 OVEREXTENDED (${signedAtr} ATR dari VWAP / Pra-Rilis) — DILARANG KEJAR HARGA, TUNGGU KONSOLIDASI / PULLBACK`;
    return {
      activeWindow: true,
      triggered: false,
      side: matchedSide,
      eventTitle: event.title,
      eventTimeWib: event.timeWib,
      breakoutBar: matchedBar,
      bodyEfficiency: matchedEff,
      brokenLevel,
      h1Atr14,
      extensionAtr,
      isOverextended: true,
      overextendedBanner: banner,
      spreadOk: true,
      m5Atr14: 0,
      suggestedSlPrice: null,
      reasons: [],
      rejectReason: banner,
    };
  }

  const m5Atr14 = roundPrice(
    getLatestDefined(calculateATR(preNewsM5, STRATEGY_CONFIG.indicators.atrPeriod)) ??
      getLatestDefined(calculateATR(closedM5, STRATEGY_CONFIG.indicators.atrPeriod)) ??
      2.0,
    2
  );
  const entry = matchedSide === 'BUY' ? params.tick.ask : params.tick.bid;
  const slDist = Math.max(STRATEGY_CONFIG.risk.slFallbackMinUsd, m5Atr14);
  const suggestedSlPrice =
    matchedSide === 'BUY'
      ? roundPrice(entry - slDist, digits)
      : roundPrice(entry + slDist, digits);

  const reasons = [
    `⚡ POST-NEWS MOMENTUM pasca ${event.title} (${event.timeWib})`,
    `Closed M5 menembus struktur pra-rilis (${brokenLevel.toFixed(digits)}) | Body Efficiency ${(matchedEff * 100).toFixed(0)}%`,
    `Spread normal (${standardSpreadPoints} pts <= ${dynamicSpreadLimit} pts) | Ekstensi aman ${extensionAtr.toFixed(2)}x H1 ATR (<= ${cfg.postNewsMaxH1AtrExtension}x)`,
  ];

  return {
    activeWindow: true,
    triggered: true,
    side: matchedSide,
    eventTitle: event.title,
    eventTimeWib: event.timeWib,
    breakoutBar: matchedBar,
    bodyEfficiency: matchedEff,
    brokenLevel,
    h1Atr14,
    extensionAtr,
    isOverextended: false,
    overextendedBanner: null,
    spreadOk: true,
    m5Atr14,
    suggestedSlPrice,
    reasons,
    rejectReason: null,
  };
}
