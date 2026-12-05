import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { SignalSide } from '../engine/TradeSignal.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  roundPrice,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { WIB_TIMEZONE } from '../utils/time.js';
import { getMt5ServerClockParts } from '../utils/timeNormalizer.js';

export interface IntradayVwapContext {
  vwap: number | null;
  distanceFromVwapUsd: number | null;
  pricePosition: 'ABOVE' | 'BELOW' | 'N/A';
  pdh: number | null;
  pdl: number | null;
  asianHigh: number | null;
  asianLow: number | null;
  candlesUsedForVwap: number;
}

export interface VwapLocationEvaluation {
  bonusPoints: number;
  penaltyPoints: number;
  blockedByOpposingDayLevel: boolean;
  reason: string | null;
}

const WIB_HOUR_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: WIB_TIMEZONE,
  hour: '2-digit',
  hour12: false,
});

/**
 * Trading day resets at MT5 server midnight (DST-aware: 05:00 WIB winter / 04:00 WIB summer).
 */
export function getServerTradingDayKey(
  timeMs: number,
  mt5UtcOffsetHours?: number
): string {
  return getMt5ServerClockParts(timeMs, mt5UtcOffsetHours).dateKey;
}

function getWibHour(timeMs: number): number {
  const raw = Number(WIB_HOUR_FORMATTER.format(new Date(timeMs)));
  return raw === 24 ? 0 : raw;
}

/**
 * Computes intraday session VWAP from current trading-day closed M15 candles,
 * plus Previous Day High/Low (PDH/PDL) and Asian Session High/Low (06:00-13:59 WIB).
 */
export function computeIntradayVwapContext(params: {
  m15Candles: Candle[];
  d1Candles?: Candle[];
  currentPrice: number;
  nowMs?: number;
  digits?: number;
  mt5UtcOffsetHours?: number;
}): IntradayVwapContext {
  const digits = params.digits ?? 2;
  const closedM15 = getClosedCandlesForTimeframe(
    params.m15Candles,
    TIMEFRAME_MS.M15,
    params.nowMs
  );

  let vwap: number | null = null;
  let asianHigh: number | null = null;
  let asianLow: number | null = null;
  let candlesUsedForVwap = 0;

  const latestDayKey =
    params.nowMs !== undefined
      ? getServerTradingDayKey(params.nowMs, params.mt5UtcOffsetHours)
      : closedM15.length > 0
        ? getServerTradingDayKey(
            closedM15[closedM15.length - 1].timeMs,
            params.mt5UtcOffsetHours
          )
        : null;

  if (closedM15.length > 0 && latestDayKey !== null) {
    const todayM15 = closedM15.filter(
      (c) => getServerTradingDayKey(c.timeMs, params.mt5UtcOffsetHours) === latestDayKey
    );

    let pvSum = 0;
    let volSum = 0;
    for (const c of todayM15) {
      const typicalPrice = (c.high + c.low + c.close) / 3;
      const weight = c.volume > 0 ? c.volume : 1;
      pvSum += typicalPrice * weight;
      volSum += weight;

      const hour = getWibHour(c.timeMs);
      if (hour >= 6 && hour <= 13) {
        asianHigh = asianHigh === null ? c.high : Math.max(asianHigh, c.high);
        asianLow = asianLow === null ? c.low : Math.min(asianLow, c.low);
      }
    }

    if (volSum > 0) {
      vwap = roundPrice(pvSum / volSum, digits);
      candlesUsedForVwap = todayM15.length;
    }
  }

  let pdh: number | null = null;
  let pdl: number | null = null;

  if (params.d1Candles && params.d1Candles.length > 0) {
    const sortedD1 = [...params.d1Candles].sort((a, b) => a.timeMs - b.timeMs);
    const closedD1 =
      params.nowMs !== undefined
        ? getClosedCandlesForTimeframe(sortedD1, TIMEFRAME_MS.D1, params.nowMs)
        : sortedD1;

    let prevDay: Candle | undefined;
    if (latestDayKey !== null) {
      for (let i = closedD1.length - 1; i >= 0; i -= 1) {
        if (getServerTradingDayKey(closedD1[i].timeMs, params.mt5UtcOffsetHours) < latestDayKey) {
          prevDay = closedD1[i];
          break;
        }
      }
    }

    if (!prevDay && params.nowMs !== undefined && closedD1.length > 0) {
      prevDay = closedD1[closedD1.length - 1];
    } else if (!prevDay && sortedD1.length >= 2) {
      prevDay = sortedD1[sortedD1.length - 2];
    }

    if (prevDay) {
      pdh = roundPrice(prevDay.high, digits);
      pdl = roundPrice(prevDay.low, digits);
    }
  } else if (closedM15.length > 0 && latestDayKey !== null) {
    const prevDayCandles = closedM15.filter(
      (c) => getServerTradingDayKey(c.timeMs, params.mt5UtcOffsetHours) < latestDayKey
    );
    if (prevDayCandles.length > 0) {
      const prevDayKey = getServerTradingDayKey(
        prevDayCandles[prevDayCandles.length - 1].timeMs,
        params.mt5UtcOffsetHours
      );
      const exactPrevDay = prevDayCandles.filter(
        (c) => getServerTradingDayKey(c.timeMs, params.mt5UtcOffsetHours) === prevDayKey
      );
      pdh = roundPrice(Math.max(...exactPrevDay.map((c) => c.high)), digits);
      pdl = roundPrice(Math.min(...exactPrevDay.map((c) => c.low)), digits);
    }
  }

  const distanceFromVwapUsd =
    vwap !== null ? roundPrice(params.currentPrice - vwap, digits) : null;
  const pricePosition: 'ABOVE' | 'BELOW' | 'N/A' =
    vwap === null ? 'N/A' : params.currentPrice >= vwap ? 'ABOVE' : 'BELOW';

  return {
    vwap,
    distanceFromVwapUsd,
    pricePosition,
    pdh,
    pdl,
    asianHigh: asianHigh !== null ? roundPrice(asianHigh, digits) : null,
    asianLow: asianLow !== null ? roundPrice(asianLow, digits) : null,
    candlesUsedForVwap,
  };
}

