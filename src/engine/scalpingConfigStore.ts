import fs from 'node:fs';
import path from 'node:path';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { roundPrice } from '../providers/IMarketDataProvider.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';

export interface ScalpingTargetConfig {
  tpUsd: number;
  slUsd: number;
  updatedAtWib: string;
}

const SQLITE_KEY = 'scalping_config';

function clampUsd(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }
  const min = STRATEGY_CONFIG.scalping.minTpSlUsd;
  const max = STRATEGY_CONFIG.scalping.maxTpSlUsd;
  return roundPrice(Math.min(max, Math.max(min, value)), 2);
}

/**
 * Persists user-configured scalping TP/SL USD distances (default $12 TP / $12 SL)
 * in SQLite (when provided) or JSON fallback.
 */
export class ScalpingConfigStore {
  private readonly filePath: string;
  private readonly stateStore?: SqliteStateStore;
  private readonly migrateFromDisk: boolean;
  private readonly defaultTpUsd: number;
  private readonly defaultSlUsd: number;
  private state: ScalpingTargetConfig;

  constructor(options?: {
    filePath?: string;
    stateStore?: SqliteStateStore;
    defaultTpUsd?: number;
    defaultSlUsd?: number;
    migrateFromDisk?: boolean;
  }) {
    this.filePath =
      options?.filePath ?? path.resolve(process.cwd(), 'data', 'scalping-config.json');
    this.stateStore = options?.stateStore;
    // Avoid pulling workspace data/scalping-config.json into isolated stores with explicit defaults
    this.migrateFromDisk =
      options?.migrateFromDisk ??
      Boolean(
        options?.filePath !== undefined ||
          (options?.defaultTpUsd === undefined && options?.defaultSlUsd === undefined)
      );
    this.defaultTpUsd = clampUsd(
      options?.defaultTpUsd ?? STRATEGY_CONFIG.scalping.defaultTpUsd,
      STRATEGY_CONFIG.scalping.defaultTpUsd
    );
    this.defaultSlUsd = clampUsd(
      options?.defaultSlUsd ?? STRATEGY_CONFIG.scalping.defaultSlUsd,
      STRATEGY_CONFIG.scalping.defaultSlUsd
    );
    this.state = this.loadInitialState();
  }

  public getConfig(): ScalpingTargetConfig {
    return { ...this.state };
  }

  public updateTargets(params: { tpUsd?: number; slUsd?: number }): ScalpingTargetConfig {
    const nextTp =
      params.tpUsd !== undefined
        ? clampUsd(params.tpUsd, this.state.tpUsd)
        : this.state.tpUsd;
    const nextSl =
      params.slUsd !== undefined
        ? clampUsd(params.slUsd, this.state.slUsd)
        : this.state.slUsd;

    this.state = {
      tpUsd: nextTp,
      slUsd: nextSl,
      updatedAtWib: formatWibTimestamp(new Date()),
    };
    this.persistState();
    return this.getConfig();
  }

  public resetToDefaults(): ScalpingTargetConfig {
    this.state = {
      tpUsd: this.defaultTpUsd,
      slUsd: this.defaultSlUsd,
      updatedAtWib: formatWibTimestamp(new Date()),
    };
    this.persistState();
    return this.getConfig();
  }

  private sanitize(parsed: Partial<ScalpingTargetConfig>): ScalpingTargetConfig {
    return {
      tpUsd: clampUsd(Number(parsed.tpUsd), this.defaultTpUsd),
      slUsd: clampUsd(Number(parsed.slUsd), this.defaultSlUsd),
      updatedAtWib:
        typeof parsed.updatedAtWib === 'string'
          ? parsed.updatedAtWib
          : formatWibTimestamp(new Date()),
    };
  }

  private loadInitialState(): ScalpingTargetConfig {
    if (this.stateStore) {
      const stored = this.stateStore.getJson<Partial<ScalpingTargetConfig>>(SQLITE_KEY);
      if (stored) {
        return this.sanitize(stored);
      }
      if (this.migrateFromDisk && fs.existsSync(this.filePath)) {
        const migrated = this.loadFromDisk();
        this.stateStore.setJson(SQLITE_KEY, migrated);
        return migrated;
      }
      const initial: ScalpingTargetConfig = {
        tpUsd: this.defaultTpUsd,
        slUsd: this.defaultSlUsd,
        updatedAtWib: formatWibTimestamp(new Date()),
      };
      this.stateStore.setJson(SQLITE_KEY, initial);
      return initial;
    }
    return this.loadFromDisk();
  }

  private loadFromDisk(): ScalpingTargetConfig {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.ensureDir();
        const initial: ScalpingTargetConfig = {
          tpUsd: this.defaultTpUsd,
          slUsd: this.defaultSlUsd,
          updatedAtWib: formatWibTimestamp(new Date()),
        };
        fs.writeFileSync(this.filePath, JSON.stringify(initial, null, 2), 'utf8');
        return initial;
      }

      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ScalpingTargetConfig>;
      return this.sanitize(parsed);
    } catch {
      return {
        tpUsd: this.defaultTpUsd,
        slUsd: this.defaultSlUsd,
        updatedAtWib: formatWibTimestamp(new Date()),
      };
    }
  }

  private persistState(): void {
    if (this.stateStore) {
      this.stateStore.setJson(SQLITE_KEY, this.state);
      return;
    }
    this.ensureDir();
    fs.writeFileSync(this.filePath, JSON.stringify(this.state, null, 2), 'utf8');
  }

  private ensureDir(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
  }
}
