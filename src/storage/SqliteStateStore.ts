import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AlertDirection, PriceAlert } from '../engine/AlertManager.js';

export const DEFAULT_SQLITE_DB_PATH = path.resolve(process.cwd(), 'data', 'bot-state.db');
export const DEFAULT_UPDATE_TTL_MS = 24 * 60 * 60 * 1000;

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
}
