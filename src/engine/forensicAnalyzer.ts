import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { detectH4H1SupportResistance } from '../indicators/srDetector.js';
import { calculateATR, getLatestDefined } from '../indicators/technical.js';
import { computeIntradayVwapContext } from '../indicators/vwapCalculator.js';
import { DxySnapshot } from '../providers/dxyProvider.js';
import { Candle, roundPrice } from '../providers/IMarketDataProvider.js';
import { getWibDateParts, WIB_TIMEZONE } from '../utils/time.js';
import {
  formatDualWibMt5Clock,
  normalizeForensicWindowInput,
} from '../utils/timeNormalizer.js';
import { EconomicEvent } from './economicCalendar.js';
import { computeCandleBodyEfficiency } from './impulseBreakout.js';
import { SignalSide } from './TradeSignal.js';

export interface ForensicWindowRange {
  raw: string;
  mt5Window: string;
  dualWindowLabel: string;
  startMinutes: number;
  endMinutes: number;
  startLabel: string;
  endLabel: string;
}

export interface ForensicAccelerationCandle {
  timeframe: 'M1' | 'M5' | 'M15';
  timeWib: string;
  open: number;
  high: number;
  low: number;
  close: number;
  rangeUsd: number;
  bodyUsd: number;
  bodyEfficiency: number;
  volume: number;
}

export interface ForensicReport {
  available: boolean;
  reason?: string;
  symbol: string;
  dateKey: string;
  windowLabel: string;
  granularityUsed: 'M1' | 'M5' | 'M15';
  candlesAnalyzed: number;
  anatomy: {
    openPrice: number;
    sweepLow: number;
    sweepLowTimeWib: string;
    windowHigh: number;
    windowHighTimeWib: string;
    closePrice: number;
    totalRangeUsd: number;
    totalRangePct: number;
    netChangeUsd: number;
    netChangePct: number;
    dominantSide: SignalSide;
    maxAcceleration: ForensicAccelerationCandle;
  };
  structure: {
    vwapBeforeWindow: number | null;
    asianHigh: number | null;
    asianLow: number | null;
    h1Resistance: number | null;
    h1Support: number | null;
    preMidpointSweep: {
      detected: boolean;
      sweptLevelLabel: string | null;
      sweptLevelPrice: number | null;
      extremePrice: number | null;
      timeWib: string | null;
    };
    breakoutBos: {
      detected: boolean;
      levelLabel: string | null;
      levelPrice: number | null;
      breakClosePrice: number | null;
      timeWib: string | null;
    };
  };
  microstructure: {
    normalTfAtr14: number;
    h1Atr14: number;
    atrRatio: number;
    bodyEfficiency: number;
    baselineAvgVolume: number;
    triggerVolume: number;
    volumeSpikeRatio: number;
    dxySummary: string;
    nearbyNews: string[];
  };
  optimalMath: {
    side: SignalSide;
    optimalEntryPrice: number;
    optimalEntryTimeWib: string | null;
    stopLoss: number;
    takeProfit1: number;
    takeProfit2: number;
    rrr: number;
    overextendedThresholdPrice: number | null;
    reachedOverextendedInWindow: boolean;
  };
}

const WIB_DAY_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: WIB_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function formatWibClockShort(timeMs: number): string {
  return formatDualWibMt5Clock(timeMs);
}

function getWibDateAndMinutes(timeMs: number): { dateKey: string; minutesOfDay: number } {
  const parts = getWibDateParts(timeMs);
  return { dateKey: parts.dateKey, minutesOfDay: parts.minutesOfDay };
}

export function parseForensicWindowArg(
  raw?: string,
  forceServerTime = false
): ForensicWindowRange {
  const normalized = normalizeForensicWindowInput(raw, forceServerTime);
  const [startLabel, endLabel] = normalized.wibWindow.split('-');

  return {
    raw: normalized.wibWindow,
    mt5Window: normalized.mt5Window,
    dualWindowLabel: normalized.dualWindowLabel,
    startMinutes: normalized.startMinutesWib,
    endMinutes: normalized.endMinutesWib,
    startLabel,
    endLabel,
  };
}

