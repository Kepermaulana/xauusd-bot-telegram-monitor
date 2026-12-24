import fs from 'node:fs';
import path from 'node:path';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';

export type StrategyMode = 'strict' | 'balanced' | 'auto';
export type EffectiveStrategyMode = 'strict' | 'balanced';

export interface StrategyModeState {
  mode: StrategyMode;
  updatedAtWib: string;
}

const SQLITE_KEY = 'strategy_mode';

const DEFAULT_STRATEGY_STATE: StrategyModeState = {
  mode: 'balanced',
  updatedAtWib: formatWibTimestamp(new Date()),
};

/**
 * Persists user-selected decision strategy mode (strict vs balanced)
 * in SQLite (when provided) or JSON fallback, migrating legacy JSON automatically.
 */
export class StrategyModeStore {
  private readonly filePath: string;
  private readonly stateStore?: SqliteStateStore;
  private state: StrategyModeState;

  constructor(
    filePath = path.resolve(process.cwd(), 'data', 'strategy-mode.json'),
    stateStore?: SqliteStateStore
  ) {
    this.filePath = filePath;
    this.stateStore = stateStore;
    this.state = this.loadInitialState();
  }

  public getMode(): StrategyMode {
    return this.state.mode;
  }

  public getState(): StrategyModeState {
    return { ...this.state };
  }

  public setMode(mode: StrategyMode): StrategyModeState {
    this.state = {
      mode,
      updatedAtWib: formatWibTimestamp(new Date()),
    };
    this.persistState();
    return this.getState();
  }

  private sanitize(parsed: Partial<StrategyModeState>): StrategyModeState {
    const mode: StrategyMode =
      parsed.mode === 'strict' || parsed.mode === 'balanced' || parsed.mode === 'auto'
        ? parsed.mode
        : 'balanced';
    return {
      mode,
      updatedAtWib:
        typeof parsed.updatedAtWib === 'string'
          ? parsed.updatedAtWib
          : formatWibTimestamp(new Date()),
    };
  }

  private loadInitialState(): StrategyModeState {
    if (this.stateStore) {
      const stored = this.stateStore.getJson<Partial<StrategyModeState>>(SQLITE_KEY);
      if (stored) {
        return this.sanitize(stored);
      }
      if (fs.existsSync(this.filePath)) {
        const migrated = this.loadFromDisk();
        this.stateStore.setJson(SQLITE_KEY, migrated);
        return migrated;
      }
      const initial: StrategyModeState = {
        ...DEFAULT_STRATEGY_STATE,
        updatedAtWib: formatWibTimestamp(new Date()),
      };
      this.stateStore.setJson(SQLITE_KEY, initial);
      return initial;
    }
    return this.loadFromDisk();
  }

  private loadFromDisk(): StrategyModeState {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.ensureDir();
        const initial: StrategyModeState = {
          ...DEFAULT_STRATEGY_STATE,
          updatedAtWib: formatWibTimestamp(new Date()),
        };
        fs.writeFileSync(this.filePath, JSON.stringify(initial, null, 2), 'utf8');
        return initial;
      }

      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<StrategyModeState>;
      return this.sanitize(parsed);
    } catch {
      return {
        ...DEFAULT_STRATEGY_STATE,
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