export function evaluateVwapLocation(params: {
  side: SignalSide;
  price: number;
  atr14: number;
  context: IntradayVwapContext;
}): VwapLocationEvaluation {
  const { side, price, atr14, context } = params;
  const barrierBuffer = Math.max(
    0.5,
    atr14 * STRATEGY_CONFIG.vwap.opposingDayLevelAtrMultiplier
  );

  if (side === 'BUY') {
    if (context.pdh !== null && price < context.pdh && context.pdh - price < barrierBuffer) {
      return {
        bonusPoints: 0,
        penaltyPoints: STRATEGY_CONFIG.vwap.opposingDayLevelPenaltyPoints,
        blockedByOpposingDayLevel: true,
        reason: `BUY ditolak: harga terlalu dekat di bawah resistensi PDH (${context.pdh.toFixed(2)}, jarak < 0.5x ATR)`,
      };
    }

    const nearPdl = context.pdl !== null && Math.abs(price - context.pdl) <= barrierBuffer;
    const nearAsianLow =
      context.asianLow !== null && Math.abs(price - context.asianLow) <= barrierBuffer;
    const aboveVwap = context.vwap !== null && price >= context.vwap;

    if (aboveVwap || nearPdl || nearAsianLow) {
      const tag = aboveVwap
        ? `Above VWAP (${context.vwap?.toFixed(2)})`
        : nearPdl
          ? `Bounce PDL (${context.pdl?.toFixed(2)})`
          : `Bounce Asian Low (${context.asianLow?.toFixed(2)})`;
      return {
        bonusPoints: STRATEGY_CONFIG.vwap.vwapBonusPoints,
        penaltyPoints: 0,
        blockedByOpposingDayLevel: false,
        reason: `Lokasi BUY optimal: ${tag}`,
      };
    }
    return {
      bonusPoints: 0,
      penaltyPoints: 0,
      blockedByOpposingDayLevel: false,
      reason: null,
    };
  }

  // SELL evaluation
  if (context.pdl !== null && price > context.pdl && price - context.pdl < barrierBuffer) {
    return {
      bonusPoints: 0,
      penaltyPoints: STRATEGY_CONFIG.vwap.opposingDayLevelPenaltyPoints,
      blockedByOpposingDayLevel: true,
      reason: `SELL ditolak: harga terlalu dekat di atas support PDL (${context.pdl.toFixed(2)}, jarak < 0.5x ATR)`,
    };
  }

  const nearPdh = context.pdh !== null && Math.abs(price - context.pdh) <= barrierBuffer;
  const nearAsianHigh =
    context.asianHigh !== null && Math.abs(price - context.asianHigh) <= barrierBuffer;
  const belowVwap = context.vwap !== null && price <= context.vwap;

  if (belowVwap || nearPdh || nearAsianHigh) {
    const tag = belowVwap
      ? `Below VWAP (${context.vwap?.toFixed(2)})`
      : nearPdh
        ? `Rejection PDH (${context.pdh?.toFixed(2)})`
        : `Rejection Asian High (${context.asianHigh?.toFixed(2)})`;
    return {
      bonusPoints: STRATEGY_CONFIG.vwap.vwapBonusPoints,
      penaltyPoints: 0,
      blockedByOpposingDayLevel: false,
      reason: `Lokasi SELL optimal: ${tag}`,
    };
  }

  return {
    bonusPoints: 0,
    penaltyPoints: 0,
    blockedByOpposingDayLevel: false,
    reason: null,
  };
}