function candleOverlapsWibWindow(
  candle: Candle,
  tfMinutes: number,
  dateKey: string,
  startMin: number,
  endMin: number
): boolean {
  const start = getWibDateAndMinutes(candle.timeMs);
  if (start.dateKey !== dateKey) {
    return false;
  }
  const barStartMin = start.minutesOfDay;
  const barEndMin = barStartMin + tfMinutes;
  // Exclude bars whose open time is at or after endMin (e.g. 20:40 bar covers 20:40..20:41 outside 20:20-20:40)
  if (tfMinutes <= 5) {
    return barStartMin >= startMin && barStartMin < endMin;
  }
  return barEndMin > startMin && barStartMin < endMin;
}

/**
 * Performs forensic microstructure & structural analysis on a target WIB candle window.
 */
export function analyzeForensicWindow(params: {
  symbol: string;
  windowInput?: string;
  forceServerTime?: boolean;
  m1Candles: Candle[];
  m5Candles: Candle[];
  m15Candles: Candle[];
  h1Candles: Candle[];
  d1Candles?: Candle[];
  dxy?: DxySnapshot;
  calendarEvents?: EconomicEvent[];
  targetDateKey?: string;
}): ForensicReport {
  const range = parseForensicWindowArg(params.windowInput, params.forceServerTime);
  const windowLabel = range.dualWindowLabel;

  const candidates: Array<{ tf: 'M1' | 'M5' | 'M15'; tfMin: number; candles: Candle[] }> = [
    { tf: 'M1', tfMin: 1, candles: [...params.m1Candles].sort((a, b) => a.timeMs - b.timeMs) },
    { tf: 'M5', tfMin: 5, candles: [...params.m5Candles].sort((a, b) => a.timeMs - b.timeMs) },
    { tf: 'M15', tfMin: 15, candles: [...params.m15Candles].sort((a, b) => a.timeMs - b.timeMs) },
  ];

  let chosenTf: 'M1' | 'M5' | 'M15' = 'M15';
  let chosenDateKey = params.targetDateKey ?? WIB_DAY_FORMATTER.format(new Date());
  let windowCandles: Candle[] = [];
  let allTfCandles: Candle[] = [];

  for (const cand of candidates) {
    if (cand.candles.length === 0) {
      continue;
    }
    const distinctDates = Array.from(
      new Set(cand.candles.map((c) => getWibDateAndMinutes(c.timeMs).dateKey))
    ).sort();

    const datesToTry = params.targetDateKey
      ? [params.targetDateKey]
      : [...distinctDates].reverse();

    for (const dKey of datesToTry) {
      const matched = cand.candles.filter((c) =>
        candleOverlapsWibWindow(c, cand.tfMin, dKey, range.startMinutes, range.endMinutes)
      );
      if (matched.length > 0) {
        chosenTf = cand.tf;
        chosenDateKey = dKey;
        windowCandles = matched;
        allTfCandles = cand.candles;
        break;
      }
    }

    if (windowCandles.length > 0) {
      break;
    }
  }

  if (windowCandles.length === 0) {
    const emptyAccel: ForensicAccelerationCandle = {
      timeframe: chosenTf,
      timeWib: 'N/A',
      open: 0,
      high: 0,
      low: 0,
      close: 0,
      rangeUsd: 0,
      bodyUsd: 0,
      bodyEfficiency: 0,
      volume: 0,
    };
    return {
      available: false,
      reason: `Data candle historis belum mencakup rentang ${chosenDateKey} ${windowLabel}. Pastikan koneksi feed data aktif atau coba rentang waktu yang tersedia di buffer.`,
      symbol: params.symbol,
      dateKey: chosenDateKey,
      windowLabel,
      granularityUsed: chosenTf,
      candlesAnalyzed: 0,
      anatomy: {
        openPrice: 0,
        sweepLow: 0,
        sweepLowTimeWib: 'N/A',
        windowHigh: 0,
        windowHighTimeWib: 'N/A',
        closePrice: 0,
        totalRangeUsd: 0,
        totalRangePct: 0,
        netChangeUsd: 0,
        netChangePct: 0,
        dominantSide: 'BUY',
        maxAcceleration: emptyAccel,
      },
      structure: {
        vwapBeforeWindow: null,
        asianHigh: null,
        asianLow: null,
        h1Resistance: null,
        h1Support: null,
        preMidpointSweep: {
          detected: false,
          sweptLevelLabel: null,
          sweptLevelPrice: null,
          extremePrice: null,
          timeWib: null,
        },
        breakoutBos: {
          detected: false,
          levelLabel: null,
          levelPrice: null,
          breakClosePrice: null,
          timeWib: null,
        },
      },
      microstructure: {
        normalTfAtr14: 0,
        h1Atr14: 0,
        atrRatio: 0,
        bodyEfficiency: 0,
        baselineAvgVolume: 0,
        triggerVolume: 0,
        volumeSpikeRatio: 0,
        dxySummary: params.dxy ? `${params.dxy.trend} (${params.dxy.price ?? 'N/A'})` : 'N/A',
        nearbyNews: [],
      },
      optimalMath: {
        side: 'BUY',
        optimalEntryPrice: 0,
        optimalEntryTimeWib: null,
        stopLoss: 0,
        takeProfit1: 0,
        takeProfit2: 0,
        rrr: STRATEGY_CONFIG.earlyImpulse.minRequiredRrr,
        overextendedThresholdPrice: null,
        reachedOverextendedInWindow: false,
      },
    };
  }

  // 1. Anatomi Pergerakan
  const firstBar = windowCandles[0];
  const lastBar = windowCandles[windowCandles.length - 1];
  const openPrice = roundPrice(firstBar.open, 2);
  const closePrice = roundPrice(lastBar.close, 2);

  let lowBar = firstBar;
  let highBar = firstBar;
  let accelBar = firstBar;
  let maxBarRange = firstBar.high - firstBar.low;

  for (const bar of windowCandles) {
    if (bar.low < lowBar.low) lowBar = bar;
    if (bar.high > highBar.high) highBar = bar;
    const barRange = bar.high - bar.low;
    if (barRange > maxBarRange) {
      maxBarRange = barRange;
      accelBar = bar;
    }
  }

  const sweepLow = roundPrice(lowBar.low, 2);
  const windowHigh = roundPrice(highBar.high, 2);
  const totalRangeUsd = roundPrice(windowHigh - sweepLow, 2);
  const totalRangePct = openPrice > 0 ? roundPrice((totalRangeUsd / openPrice) * 100, 2) : 0;
  const netChangeUsd = roundPrice(closePrice - openPrice, 2);
  const netChangePct = openPrice > 0 ? roundPrice((netChangeUsd / openPrice) * 100, 2) : 0;
  const dominantSide: SignalSide = netChangeUsd >= 0 ? 'BUY' : 'SELL';

  const maxAcceleration: ForensicAccelerationCandle = {
    timeframe: chosenTf,
    timeWib: formatWibClockShort(accelBar.timeMs),
    open: roundPrice(accelBar.open, 2),
    high: roundPrice(accelBar.high, 2),
    low: roundPrice(accelBar.low, 2),
    close: roundPrice(accelBar.close, 2),
    rangeUsd: roundPrice(accelBar.high - accelBar.low, 2),
    bodyUsd: roundPrice(Math.abs(accelBar.close - accelBar.open), 2),
    bodyEfficiency: computeCandleBodyEfficiency(accelBar),
    volume: Math.round(accelBar.volume),
  };

  // 2. Deteksi Pemicu Struktur (sebelum midpoint, misal 15:30 WIB)
  const windowStartMs = firstBar.timeMs;
  const midpointMinutes = Math.floor((range.startMinutes + range.endMinutes) / 2);

  const m15BeforeWindow = params.m15Candles.filter((c) => c.timeMs < windowStartMs);
  const m15ForContext =
    m15BeforeWindow.length >= 2
      ? [...m15BeforeWindow, firstBar]
      : params.m15Candles.filter((c) => c.timeMs <= lastBar.timeMs);

  const vwapCtx = computeIntradayVwapContext({
    m15Candles: m15ForContext,
    d1Candles: params.d1Candles,
    currentPrice: openPrice,
  });

  const h1BeforeWindow = params.h1Candles.filter((c) => c.timeMs < windowStartMs);
  const h1Sr = detectH4H1SupportResistance({
    h4Candles: [],
    h1Candles: h1BeforeWindow,
    referencePrice: openPrice,
    atr14: 2.0,
  });

  // Pre-midpoint sweep detection (look up to 45 mins prior through midpoint)
  const preMidpointBars = allTfCandles.filter((c) => {
    if (c.timeMs < windowStartMs - 45 * 60 * 1000) return false;
    const { dateKey, minutesOfDay } = getWibDateAndMinutes(c.timeMs);
    return dateKey === chosenDateKey && minutesOfDay <= midpointMinutes;
  });

  let sweepDetected = false;
  let sweptLevelLabel: string | null = null;
  let sweptLevelPrice: number | null = null;
  let sweepExtremePrice: number | null = null;
  let sweepTimeWib: string | null = null;

  const sweepLevelCandidates: Array<{ label: string; level: number | null }> =
    dominantSide === 'BUY'
      ? [
          { label: 'Asian Low', level: vwapCtx.asianLow },
          { label: 'Intraday VWAP', level: vwapCtx.vwap },
          { label: 'Support H1', level: h1Sr.nearestSupport },
        ]
      : [
          { label: 'Asian High', level: vwapCtx.asianHigh },
          { label: 'Intraday VWAP', level: vwapCtx.vwap },
          { label: 'Resistance H1', level: h1Sr.nearestResistance },
        ];

  for (const bar of preMidpointBars) {
    for (const cand of sweepLevelCandidates) {
      if (cand.level === null) continue;
      if (dominantSide === 'BUY' && bar.low < cand.level && bar.close >= cand.level) {
        sweepDetected = true;
        sweptLevelLabel = cand.label;
        sweptLevelPrice = cand.level;
        sweepExtremePrice = roundPrice(bar.low, 2);
        sweepTimeWib = formatWibClockShort(bar.timeMs);
        break;
      }
      if (dominantSide === 'SELL' && bar.high > cand.level && bar.close <= cand.level) {
        sweepDetected = true;
        sweptLevelLabel = cand.label;
        sweptLevelPrice = cand.level;
        sweepExtremePrice = roundPrice(bar.high, 2);
        sweepTimeWib = formatWibClockShort(bar.timeMs);
        break;
      }
    }
    if (sweepDetected) break;
  }

  // BoS Breakout detection inside window (against Asian High/Low, VWAP, or H1 S/R)
  const bosCandidates: Array<{ label: string; level: number | null }> =
    dominantSide === 'BUY'
      ? [
          { label: 'Asian High', level: vwapCtx.asianHigh },
          { label: 'Resistance H1', level: h1Sr.nearestResistance },
          { label: 'Intraday VWAP', level: vwapCtx.vwap },
        ]
      : [
          { label: 'Asian Low', level: vwapCtx.asianLow },
          { label: 'Support H1', level: h1Sr.nearestSupport },
          { label: 'Intraday VWAP', level: vwapCtx.vwap },
        ];

  let bosDetected = false;
  let bosLevelLabel: string | null = null;
  let bosLevelPrice: number | null = null;
  let bosClosePrice: number | null = null;
  let bosTimeWib: string | null = null;

  for (let i = 0; i < windowCandles.length; i++) {
    const bar = windowCandles[i];
    const prevClose = i > 0 ? windowCandles[i - 1].close : openPrice;
    for (const cand of bosCandidates) {
      if (cand.level === null) continue;
      const crossedUp =
        dominantSide === 'BUY' &&
        bar.close > cand.level &&
        (bar.open <= cand.level || prevClose <= cand.level);
      const crossedDown =
        dominantSide === 'SELL' &&
        bar.close < cand.level &&
        (bar.open >= cand.level || prevClose >= cand.level);

      if (crossedUp || crossedDown) {
        bosDetected = true;
        bosLevelLabel = cand.label;
        bosLevelPrice = cand.level;
        bosClosePrice = roundPrice(bar.close, 2);
        bosTimeWib = formatWibClockShort(bar.timeMs);
        break;
      }
    }
    if (bosDetected) break;
  }

  // 3. Metrik Mikrostruktur & Volatilitas
  const priorTfBars = allTfCandles.filter((c) => c.timeMs < windowStartMs);
  const normalTfAtr14 = roundPrice(
    getLatestDefined(calculateATR(priorTfBars, 14)) ??
      getLatestDefined(calculateATR(allTfCandles, 14)) ??
      Math.max(1.5, totalRangeUsd * 0.2),
    2
  );
  const h1Atr14 = roundPrice(
    getLatestDefined(calculateATR(h1BeforeWindow, 14)) ??
      getLatestDefined(calculateATR(params.h1Candles, 14)) ??
      Math.max(3.0, normalTfAtr14 * 2),
    2
  );
  const atrRatio =
    normalTfAtr14 > 0 ? roundPrice(maxAcceleration.rangeUsd / normalTfAtr14, 2) : 0;

  const volSample = priorTfBars.slice(-20);
  const baselineAvgVolume =
    volSample.length > 0
      ? roundPrice(volSample.reduce((s, c) => s + c.volume, 0) / volSample.length, 1)
      : 0;
  const volumeSpikeRatio =
    baselineAvgVolume > 0 ? roundPrice(maxAcceleration.volume / baselineAvgVolume, 2) : 0;

  const dxySummary = params.dxy
    ? `${params.dxy.trend}${params.dxy.price !== null ? ` (${params.dxy.price})` : ''}${params.dxy.changePercent !== null ? ` ${params.dxy.changePercent >= 0 ? '+' : ''}${params.dxy.changePercent}%` : ''}`
    : 'N/A';

  const windowMidMs = (firstBar.timeMs + lastBar.timeMs) / 2;
  const nearbyNews = (params.calendarEvents ?? [])
    .filter((ev) => Math.abs(ev.timeMs - windowMidMs) <= 60 * 60 * 1000)
    .map((ev) => `${ev.timeWib}: ${ev.title} (${ev.impact})`);

  // 4. Titik Entry Optimal Secara Matematis
  const optimalEntryPrice =
    bosClosePrice ??
    roundPrice(
      dominantSide === 'BUY'
        ? Math.min(windowHigh, sweepLow + normalTfAtr14 * 1.5)
        : Math.max(sweepLow, windowHigh - normalTfAtr14 * 1.5),
      2
    );
  const slDist = Math.max(
    STRATEGY_CONFIG.risk.slFallbackMinUsd,
    normalTfAtr14 * STRATEGY_CONFIG.earlyImpulse.slAtrMultiplier
  );
  const stopLoss = roundPrice(
    dominantSide === 'BUY' ? optimalEntryPrice - slDist : optimalEntryPrice + slDist,
    2
  );
  const rrr = STRATEGY_CONFIG.earlyImpulse.minRequiredRrr;
  const takeProfit1 = roundPrice(
    dominantSide === 'BUY' ? optimalEntryPrice + slDist * rrr : optimalEntryPrice - slDist * rrr,
    2
  );
  const takeProfit2 = roundPrice(
    dominantSide === 'BUY' ? optimalEntryPrice + slDist * 3.0 : optimalEntryPrice - slDist * 3.0,
    2
  );

  const overextAnchor = vwapCtx.vwap ?? openPrice;
  const overextDist = h1Atr14 * STRATEGY_CONFIG.overextension.maxH1AtrFromVwapOrSessionOpen;
  const overextendedThresholdPrice = roundPrice(
    dominantSide === 'BUY' ? overextAnchor + overextDist : overextAnchor - overextDist,
    2
  );
  const reachedOverextendedInWindow =
    dominantSide === 'BUY'
      ? windowHigh >= overextendedThresholdPrice
      : sweepLow <= overextendedThresholdPrice;

  return {
    available: true,
    symbol: params.symbol,
    dateKey: chosenDateKey,
    windowLabel,
    granularityUsed: chosenTf,
    candlesAnalyzed: windowCandles.length,
    anatomy: {
      openPrice,
      sweepLow,
      sweepLowTimeWib: formatWibClockShort(lowBar.timeMs),
      windowHigh,
      windowHighTimeWib: formatWibClockShort(highBar.timeMs),
      closePrice,
      totalRangeUsd,
      totalRangePct,
      netChangeUsd,
      netChangePct,
      dominantSide,
      maxAcceleration,
    },
    structure: {
      vwapBeforeWindow: vwapCtx.vwap,
      asianHigh: vwapCtx.asianHigh,
      asianLow: vwapCtx.asianLow,
      h1Resistance: h1Sr.nearestResistance,
      h1Support: h1Sr.nearestSupport,
      preMidpointSweep: {
        detected: sweepDetected,
        sweptLevelLabel,
        sweptLevelPrice,
        extremePrice: sweepExtremePrice,
        timeWib: sweepTimeWib,
      },
      breakoutBos: {
        detected: bosDetected,
        levelLabel: bosLevelLabel,
        levelPrice: bosLevelPrice,
        breakClosePrice: bosClosePrice,
        timeWib: bosTimeWib,
      },
    },
    microstructure: {
      normalTfAtr14,
      h1Atr14,
      atrRatio,
      bodyEfficiency: maxAcceleration.bodyEfficiency,
      baselineAvgVolume,
      triggerVolume: maxAcceleration.volume,
      volumeSpikeRatio,
      dxySummary,
      nearbyNews,
    },
    optimalMath: {
      side: dominantSide,
      optimalEntryPrice,
      optimalEntryTimeWib: bosTimeWib ?? maxAcceleration.timeWib,
      stopLoss,
      takeProfit1,
      takeProfit2,
      rrr,
      overextendedThresholdPrice,
      reachedOverextendedInWindow,
    },
  };
}

