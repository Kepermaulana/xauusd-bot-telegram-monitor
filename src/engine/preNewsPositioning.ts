import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { VwapLocationEvaluation } from '../indicators/vwapCalculator.js';
import {
  MarketTick,
  normalizeSpreadToStandardPoints,
  roundPrice,
  STANDARD_XAU_POINT_SIZE,
} from '../providers/IMarketDataProvider.js';
import type { PreNewsSignalRecord, SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatDualWibMt5Clock } from '../utils/timeNormalizer.js';
import { EconomicEvent } from './economicCalendar.js';
import { OverextensionGuardResult } from './impulseBreakout.js';
import { TechnicalAnalysisResult } from './technicalAnalyzer.js';
import {
  TickDirectionCheck,
  TickMicrostructureSnapshot,
} from './tickMicrostructureAnalyzer.js';
import { SignalSide } from './TradeSignal.js';

export interface PreNewsPositioningEvaluation {
  activeWindow: boolean;
  triggered: boolean;
  side: SignalSide | null;
  eventId: string | null;
  eventTitle: string | null;
  eventTimeMs: number | null;
  eventTimeWib: string | null;
  confirmationType: 'SR_AND_CONVICTION' | 'SWEEP_AND_CONVICTION' | null;
  candlePattern: string | null;
  vwapPrice: number | null;
  spreadOk: boolean;
  suggestedSupportLevel: number | null;
  suggestedResistanceLevel: number | null;
  reasons: string[];
  rejectReason: string | null;
}

export interface PreNewsReminderGroup {
  eventTitle: string;
  eventTimeUtcMs: number;
  signals: PreNewsSignalRecord[];
}

/**
 * Evaluates Phase 0 Pre-News Early Positioning (T-180m to T-45m before High-Impact USD release):
 * Allows BUY/SELL only when:
 * 1. H4 and H1 structures align in the same direction (UPTREND for BUY, DOWNTREND for SELL).
 * 2. Live price is on the right side of Intraday VWAP (above VWAP for BUY, below VWAP for SELL).
 * 3. Confirmation via H4/H1 S/R zone OR Liquidity Sweep + Candle Conviction is met.
 * 4. Spread is normal (<= MAX_SPREAD_POINTS and <= 1.5x median spread).
 */
