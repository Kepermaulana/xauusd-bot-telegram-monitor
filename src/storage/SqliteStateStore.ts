import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { AlertDirection, PriceAlert } from '../engine/AlertManager.js';
import { SignalSide } from '../engine/TradeSignal.js';

export const DEFAULT_SQLITE_DB_PATH = path.resolve(process.cwd(), 'data', 'bot-state.db');
export const DEFAULT_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;

export interface PreNewsSignalRecord {
  id: string;
  eventTitle: string;
  eventTimeUtcMs: number;
  direction: SignalSide;
  entryPrice: number;
  stopLoss: number;
  takeProfit1: number;
  createdAtMs: number;
  remindedAtMs: number | null;
}

export interface InsertPreNewsSignalInput {
  id?: string;
  eventTitle: string;
  eventTimeUtcMs: number;
  direction: SignalSide;
  entryPrice: number;
  stopLoss: number;
  takeProfit1: number;
  createdAtMs?: number;
  remindedAtMs?: number | null;
}

export type SignalHistorySource = 'SCALPING' | '3_STAGE';
export type SignalHistoryOrigin = 'LIVE' | 'LOG_BACKFILL';
export type SignalOutcomeStatus = 'OPEN' | 'TP_HIT' | 'SL_HIT' | 'AMBIGUOUS' | 'NO_DATA';

export interface SignalHistoryRecord {
  id: string;
  source: SignalHistorySource;
  origin: SignalHistoryOrigin;
  symbol: string;
  side: SignalSide;
  entryPrice: number;
  bidPrice: number | null;
  askPrice: number | null;
  spreadPoints: number | null;
  stopLoss: number;
  takeProfit1: number;
  score: number | null;
  rrr: number | null;
  timeframe: string | null;
  emittedAtMs: number;
  status: SignalOutcomeStatus;
  hitPrice: number | null;
  hitAtMs: number | null;
  lastCheckedAtMs: number | null;
  note: string | null;
}

export interface InsertSignalHistoryInput {
  id: string;
  source: SignalHistorySource;
  origin: SignalHistoryOrigin;
  symbol: string;
  side: SignalSide;
  entryPrice: number;
  bidPrice?: number | null;
  askPrice?: number | null;
  spreadPoints?: number | null;
  stopLoss: number;
  takeProfit1: number;
  score?: number | null;
  rrr?: number | null;
  timeframe?: string | null;
  emittedAtMs: number;
  status?: SignalOutcomeStatus;
  hitPrice?: number | null;
  hitAtMs?: number | null;
  lastCheckedAtMs?: number | null;
  note?: string | null;
}

export interface UpdateSignalHistoryOutcomeInput {
  status: SignalOutcomeStatus;
  hitPrice: number | null;
  hitAtMs: number | null;
  lastCheckedAtMs: number;
  note?: string | null;
}

/**
 * Lightweight SQLite persistence layer using Node.js built-in node:sqlite (WAL mode).
 * Zero external dependencies (no Redis/Docker) for 1 GB RAM VPS deployments.
 */
export class SqliteStateStore {
  private readonly db: DatabaseSync;
  private insertCountSincePrune = 0;

