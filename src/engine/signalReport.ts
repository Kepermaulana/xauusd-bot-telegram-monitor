import fs from 'node:fs';
import path from 'node:path';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  Candle,
  IMarketDataProvider,
  MarketTick,
  roundPrice,
  TIMEFRAME_MS,
  Timeframe,
} from '../providers/IMarketDataProvider.js';
import {
  InsertSignalHistoryInput,
  SignalHistoryRecord,
  SignalHistorySource,
  SignalOutcomeStatus,
  SqliteStateStore,
} from '../storage/SqliteStateStore.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { getWibDateParts } from '../utils/time.js';
import { SignalSide, TradeSignal } from './TradeSignal.js';

const logger = createLogger('SignalReport');

export const DEFAULT_PM2_OUT_LOG_PATH = path.resolve(process.cwd(), 'logs', 'pm2-out.log');
export const DEFAULT_REPORT_PAGE_SIZE = 6;
export const REPORT_REFERENCE_LOT = 0.01;
export const REPORT_REFERENCE_CONTRACT_SIZE = 100;
const REPORT_USD_PER_PRICE_POINT = REPORT_REFERENCE_LOT * REPORT_REFERENCE_CONTRACT_SIZE;
const DEFAULT_SYNC_COOLDOWN_MS = 2 * 60_000;
const SCALP_BE_REMINDED_KEY = 'scalp_be_reminded_ids';
const MAX_BE_REMINDED_IDS = 200;

export interface ScalpBreakEvenAlert {
  signalId: string;
  symbol: string;
  side: SignalSide;
  entryPrice: number;
  takeProfit1: number;
  stopLoss: number;
  currentPrice: number;
  floatingProfitUsd: number;
  progressPercent: number;
  triggeredAtMs: number;
}

const MONTH_NAMES_ID = [
  'Januari',
  'Februari',
  'Maret',
  'April',
  'Mei',
  'Juni',
  'Juli',
  'Agustus',
  'September',
  'Oktober',
  'November',
  'Desember',
] as const;

const MONTH_SHORT_ID = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
] as const;

const MONTH_ALIAS_MAP: Record<string, number> = {
  jan: 1,
  januari: 1,
  january: 1,
  feb: 2,
  februari: 2,
  february: 2,
  mar: 3,
  maret: 3,
  march: 3,
  apr: 4,
  april: 4,
  mei: 5,
  may: 5,
  jun: 6,
  juni: 6,
  june: 6,
  jul: 7,
  juli: 7,
  july: 7,
  agu: 8,
  ags: 8,
  agustus: 8,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  okt: 10,
  oktober: 10,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  des: 12,
  desember: 12,
  dec: 12,
  december: 12,
};

export interface ReportMonthOption {
  key: string; // YYYY-MM
  label: string; // Oktober 2026
  shortLabel: string; // Okt 26
}

export interface ReportPnlSummary {
  tpHitCount: number;
  slHitCount: number;
  openCount: number;
  totalProfitUsd: number;
  totalLossUsd: number;
  netPnlUsd: number;
}

export interface MonthlyReportSummary {
  total: number;
  scalpingCount: number;
  threeStageCount: number;
  tpHitCount: number;
  slHitCount: number;
  openCount: number;
  ambiguousCount: number;
  noDataCount: number;
  resolvedCount: number;
  winRatePercent: number | null;
  totalProfitUsd: number;
  totalLossUsd: number;
  netPnlUsd: number;
}

export interface MonthlySignalReport {
  monthKey: string;
  monthLabel: string;
  page: number;
  pageSize: number;
  totalPages: number;
  summary: MonthlyReportSummary;
  pageSummary: ReportPnlSummary;
  referenceLot: number;
  referenceContractSize: number;
  records: SignalHistoryRecord[];
  monthOptions: ReportMonthOption[];
  earliestRecordMs: number | null;
  lastSyncedAtMs: number | null;
}

/**
 * Computes signed USD P&L for a resolved TP/SL signal on reference 0.01 lot / 100 oz
 * ($1.00 XAU/USD move = $1.00 USD). Returns null for unresolved/ambiguous signals.
 */