export function evaluatePreNewsPositioning(params: {
  activePreNewsEvents: EconomicEvent[];
  tick: MarketTick;
  technical: TechnicalAnalysisResult;
  tickMicrostructure: TickMicrostructureSnapshot;
  overextension: OverextensionGuardResult;
  vwapEvaluation: VwapLocationEvaluation | null;
  microCheck: TickDirectionCheck | null;
  maxSpreadPoints: number;
  pointSize?: number;
  digits?: number;
  nowMs: number;
}): PreNewsPositioningEvaluation {
  const cfg = STRATEGY_CONFIG.newsGuard;
  const pointSize = params.pointSize ?? STANDARD_XAU_POINT_SIZE;
  const digits = params.digits ?? 2;
  const event = params.activePreNewsEvents[0];

  const baseEmpty = (
    rejectReason: string | null,
    side: SignalSide | null = null,
    spreadOk = true
  ): PreNewsPositioningEvaluation => ({
    activeWindow: Boolean(event),
    triggered: false,
    side,
    eventId: event?.id ?? null,
    eventTitle: event?.title ?? null,
    eventTimeMs: event?.timeMs ?? null,
    eventTimeWib: event?.timeWib ?? null,
    confirmationType: null,
    candlePattern: null,
    vwapPrice: params.technical.vwapContext.vwap,
    spreadOk,
    suggestedSupportLevel: params.technical.sr.nearestSupport,
    suggestedResistanceLevel: params.technical.sr.nearestResistance,
    reasons: [],
    rejectReason,
  });

  if (!event) {
    return baseEmpty(null);
  }

  const h4Trend = params.technical.h4Structure.trend;
  const h1Trend = params.technical.h1Structure.trend;
  const candidateSide: SignalSide | null =
    h4Trend === 'UPTREND' && h1Trend === 'UPTREND'
      ? 'BUY'
      : h4Trend === 'DOWNTREND' && h1Trend === 'DOWNTREND'
        ? 'SELL'
        : null;

  if (!candidateSide) {
    return baseEmpty(
      `PRE-NEWS POSITIONING ditahan: Struktur H4 (${h4Trend}) & H1 (${h1Trend}) belum searah`
    );
  }

  if (params.technical.volatilityRegime.isDeadMarket) {
    return baseEmpty(params.technical.volatilityRegime.detail, candidateSide);
  }

  const vwap = params.technical.vwapContext.vwap;
  if (vwap === null) {
    return baseEmpty(
      'PRE-NEWS POSITIONING ditahan: Intraday VWAP belum tersedia',
      candidateSide
    );
  }

  const onRightSideOfVwap =
    candidateSide === 'BUY' ? params.tick.bid >= vwap : params.tick.bid <= vwap;
  if (!onRightSideOfVwap) {
    return baseEmpty(
      `PRE-NEWS POSITIONING ditahan: Harga (${params.tick.bid.toFixed(digits)}) berada di sisi yang salah terhadap VWAP (${vwap.toFixed(digits)}) untuk ${candidateSide}`,
      candidateSide
    );
  }

  if (params.overextension.isOverextended && params.overextension.blockedSide === candidateSide) {
    return baseEmpty(
      params.overextension.banner ?? 'Harga sudah overextended dari VWAP / Open Sesi',
      candidateSide
    );
  }

  if (params.vwapEvaluation?.blockedByOpposingDayLevel && params.vwapEvaluation.reason) {
    return baseEmpty(params.vwapEvaluation.reason, candidateSide);
  }

  if (params.microCheck?.opposed && params.microCheck.reason) {
    return baseEmpty(params.microCheck.reason, candidateSide);
  }

  const atKeySr =
    candidateSide === 'BUY'
      ? params.technical.sr.isAtSupport
      : params.technical.sr.isAtResistance;
  const hasSweep =
    params.technical.liquiditySweep.confirmed &&
    params.technical.liquiditySweep.side === candidateSide;
  const candlePattern =
    candidateSide === 'BUY'
      ? params.technical.bullishPattern
      : params.technical.bearishPattern;

  if (!atKeySr && !hasSweep) {
    return baseEmpty(
      'PRE-NEWS POSITIONING ditahan: Harga belum di zona S/R H4/H1 atau belum terkonfirmasi Liquidity Sweep',
      candidateSide
    );
  }

  if (!candlePattern) {
    return baseEmpty(
      'PRE-NEWS POSITIONING ditahan: Belum ada Candle Conviction (Engulfing / Pin Bar / Marubozu) pada M15/H1',
      candidateSide
    );
  }

  const micro = params.tickMicrostructure;
  const standardSpreadPoints = normalizeSpreadToStandardPoints(params.tick.spreadPoints, pointSize);
  const dynamicSpreadLimit =
    micro.medianSpreadPoints > 0 && micro.sampleCount >= 3
      ? roundPrice(micro.medianSpreadPoints * cfg.preNewsMaxMedianSpreadRatio, 1)
      : params.maxSpreadPoints;
  const exceedsMax = standardSpreadPoints > params.maxSpreadPoints;
  const exceedsMedianRatio =
    micro.sampleCount >= 3 &&
    micro.medianSpreadPoints > 0 &&
    standardSpreadPoints > dynamicSpreadLimit;

  if (exceedsMax || exceedsMedianRatio || micro.isSpreadAnomaly) {
    const spreadReason = exceedsMax
      ? `Spread Pre-News lebar (${standardSpreadPoints} > ${params.maxSpreadPoints} pts)`
      : exceedsMedianRatio
        ? `Spread Pre-News ${standardSpreadPoints} pts > ${cfg.preNewsMaxMedianSpreadRatio}x median (${micro.medianSpreadPoints} pts)`
        : micro.spreadAnomalyReason ?? 'Spread anomaly Pre-News';
    return baseEmpty(spreadReason, candidateSide, false);
  }

  const confirmationType: PreNewsPositioningEvaluation['confirmationType'] = hasSweep
    ? 'SWEEP_AND_CONVICTION'
    : 'SR_AND_CONVICTION';

  const sweepExtreme =
    hasSweep && params.technical.liquiditySweep.sweptLevel !== null
      ? candidateSide === 'BUY'
        ? roundPrice(
            params.technical.liquiditySweep.sweptLevel -
              params.technical.liquiditySweep.penetrationUsd,
            2
          )
        : roundPrice(
            params.technical.liquiditySweep.sweptLevel +
              params.technical.liquiditySweep.penetrationUsd,
            2
          )
      : null;

  const suggestedSupportLevel =
    candidateSide === 'BUY'
      ? atKeySr &&
        params.technical.sr.nearestSupport !== null &&
        params.technical.sr.nearestSupport < params.tick.ask
        ? params.technical.sr.nearestSupport
        : sweepExtreme !== null && sweepExtreme < params.tick.ask
          ? sweepExtreme
          : params.technical.sr.nearestSupport
      : params.technical.sr.nearestSupport;

  const suggestedResistanceLevel =
    candidateSide === 'SELL'
      ? atKeySr &&
        params.technical.sr.nearestResistance !== null &&
        params.technical.sr.nearestResistance > params.tick.bid
        ? params.technical.sr.nearestResistance
        : sweepExtreme !== null && sweepExtreme > params.tick.bid
          ? sweepExtreme
          : params.technical.sr.nearestResistance
      : params.technical.sr.nearestResistance;

  const minsUntilNews = Math.max(1, Math.round((event.timeMs - params.nowMs) / 60_000));
  const confParts: string[] = [];
  if (atKeySr) {
    const lvl =
      candidateSide === 'BUY'
        ? params.technical.sr.nearestSupport
        : params.technical.sr.nearestResistance;
    confParts.push(`Zona S/R (${lvl?.toFixed(2) ?? 'H4/H1'})`);
  }
  if (hasSweep) {
    confParts.push(params.technical.liquiditySweep.detail);
  }

  const reasons = [
    `⏳ PRE-NEWS POSITIONING (T-${minsUntilNews}m menuju ${event.title} @ ${formatDualWibMt5Clock(event.timeMs)})`,
    `Struktur H4 & H1 searah ${candidateSide} | Harga ${candidateSide === 'BUY' ? 'di atas' : 'di bawah'} Intraday VWAP (${vwap.toFixed(2)})`,
    `Konfirmasi ${confParts.join(' & ')} + ${candlePattern}`,
    `Spread normal (${params.tick.spreadPoints} pts <= ${dynamicSpreadLimit} pts)`,
  ];

  return {
    activeWindow: true,
    triggered: true,
    side: candidateSide,
    eventId: event.id,
    eventTitle: event.title,
    eventTimeMs: event.timeMs,
    eventTimeWib: event.timeWib,
    confirmationType,
    candlePattern,
    vwapPrice: vwap,
    spreadOk: true,
    suggestedSupportLevel,
    suggestedResistanceLevel,
    reasons,
    rejectReason: null,
  };
}