  constructor(dbPath: string = DEFAULT_SQLITE_DB_PATH) {
    if (dbPath !== ':memory:') {
      const dir = path.dirname(dbPath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
    }

    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS price_alerts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        target_price REAL NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('ABOVE', 'BELOW')),
        created_at_wib TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS kv_state (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at_ms INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS processed_updates (
        update_id INTEGER PRIMARY KEY,
        processed_at_ms INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_processed_updates_ts
        ON processed_updates(processed_at_ms);

      CREATE TABLE IF NOT EXISTS pre_news_signals (
        id TEXT PRIMARY KEY,
        event_title TEXT NOT NULL,
        event_time_utc_ms INTEGER NOT NULL,
        direction TEXT NOT NULL CHECK (direction IN ('BUY', 'SELL')),
        entry_price REAL NOT NULL,
        stop_loss REAL NOT NULL,
        take_profit1 REAL NOT NULL,
        created_at_ms INTEGER NOT NULL,
        reminded_at_ms INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_pre_news_signals_pending
        ON pre_news_signals(reminded_at_ms, event_time_utc_ms);

      CREATE TABLE IF NOT EXISTS signal_history (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL CHECK (source IN ('SCALPING', '3_STAGE')),
        origin TEXT NOT NULL CHECK (origin IN ('LIVE', 'LOG_BACKFILL')),
        symbol TEXT NOT NULL,
        side TEXT NOT NULL CHECK (side IN ('BUY', 'SELL')),
        entry_price REAL NOT NULL,
        bid_price REAL,
        ask_price REAL,
        spread_points INTEGER,
        stop_loss REAL NOT NULL,
        take_profit1 REAL NOT NULL,
        score INTEGER,
        rrr REAL,
        timeframe TEXT,
        emitted_at_ms INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'TP_HIT', 'SL_HIT', 'AMBIGUOUS', 'NO_DATA')),
        hit_price REAL,
        hit_at_ms INTEGER,
        last_checked_at_ms INTEGER,
        note TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_signal_history_emitted
        ON signal_history(emitted_at_ms);

      CREATE INDEX IF NOT EXISTS idx_signal_history_status
        ON signal_history(status);
    `);
  }

  public close(): void {
    this.db.close();
  }

  public insertAlert(
    targetPrice: number,
    direction: AlertDirection,
    createdAtWib: string
  ): PriceAlert {
    const stmt = this.db.prepare(
      'INSERT INTO price_alerts (target_price, direction, created_at_wib) VALUES (?, ?, ?)'
    );
    const result = stmt.run(targetPrice, direction, createdAtWib);
    return {
      id: Number(result.lastInsertRowid),
      targetPrice,
      direction,
      createdAtWib,
    };
  }

  public listAlerts(): PriceAlert[] {
    const stmt = this.db.prepare(
      'SELECT id, target_price, direction, created_at_wib FROM price_alerts ORDER BY id ASC'
    );
    const rows = stmt.all() as Array<{
      id: number;
      target_price: number;
      direction: AlertDirection;
      created_at_wib: string;
    }>;
    return rows.map((row) => ({
      id: Number(row.id),
      targetPrice: Number(row.target_price),
      direction: row.direction,
      createdAtWib: row.created_at_wib,
    }));
  }

  public deleteAlert(id: number): boolean {
    const stmt = this.db.prepare('DELETE FROM price_alerts WHERE id = ?');
    const result = stmt.run(id);
    return Number(result.changes) > 0;
  }

  public getJson<T>(key: string): T | null {
    const stmt = this.db.prepare('SELECT value_json FROM kv_state WHERE key = ?');
    const row = stmt.get(key) as { value_json?: string } | undefined;
    if (!row || typeof row.value_json !== 'string') {
      return null;
    }
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return null;
    }
  }

  public setJson<T>(key: string, value: T, nowMs: number = Date.now()): void {
    const stmt = this.db.prepare(`
      INSERT INTO kv_state (key, value_json, updated_at_ms)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_at_ms = excluded.updated_at_ms
    `);
    stmt.run(key, JSON.stringify(value), nowMs);
  }

  /**
   * Records a Telegram update_id atomically.
   * Returns true if the update is new, false if it was already processed (duplicate).
   */
  public markUpdateProcessedIfNew(
    updateId: number,
    nowMs: number = Date.now(),
    ttlMs: number = DEFAULT_UPDATE_TTL_MS
  ): boolean {
    const insertStmt = this.db.prepare(
      'INSERT OR IGNORE INTO processed_updates (update_id, processed_at_ms) VALUES (?, ?)'
    );
    const result = insertStmt.run(updateId, nowMs);
    const isNew = Number(result.changes) > 0;

    this.insertCountSincePrune++;
    if (this.insertCountSincePrune >= 50) {
      this.insertCountSincePrune = 0;
      this.pruneExpiredUpdates(nowMs, ttlMs);
    }

    return isNew;
  }

  public pruneExpiredUpdates(
    nowMs: number = Date.now(),
    ttlMs: number = DEFAULT_UPDATE_TTL_MS
  ): number {
    const cutoff = nowMs - ttlMs;
    const stmt = this.db.prepare('DELETE FROM processed_updates WHERE processed_at_ms < ?');
    const result = stmt.run(cutoff);
    return Number(result.changes);
  }

  public insertPreNewsSignal(input: InsertPreNewsSignalInput): PreNewsSignalRecord {
    const createdAtMs = input.createdAtMs ?? Date.now();
    const id =
      input.id ??
      `${input.eventTimeUtcMs}-${createdAtMs}-${input.direction}-${Math.round(input.entryPrice * 100)}`;
    const remindedAtMs = input.remindedAtMs ?? null;

    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO pre_news_signals (
        id,
        event_title,
        event_time_utc_ms,
        direction,
        entry_price,
        stop_loss,
        take_profit1,
        created_at_ms,
        reminded_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      id,
      input.eventTitle,
      input.eventTimeUtcMs,
      input.direction,
      input.entryPrice,
      input.stopLoss,
      input.takeProfit1,
      createdAtMs,
      remindedAtMs
    );

    const selectStmt = this.db.prepare(`
      SELECT
        id,
        event_title,
        event_time_utc_ms,
        direction,
        entry_price,
        stop_loss,
        take_profit1,
        created_at_ms,
        reminded_at_ms
      FROM pre_news_signals
      WHERE id = ?
    `);
    const row = selectStmt.get(id) as {
      id: string;
      event_title: string;
      event_time_utc_ms: number;
      direction: SignalSide;
      entry_price: number;
      stop_loss: number;
      take_profit1: number;
      created_at_ms: number;
      reminded_at_ms: number | null;
    };

    return this.mapPreNewsRow(row);
  }

  public listPreNewsSignals(): PreNewsSignalRecord[] {
    const stmt = this.db.prepare(`
      SELECT
        id,
        event_title,
        event_time_utc_ms,
        direction,
        entry_price,
        stop_loss,
        take_profit1,
        created_at_ms,
        reminded_at_ms
      FROM pre_news_signals
      ORDER BY event_time_utc_ms ASC, created_at_ms ASC
    `);
    const rows = stmt.all() as Array<{
      id: string;
      event_title: string;
      event_time_utc_ms: number;
      direction: SignalSide;
      entry_price: number;
      stop_loss: number;
      take_profit1: number;
      created_at_ms: number;
      reminded_at_ms: number | null;
    }>;
    return rows.map((row) => this.mapPreNewsRow(row));
  }

  /**
   * Lists unreminded Pre-News Positioning signals currently inside the T-15m .. T-5m
   * protection reminder window prior to their High-Impact USD release.
   */
  public listPendingPreNewsReminders(
    nowMs: number = Date.now(),
    windowStartMinutes: number = STRATEGY_CONFIG.newsGuard.preNewsReminderStartMinutes,
    windowEndMinutes: number = STRATEGY_CONFIG.newsGuard.preNewsReminderEndMinutes
  ): PreNewsSignalRecord[] {
    const minEventTimeMs = nowMs + windowEndMinutes * 60_000;
    const maxEventTimeMs = nowMs + windowStartMinutes * 60_000;
    const stmt = this.db.prepare(`
      SELECT
        id,
        event_title,
        event_time_utc_ms,
        direction,
        entry_price,
        stop_loss,
        take_profit1,
        created_at_ms,
        reminded_at_ms
      FROM pre_news_signals
      WHERE reminded_at_ms IS NULL
        AND event_time_utc_ms >= ?
        AND event_time_utc_ms <= ?
      ORDER BY event_time_utc_ms ASC, created_at_ms ASC
    `);
    const rows = stmt.all(minEventTimeMs, maxEventTimeMs) as Array<{
      id: string;
      event_title: string;
      event_time_utc_ms: number;
      direction: SignalSide;
      entry_price: number;
      stop_loss: number;
      take_profit1: number;
      created_at_ms: number;
      reminded_at_ms: number | null;
    }>;
    return rows.map((row) => this.mapPreNewsRow(row));
  }

  public markPreNewsSignalReminded(id: string, remindedAtMs: number = Date.now()): boolean {
    const stmt = this.db.prepare(
      'UPDATE pre_news_signals SET reminded_at_ms = ? WHERE id = ? AND reminded_at_ms IS NULL'
    );
    const result = stmt.run(remindedAtMs, id);
    return Number(result.changes) > 0;
  }

  public markPreNewsSignalsReminded(ids: string[], remindedAtMs: number = Date.now()): number {
    let updated = 0;
    for (const id of ids) {
      if (this.markPreNewsSignalReminded(id, remindedAtMs)) {
        updated++;
      }
    }
    return updated;
  }

  private mapPreNewsRow(row: {
    id: string;
    event_title: string;
    event_time_utc_ms: number;
    direction: SignalSide;
    entry_price: number;
    stop_loss: number;
    take_profit1: number;
    created_at_ms: number;
    reminded_at_ms: number | null;
  }): PreNewsSignalRecord {
    return {
      id: row.id,
      eventTitle: row.event_title,
      eventTimeUtcMs: Number(row.event_time_utc_ms),
      direction: row.direction,
      entryPrice: Number(row.entry_price),
      stopLoss: Number(row.stop_loss),
      takeProfit1: Number(row.take_profit1),
      createdAtMs: Number(row.created_at_ms),
      remindedAtMs: row.reminded_at_ms === null ? null : Number(row.reminded_at_ms),
    };
  }

  public insertSignalHistory(input: InsertSignalHistoryInput): boolean {
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO signal_history (
        id,
        source,
        origin,
        symbol,
        side,
        entry_price,
        bid_price,
        ask_price,
        spread_points,
        stop_loss,
        take_profit1,
        score,
        rrr,
        timeframe,
        emitted_at_ms,
        status,
        hit_price,
        hit_at_ms,
        last_checked_at_ms,
        note
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const result = stmt.run(
      input.id,
      input.source,
      input.origin,
      input.symbol,
      input.side,
      input.entryPrice,
      input.bidPrice ?? null,
      input.askPrice ?? null,
      input.spreadPoints ?? null,
      input.stopLoss,
      input.takeProfit1,
      input.score ?? null,
      input.rrr ?? null,
      input.timeframe ?? null,
      input.emittedAtMs,
      input.status ?? 'OPEN',
      input.hitPrice ?? null,
      input.hitAtMs ?? null,
      input.lastCheckedAtMs ?? null,
      input.note ?? null
    );
    return Number(result.changes) > 0;
  }

  public listSignalHistoryInRange(startMs: number, endMsExclusive: number): SignalHistoryRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM signal_history
      WHERE emitted_at_ms >= ? AND emitted_at_ms < ?
      ORDER BY emitted_at_ms ASC
    `);
    const rows = stmt.all(startMs, endMsExclusive) as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSignalHistoryRow(row));
  }