export function calculateSignalPnlUsd(
  record: SignalHistoryRecord,
  usdPerPriceUnit: number = REPORT_USD_PER_PRICE_POINT
): number | null {
  if (record.status !== 'TP_HIT' && record.status !== 'SL_HIT') {
    return null;
  }
  const exitPrice =
    record.hitPrice ?? (record.status === 'TP_HIT' ? record.takeProfit1 : record.stopLoss);
  const priceDelta =
    record.side === 'BUY' ? exitPrice - record.entryPrice : record.entryPrice - exitPrice;
  return roundPrice(priceDelta * usdPerPriceUnit, 2);
}

function summarizePnl(records: SignalHistoryRecord[]): ReportPnlSummary {
  let tpHitCount = 0;
  let slHitCount = 0;
  let openCount = 0;
  let totalProfitUsd = 0;
  let totalLossUsd = 0;

  for (const rec of records) {
    if (rec.status === 'TP_HIT') {
      tpHitCount++;
      const pnl = calculateSignalPnlUsd(rec);
      if (pnl !== null) {
        totalProfitUsd += Math.max(0, pnl);
      }
    } else if (rec.status === 'SL_HIT') {
      slHitCount++;
      const pnl = calculateSignalPnlUsd(rec);
      if (pnl !== null) {
        totalLossUsd += Math.abs(Math.min(0, pnl));
      }
    } else if (rec.status === 'OPEN') {
      openCount++;
    }
  }

  const roundedProfit = roundPrice(totalProfitUsd, 2);
  const roundedLoss = roundPrice(totalLossUsd, 2);
  return {
    tpHitCount,
    slHitCount,
    openCount,
    totalProfitUsd: roundedProfit,
    totalLossUsd: roundedLoss,
    netPnlUsd: roundPrice(roundedProfit - roundedLoss, 2),
  };
}

export interface CandleTimeframeDataset {
  timeframe: Timeframe;
  tfMs: number;
  candles: Candle[];
}

export interface EvaluatedOutcome {
  status: SignalOutcomeStatus;
  hitPrice: number | null;
  hitAtMs: number | null;
  note: string | null;
}

export function getCurrentWibMonthKey(nowMs: number = Date.now()): string {
  return getWibDateParts(nowMs).dateKey.slice(0, 7);
}

export function formatMonthLabelId(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const name = MONTH_NAMES_ID[monthIdx] ?? match[2];
  return `${name} ${year}`;
}

export function formatShortMonthLabelId(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const shortYear = match[1].slice(-2);
  const monthIdx = Number(match[2]) - 1;
  const name = MONTH_SHORT_ID[monthIdx] ?? match[2];
  return `${name} ${shortYear}`;
}

export function getMonthRangeWib(monthKey: string): { startMs: number; endMsExclusive: number } {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) {
    throw new Error(`Format bulan tidak valid: ${monthKey}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (month < 1 || month > 12) {
    throw new Error(`Bulan di luar rentang 01-12: ${monthKey}`);
  }
  const startIso = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01T00:00:00+07:00`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const endIso = `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}-01T00:00:00+07:00`;
  return {
    startMs: Date.parse(startIso),
    endMsExclusive: Date.parse(endIso),
  };
}

function shiftMonthKey(monthKey: string, deltaMonths: number): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) return monthKey;
  const total = Number(match[1]) * 12 + (Number(match[2]) - 1) + deltaMonths;
  const year = Math.floor(total / 12);
  const month = (total % 12) + 1;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
}

/**
 * Parses flexible Telegram /report arguments:
 * '', '2026-12', '12', 'des', 'desember', 'okt 2026', 'november 2026'.
 */