export function formatForensicCliReport(report: ForensicReport): string {
  if (!report.available) {
    return [
      '====================================================================',
      `  FORENSIC CANDLE ANALYZER — ${report.symbol} (${report.dateKey} ${report.windowLabel})`,
      '====================================================================',
      `STATUS: DATA TIDAK TERSEDIA`,
      `Detail: ${report.reason ?? 'Tidak ada candle pada rentang waktu tersebut.'}`,
      '====================================================================',
    ].join('\n');
  }

  const a = report.anatomy;
  const s = report.structure;
  const m = report.microstructure;
  const o = report.optimalMath;
  const sign = a.netChangeUsd >= 0 ? '+' : '';

  return [
    '====================================================================',
    `  FORENSIC CANDLE WINDOW — ${report.symbol} | ${report.dateKey} ${report.windowLabel}`,
    `  Granularity: ${report.granularityUsed} (${report.candlesAnalyzed} bars) | Bias Dominan: ${a.dominantSide}`,
    '====================================================================',
    '1. ANATOMI PERGERAKAN:',
    `   - Open Window      : ${a.openPrice.toFixed(2)}`,
    `   - Sweep Low        : ${a.sweepLow.toFixed(2)} (${a.sweepLowTimeWib})`,
    `   - High Window      : ${a.windowHigh.toFixed(2)} (${a.windowHighTimeWib})`,
    `   - Close Window     : ${a.closePrice.toFixed(2)} (${sign}$${a.netChangeUsd.toFixed(2)} / ${sign}${a.netChangePct.toFixed(2)}%)`,
    `   - Total Range      : $${a.totalRangeUsd.toFixed(2)} (${a.totalRangePct.toFixed(2)}%)`,
    `   - Akselerasi Max   : ${a.maxAcceleration.timeWib} [${a.maxAcceleration.timeframe}] ${a.maxAcceleration.open.toFixed(2)} -> ${a.maxAcceleration.close.toFixed(2)} (Range $${a.maxAcceleration.rangeUsd.toFixed(2)})`,
    '',
    '2. DETEKSI PEMICU STRUKTUR:',
    `   - VWAP Pra-Window  : ${s.vwapBeforeWindow?.toFixed(2) ?? 'N/A'} | Asian H/L: ${s.asianHigh?.toFixed(2) ?? 'N/A'} / ${s.asianLow?.toFixed(2) ?? 'N/A'}`,
    `   - H1 Support/Res   : ${s.h1Support?.toFixed(2) ?? 'N/A'} / ${s.h1Resistance?.toFixed(2) ?? 'N/A'}`,
    s.preMidpointSweep.detected
      ? `   - Liquidity Sweep  : YA (${s.preMidpointSweep.sweptLevelLabel} ${s.preMidpointSweep.sweptLevelPrice?.toFixed(2)}, ekstrem ${s.preMidpointSweep.extremePrice?.toFixed(2)} @ ${s.preMidpointSweep.timeWib})`
      : '   - Liquidity Sweep  : Tidak terdeteksi sweep sebelum midpoint window',
    s.breakoutBos.detected
      ? `   - Break of Struct  : YA tembus ${s.breakoutBos.levelLabel} (${s.breakoutBos.levelPrice?.toFixed(2)}) -> close ${s.breakoutBos.breakClosePrice?.toFixed(2)} @ ${s.breakoutBos.timeWib}`
      : '   - Break of Struct  : Tidak ada penembusan level Asian/VWAP/H1 di dalam window',
    '',
    '3. METRIK MIKROSTRUKTUR & VOLATILITAS:',
    `   - ATR(14) Normal   : $${m.normalTfAtr14.toFixed(2)} (${report.granularityUsed}) | ATR(14) H1: $${m.h1Atr14.toFixed(2)}`,
    `   - Rasio Candle/ATR : ${m.atrRatio.toFixed(2)}x ATR(14)`,
    `   - Body Efficiency  : ${(m.bodyEfficiency * 100).toFixed(1)}% (${m.bodyEfficiency.toFixed(2)})`,
    `   - Lonjakan Volume  : ${m.triggerVolume} vs avg ${m.baselineAvgVolume} (${m.volumeSpikeRatio.toFixed(2)}x)`,
    `   - Konteks DXY      : ${m.dxySummary}`,
    `   - Kalender Ekonomi : ${m.nearbyNews.length > 0 ? m.nearbyNews.join(' | ') : 'Tidak ada berita High-Impact USD ±60 menit'}`,
    '',
    '4. TITIK ENTRY OPTIMAL & BATAS OVEREXTENDED:',
    `   - Entry Awal Valid : ${o.side} @ ${o.optimalEntryPrice.toFixed(2)} (${o.optimalEntryTimeWib ?? 'N/A'})`,
    `   - Stop Loss (1xATR): ${o.stopLoss.toFixed(2)}`,
    `   - Take Profit      : TP1 ${o.takeProfit1.toFixed(2)} (RRR 1:${o.rrr.toFixed(1)}) | TP2 ${o.takeProfit2.toFixed(2)} (1:3.0)`,
    `   - Batas Overext    : ${o.overextendedThresholdPrice?.toFixed(2) ?? 'N/A'} (2.5x ATR H1 dari VWAP/Open) -> ${o.reachedOverextendedInWindow ? 'TERLAMPAUI (Dilarang Kejar Pucuk)' : 'Belum terlampaui'}`,
    '====================================================================',
  ].join('\n');
}