  public listAllSignalHistory(): SignalHistoryRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM signal_history
      ORDER BY emitted_at_ms ASC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSignalHistoryRow(row));
  }

  public listUnresolvedSignalHistory(): SignalHistoryRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM signal_history
      WHERE status IN ('OPEN', 'NO_DATA')
      ORDER BY emitted_at_ms ASC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSignalHistoryRow(row));
  }

  public listOpenSignalHistory(): SignalHistoryRecord[] {
    const stmt = this.db.prepare(`
      SELECT * FROM signal_history
      WHERE status = 'OPEN'
      ORDER BY emitted_at_ms ASC
    `);
    const rows = stmt.all() as Array<Record<string, unknown>>;
    return rows.map((row) => this.mapSignalHistoryRow(row));
  }

  public updateSignalHistoryOutcome(
    id: string,
    update: UpdateSignalHistoryOutcomeInput
  ): boolean {
    const stmt = this.db.prepare(`
      UPDATE signal_history
      SET
        status = ?,
        hit_price = ?,
        hit_at_ms = ?,
        last_checked_at_ms = ?,
        note = ?
      WHERE id = ?
    `);
    const result = stmt.run(
      update.status,
      update.hitPrice,
      update.hitAtMs,
      update.lastCheckedAtMs,
      update.note ?? null,
      id
    );
    return Number(result.changes) > 0;
  }

  private mapSignalHistoryRow(row: Record<string, unknown>): SignalHistoryRecord {
    return {
      id: String(row.id),
      source: row.source as SignalHistorySource,
      origin: row.origin as SignalHistoryOrigin,
      symbol: String(row.symbol),
      side: row.side as SignalSide,
      entryPrice: Number(row.entry_price),
      bidPrice: row.bid_price === null || row.bid_price === undefined ? null : Number(row.bid_price),
      askPrice: row.ask_price === null || row.ask_price === undefined ? null : Number(row.ask_price),
      spreadPoints:
        row.spread_points === null || row.spread_points === undefined
          ? null
          : Number(row.spread_points),
      stopLoss: Number(row.stop_loss),
      takeProfit1: Number(row.take_profit1),
      score: row.score === null || row.score === undefined ? null : Number(row.score),
      rrr: row.rrr === null || row.rrr === undefined ? null : Number(row.rrr),
      timeframe: row.timeframe === null || row.timeframe === undefined ? null : String(row.timeframe),
      emittedAtMs: Number(row.emitted_at_ms),
      status: row.status as SignalOutcomeStatus,
      hitPrice: row.hit_price === null || row.hit_price === undefined ? null : Number(row.hit_price),
      hitAtMs: row.hit_at_ms === null || row.hit_at_ms === undefined ? null : Number(row.hit_at_ms),
      lastCheckedAtMs:
        row.last_checked_at_ms === null || row.last_checked_at_ms === undefined
          ? null
          : Number(row.last_checked_at_ms),
      note: row.note === null || row.note === undefined ? null : String(row.note),
    };
  }
}