export function parseReportMonthArg(
  rawArg: string,
  nowMs: number = Date.now()
): string | null {
  const cleaned = rawArg.trim().toLowerCase();
  const currentKey = getCurrentWibMonthKey(nowMs);
  const currentYear = Number(currentKey.slice(0, 4));
  if (!cleaned) {
    return currentKey;
  }

  const isoMatch = /^(\d{4})-(\d{1,2})$/.exec(cleaned);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    if (year >= 2020 && year <= 2100 && month >= 1 && month <= 12) {
      return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    }
    return null;
  }

  const numMatch = /^(\d{1,2})$/.exec(cleaned);
  if (numMatch) {
    const month = Number(numMatch[1]);
    if (month >= 1 && month <= 12) {
      return `${String(currentYear).padStart(4, '0')}-${String(month).padStart(2, '0')}`;
    }
    return null;
  }

  const tokens = cleaned.split(/\s+/);
  const monthNum = MONTH_ALIAS_MAP[tokens[0]];
  if (!monthNum) {
    return null;
  }
  const year =
    tokens[1] && /^\d{4}$/.test(tokens[1]) ? Number(tokens[1]) : currentYear;
  if (year < 2020 || year > 2100) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${String(monthNum).padStart(2, '0')}`;
}

interface ParsedLogNoop {
  tsMs: number;
  symbol: string;
  side: SignalSide;
  entry: number;
  stopLoss: number;
  takeProfit1: number;
}

/**
 * Extracts confirmed Telegram signal notifications from pm2-out.log.
 * Only lines confirming Telegram delivery are included; failed/test No-Op lines are ignored.
 */
export function parseHistoricalSignalsFromLog(logText: string): InsertSignalHistoryInput[] {
  const lines = logText.split(/\r?\n/);
  const noops: ParsedLogNoop[] = [];
  const sents: Array<{
    tsMs: number;
    source: SignalHistorySource;
    data: Record<string, unknown>;
  }> = [];

  for (const line of lines) {
    if (
      !line.includes('No-Op Execution Guard triggered') &&
      !line.includes('Sinyal Scalping terkirim ke Telegram') &&
      !line.includes('Sinyal 3-Tahap terkirim ke Telegram')
    ) {
      continue;
    }
    const match =
      /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}):.*?(No-Op Execution Guard triggered|Sinyal (Scalping|3-Tahap) terkirim ke Telegram) (\{.*\})$/.exec(
        line
      );
    if (!match) {
      continue;
    }
    const tsMs = Date.parse(`${match[1].replace(' ', 'T')}+07:00`);
    if (!Number.isFinite(tsMs)) {
      continue;
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(match[4]) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (match[2].startsWith('No-Op')) {
      const symbol = typeof data.symbol === 'string' ? data.symbol : '';
      const side = data.side === 'BUY' || data.side === 'SELL' ? data.side : null;
      const entry = Number(data.entry);
      const stopLoss = Number(data.stopLoss);
      const takeProfit1 = Number(data.takeProfit1);
      if (symbol && side && Number.isFinite(entry) && Number.isFinite(stopLoss) && Number.isFinite(takeProfit1)) {
        noops.push({ tsMs, symbol, side, entry, stopLoss, takeProfit1 });
      }
    } else {
      sents.push({
        tsMs,
        source: match[3] === 'Scalping' ? 'SCALPING' : '3_STAGE',
        data,
      });
    }
  }

  const results: InsertSignalHistoryInput[] = [];
  for (const sent of sents) {
    const symbol = typeof sent.data.symbol === 'string' ? sent.data.symbol : '';
    const side = sent.data.side === 'BUY' || sent.data.side === 'SELL' ? sent.data.side : null;
    const entry = Number(sent.data.entry);
    if (!symbol || !side || !Number.isFinite(entry)) {
      continue;
    }

    const matchedNoop = noops.find(
      (n) =>
        n.symbol === symbol &&
        n.side === side &&
        Math.abs(n.entry - entry) < 0.001 &&
        Math.abs(n.tsMs - sent.tsMs) <= 60_000
    );

    const stopLossRaw = sent.data.stopLoss ?? matchedNoop?.stopLoss;
    const takeProfitRaw = sent.data.takeProfit ?? matchedNoop?.takeProfit1;
    const stopLoss = Number(stopLossRaw);
    const takeProfit1 = Number(takeProfitRaw);
    if (!Number.isFinite(stopLoss) || !Number.isFinite(takeProfit1)) {
      continue;
    }

    const score =
      sent.data.score !== undefined && Number.isFinite(Number(sent.data.score))
        ? Number(sent.data.score)
        : null;
    const rrrVal =
      sent.data.rrr !== undefined && Number.isFinite(Number(sent.data.rrr))
        ? Number(sent.data.rrr)
        : Math.abs(entry - stopLoss) > 0
          ? roundPrice(Math.abs(takeProfit1 - entry) / Math.abs(entry - stopLoss), 2)
          : null;

    results.push({
      id: `log:${sent.source}:${sent.tsMs}:${side}:${Math.round(entry * 100)}`,
      source: sent.source,
      origin: 'LOG_BACKFILL',
      symbol,
      side,
      entryPrice: entry,
      bidPrice: side === 'SELL' ? entry : null,
      askPrice: side === 'BUY' ? entry : null,
      spreadPoints: null,
      stopLoss,
      takeProfit1,
      score,
      rrr: rrrVal,
      timeframe: sent.source === 'SCALPING' ? 'M5' : 'M15',
      emittedAtMs: sent.tsMs,
      status: 'OPEN',
      note: 'Backfill dari logs/pm2-out.log',
    });
  }

  return results;
}

/**
 * Checks a single live tick against an OPEN signal using realistic exit quotes:
 * BUY closes on Bid, SELL closes on Ask.
 */
export function evaluateSignalWithLiveTick(
  record: SignalHistoryRecord,
  tick: MarketTick
): EvaluatedOutcome | null {
  if (record.status !== 'OPEN' || tick.timestampMs < record.emittedAtMs) {
    return null;
  }

  if (record.side === 'BUY') {
    if (tick.bid >= record.takeProfit1) {
      return {
        status: 'TP_HIT',
        hitPrice: roundPrice(tick.bid, 2),
        hitAtMs: tick.timestampMs,
        note: 'Live tick Bid',
      };
    }
    if (tick.bid <= record.stopLoss) {
      return {
        status: 'SL_HIT',
        hitPrice: roundPrice(tick.bid, 2),
        hitAtMs: tick.timestampMs,
        note: 'Live tick Bid',
      };
    }
    return null;
  }

  if (tick.ask <= record.takeProfit1) {
    return {
      status: 'TP_HIT',
      hitPrice: roundPrice(tick.ask, 2),
      hitAtMs: tick.timestampMs,
      note: 'Live tick Ask',
    };
  }
  if (tick.ask >= record.stopLoss) {
    return {
      status: 'SL_HIT',
      hitPrice: roundPrice(tick.ask, 2),
      hitAtMs: tick.timestampMs,
      note: 'Live tick Ask',
    };
  }
  return null;
}

/**
 * Evaluates a signal chronologically against OHLC candle datasets ordered finest -> coarsest
 * (e.g. M1 -> M5 -> M15 -> H1), skipping partial bars that opened well before emission.
 */
export function evaluateSignalOutcomeWithCandles(
  record: SignalHistoryRecord,
  datasets: CandleTimeframeDataset[]
): EvaluatedOutcome {
  for (const ds of datasets) {
    if (ds.candles.length === 0) {
      continue;
    }
    const oldest = ds.candles[0];
    const newest = ds.candles[ds.candles.length - 1];
    const coverageSlackMs = Math.max(ds.tfMs, 15 * 60_000);
    if (oldest.timeMs > record.emittedAtMs + coverageSlackMs) {
      continue;
    }
    if (newest.timeMs + ds.tfMs <= record.emittedAtMs) {
      continue;
    }

    const sorted = [...ds.candles].sort((a, b) => a.timeMs - b.timeMs);
    let evaluatedAnyBar = false;
    for (const bar of sorted) {
      const barEndMs = bar.timeMs + ds.tfMs;
      if (barEndMs <= record.emittedAtMs) {
        continue;
      }
      // Avoid lookahead on bars that already traded long before the signal timestamp
      if (bar.timeMs < record.emittedAtMs && record.emittedAtMs - bar.timeMs > 15_000) {
        continue;
      }

      evaluatedAnyBar = true;
      const tpHit =
        record.side === 'BUY' ? bar.high >= record.takeProfit1 : bar.low <= record.takeProfit1;
      const slHit =
        record.side === 'BUY' ? bar.low <= record.stopLoss : bar.high >= record.stopLoss;

      if (tpHit && slHit) {
        return {
          status: 'AMBIGUOUS',
          hitPrice: null,
          hitAtMs: bar.timeMs,
          note: `TP & SL tersentuh di candle ${ds.timeframe} yang sama`,
        };
      }
      if (tpHit) {
        return {
          status: 'TP_HIT',
          hitPrice: roundPrice(record.takeProfit1, 2),
          hitAtMs: bar.timeMs,
          note: `Estimasi candle ${ds.timeframe}`,
        };
      }
      if (slHit) {
        return {
          status: 'SL_HIT',
          hitPrice: roundPrice(record.stopLoss, 2),
          hitAtMs: bar.timeMs,
          note: `Estimasi candle ${ds.timeframe}`,
        };
      }
    }

    if (evaluatedAnyBar) {
      return {
        status: 'OPEN',
        hitPrice: null,
        hitAtMs: null,
        note: `Belum tersentuh (cek ${ds.timeframe})`,
      };
    }
  }

  return {
    status: 'NO_DATA',
    hitPrice: null,
    hitAtMs: null,
    note: 'Data candle historis belum mencakup waktu sinyal',
  };
}

export class SignalReportService {
  private readonly stateStore: SqliteStateStore;
  private readonly provider?: IMarketDataProvider;
  private readonly logPath: string;
  private lastSyncedAtMs: number | null = null;
  private openCache: SignalHistoryRecord[] | null = null;
  private beRemindedIds: Set<string>;

  constructor(params: {
    stateStore: SqliteStateStore;
    provider?: IMarketDataProvider;
    logPath?: string;
  }) {
    this.stateStore = params.stateStore;
    this.provider = params.provider;
    this.logPath = params.logPath ?? DEFAULT_PM2_OUT_LOG_PATH;
    const savedIds = this.stateStore.getJson<string[]>(SCALP_BE_REMINDED_KEY);
    this.beRemindedIds = new Set(Array.isArray(savedIds) ? savedIds : []);
  }

  public markBreakEvenReminded(signalId: string): void {
    this.beRemindedIds.add(signalId);
    const trimmed = Array.from(this.beRemindedIds).slice(-MAX_BE_REMINDED_IDS);
    this.beRemindedIds = new Set(trimmed);
    this.stateStore.setJson(SCALP_BE_REMINDED_KEY, trimmed);
  }

  /**
   * Detects OPEN scalping signals whose live quote has progressed >= breakEvenTriggerRatio
   * (default 55%) toward TP1 so the user can manually move SL to Break-Even (SL+).
   */
  public findScalpBreakEvenAlerts(
    tick: MarketTick,
    triggerRatio: number = STRATEGY_CONFIG.scalping.breakEvenTriggerRatio
  ): ScalpBreakEvenAlert[] {
    if (!this.openCache) {
      this.openCache = this.stateStore.listOpenSignalHistory();
    }
    const alerts: ScalpBreakEvenAlert[] = [];
    for (const rec of this.openCache) {
      if (
        rec.source !== 'SCALPING' ||
        rec.status !== 'OPEN' ||
        this.beRemindedIds.has(rec.id) ||
        tick.timestampMs < rec.emittedAtMs
      ) {
        continue;
      }
      const currentPrice = rec.side === 'BUY' ? tick.bid : tick.ask;
      const targetDist =
        rec.side === 'BUY'
          ? rec.takeProfit1 - rec.entryPrice
          : rec.entryPrice - rec.takeProfit1;
      const profitDist =
        rec.side === 'BUY'
          ? currentPrice - rec.entryPrice
          : rec.entryPrice - currentPrice;

      if (targetDist <= 0 || profitDist <= 0) {
        continue;
      }
      // Do not fire BEP reminder when TP is already hit on the same tick
      if (profitDist >= targetDist) {
        continue;
      }
      const progress = profitDist / targetDist;
      if (progress >= triggerRatio) {
        alerts.push({
          signalId: rec.id,
          symbol: rec.symbol,
          side: rec.side,
          entryPrice: rec.entryPrice,
          takeProfit1: rec.takeProfit1,
          stopLoss: rec.stopLoss,
          currentPrice: roundPrice(currentPrice, 2),
          floatingProfitUsd: roundPrice(profitDist * REPORT_USD_PER_PRICE_POINT, 2),
          progressPercent: roundPrice(progress * 100, 1),
          triggeredAtMs: tick.timestampMs,
        });
      }
    }
    return alerts;
  }

  public backfillFromLogFile(customPath?: string): { totalParsed: number; imported: number } {
    const targetPath = customPath ?? this.logPath;
    if (!fs.existsSync(targetPath)) {
      return { totalParsed: 0, imported: 0 };
    }
    try {
      const text = fs.readFileSync(targetPath, 'utf8');
      const parsed = parseHistoricalSignalsFromLog(text);
      let imported = 0;
      for (const item of parsed) {
        if (this.stateStore.insertSignalHistory(item)) {
          imported++;
        }
      }
      if (imported > 0) {
        this.openCache = null;
        logger.info('Backfill riwayat sinyal dari log selesai', {
          totalParsed: parsed.length,
          imported,
        });
      }
      return { totalParsed: parsed.length, imported };
    } catch (err) {
      logger.warn('Gagal melakukan backfill riwayat sinyal dari log', {
        error: getErrorMessage(err),
      });
      return { totalParsed: 0, imported: 0 };
    }
  }

  public recordEmittedSignal(params: {
    source: SignalHistorySource;
    signal: TradeSignal;
    bid: number;
    ask: number;
    spreadPoints: number;
    score?: number | null;
    emittedAtMs?: number;
  }): boolean {
    const emittedAtMs = params.emittedAtMs ?? Date.now();
    const id = `live:${params.source}:${emittedAtMs}:${params.signal.side}:${Math.round(params.signal.entry * 100)}`;
    const inserted = this.stateStore.insertSignalHistory({
      id,
      source: params.source,
      origin: 'LIVE',
      symbol: params.signal.symbol,
      side: params.signal.side,
      entryPrice: params.signal.entry,
      bidPrice: params.bid,
      askPrice: params.ask,
      spreadPoints: params.spreadPoints,
      stopLoss: params.signal.stopLoss,
      takeProfit1: params.signal.takeProfit1,
      score: params.score ?? null,
      rrr: params.signal.rrr,
      timeframe: params.signal.timeframe,
      emittedAtMs,
      status: 'OPEN',
      note: 'Tercatat live',
    });
    if (inserted) {
      this.openCache = null;
    }
    return inserted;
  }

  public evaluateOpenSignalsWithTick(tick: MarketTick): number {
    if (!this.openCache) {
      this.openCache = this.stateStore.listOpenSignalHistory();
    }
    if (this.openCache.length === 0) {
      return 0;
    }
    let resolved = 0;
    const stillOpen: SignalHistoryRecord[] = [];
    for (const rec of this.openCache) {
      const outcome = evaluateSignalWithLiveTick(rec, tick);
      if (outcome) {
        this.stateStore.updateSignalHistoryOutcome(rec.id, {
          status: outcome.status,
          hitPrice: outcome.hitPrice,
          hitAtMs: outcome.hitAtMs,
          lastCheckedAtMs: tick.timestampMs,
          note: outcome.note,
        });
        resolved++;
      } else {
        stillOpen.push(rec);
      }
    }
    this.openCache = stillOpen;
    return resolved;
  }

  public async syncOpenOutcomesFromProvider(params?: {
    nowMs?: number;
    force?: boolean;
  }): Promise<{ checked: number; updated: number }> {
    if (!this.provider) {
      return { checked: 0, updated: 0 };
    }
    const nowMs = params?.nowMs ?? Date.now();
    if (
      !params?.force &&
      this.lastSyncedAtMs !== null &&
      nowMs - this.lastSyncedAtMs < DEFAULT_SYNC_COOLDOWN_MS
    ) {
      return { checked: 0, updated: 0 };
    }

    const unresolved = this.stateStore.listUnresolvedSignalHistory();
    if (unresolved.length === 0) {
      this.lastSyncedAtMs = nowMs;
      return { checked: 0, updated: 0 };
    }

    const [m1, m5, m15, h1] = await Promise.all([
      this.provider.getCandles('M1', 1500).catch(() => []),
      this.provider.getCandles('M5', 5000).catch(() => []),
      this.provider.getCandles('M15', 2000).catch(() => []),
      this.provider.getCandles('H1', 1000).catch(() => []),
    ]);

    const datasets: CandleTimeframeDataset[] = [
      { timeframe: 'M1', tfMs: TIMEFRAME_MS.M1, candles: m1 },
      { timeframe: 'M5', tfMs: TIMEFRAME_MS.M5, candles: m5 },
      { timeframe: 'M15', tfMs: TIMEFRAME_MS.M15, candles: m15 },
      { timeframe: 'H1', tfMs: TIMEFRAME_MS.H1, candles: h1 },
    ];

    let updated = 0;
    for (const rec of unresolved) {
      const outcome = evaluateSignalOutcomeWithCandles(rec, datasets);
      const changed =
        outcome.status !== rec.status ||
        outcome.hitPrice !== rec.hitPrice ||
        outcome.hitAtMs !== rec.hitAtMs ||
        outcome.note !== rec.note;
      if (changed || rec.lastCheckedAtMs === null) {
        this.stateStore.updateSignalHistoryOutcome(rec.id, {
          status: outcome.status,
          hitPrice: outcome.hitPrice,
          hitAtMs: outcome.hitAtMs,
          lastCheckedAtMs: nowMs,
          note: outcome.note,
        });
        if (outcome.status !== rec.status) {
          updated++;
        }
      }
    }

    this.lastSyncedAtMs = nowMs;
    this.openCache = null;
    return { checked: unresolved.length, updated };
  }

  public getMonthOptions(nowMs: number = Date.now()): ReportMonthOption[] {
    const currentKey = getCurrentWibMonthKey(nowMs);
    const keys = new Set<string>([
      shiftMonthKey(currentKey, -2),
      shiftMonthKey(currentKey, -1),
      currentKey,
    ]);
    for (const rec of this.stateStore.listAllSignalHistory()) {
      keys.add(getWibDateParts(rec.emittedAtMs).dateKey.slice(0, 7));
    }
    return Array.from(keys)
      .sort()
      .map((key) => ({
        key,
        label: formatMonthLabelId(key),
        shortLabel: formatShortMonthLabelId(key),
      }));
  }

  public buildMonthlyReport(params?: {
    monthKey?: string;
    page?: number;
    pageSize?: number;
    nowMs?: number;
  }): MonthlySignalReport {
    const nowMs = params?.nowMs ?? Date.now();
    const monthKey = params?.monthKey ?? getCurrentWibMonthKey(nowMs);
    const pageSize = Math.max(1, params?.pageSize ?? DEFAULT_REPORT_PAGE_SIZE);
    const { startMs, endMsExclusive } = getMonthRangeWib(monthKey);

    const allInMonth = this.stateStore
      .listSignalHistoryInRange(startMs, endMsExclusive)
      .sort((a, b) => b.emittedAtMs - a.emittedAtMs);
    const allEver = this.stateStore.listAllSignalHistory();
    const earliestRecordMs = allEver.length > 0 ? allEver[0].emittedAtMs : null;

    let scalpingCount = 0;
    let threeStageCount = 0;
    let ambiguousCount = 0;
    let noDataCount = 0;

    for (const rec of allInMonth) {
      if (rec.source === 'SCALPING') scalpingCount++;
      else threeStageCount++;
      if (rec.status === 'AMBIGUOUS') ambiguousCount++;
      else if (rec.status === 'NO_DATA') noDataCount++;
    }

    const monthlyPnl = summarizePnl(allInMonth);
    const resolvedCount = monthlyPnl.tpHitCount + monthlyPnl.slHitCount;
    const winRatePercent =
      resolvedCount > 0 ? roundPrice((monthlyPnl.tpHitCount / resolvedCount) * 100, 1) : null;
    const totalPages = Math.max(1, Math.ceil(allInMonth.length / pageSize));
    const page = Math.min(Math.max(1, Math.floor(params?.page ?? 1)), totalPages);
    const offset = (page - 1) * pageSize;
    const pageRecords = allInMonth.slice(offset, offset + pageSize);
    const pageSummary = summarizePnl(pageRecords);

    return {
      monthKey,
      monthLabel: formatMonthLabelId(monthKey),
      page,
      pageSize,
      totalPages,
      summary: {
        total: allInMonth.length,
        scalpingCount,
        threeStageCount,
        tpHitCount: monthlyPnl.tpHitCount,
        slHitCount: monthlyPnl.slHitCount,
        openCount: monthlyPnl.openCount,
        ambiguousCount,
        noDataCount,
        resolvedCount,
        winRatePercent,
        totalProfitUsd: monthlyPnl.totalProfitUsd,
        totalLossUsd: monthlyPnl.totalLossUsd,
        netPnlUsd: monthlyPnl.netPnlUsd,
      },
      pageSummary,
      referenceLot: REPORT_REFERENCE_LOT,
      referenceContractSize: REPORT_REFERENCE_CONTRACT_SIZE,
      records: pageRecords,
      monthOptions: this.getMonthOptions(nowMs),
      earliestRecordMs,
      lastSyncedAtMs: this.lastSyncedAtMs,
    };
  }
}