/**
 * Checks SQLite `pre_news_signals` for unreminded positions inside T-15m .. T-5m prior
 * to the scheduled release, dispatches one high-priority protection alert per event group,
 * and marks `remindedAtMs` only after successful delivery.
 */
export async function dispatchPendingPreNewsReminders(params: {
  stateStore: SqliteStateStore;
  sendReminder: (group: PreNewsReminderGroup & { tick?: MarketTick; nowMs: number }) => Promise<void>;
  tick?: MarketTick;
  nowMs?: number;
}): Promise<PreNewsReminderGroup[]> {
  const nowMs = params.nowMs ?? Date.now();
  const pending = params.stateStore.listPendingPreNewsReminders(nowMs);
  if (pending.length === 0) {
    return [];
  }

  const groups = new Map<string, PreNewsReminderGroup>();
  for (const record of pending) {
    const key = `${record.eventTimeUtcMs}::${record.eventTitle}`;
    const existing = groups.get(key);
    if (existing) {
      existing.signals.push(record);
    } else {
      groups.set(key, {
        eventTitle: record.eventTitle,
        eventTimeUtcMs: record.eventTimeUtcMs,
        signals: [record],
      });
    }
  }

  const dispatched: PreNewsReminderGroup[] = [];
  for (const group of groups.values()) {
    await params.sendReminder({
      eventTitle: group.eventTitle,
      eventTimeUtcMs: group.eventTimeUtcMs,
      signals: group.signals,
      tick: params.tick,
      nowMs,
    });
    params.stateStore.markPreNewsSignalsReminded(
      group.signals.map((s) => s.id),
      nowMs
    );
    dispatched.push(group);
  }

  return dispatched;
}
