import fs from 'node:fs';
import path from 'node:path';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';

export type FedStance = 'HAWKISH' | 'NEUTRAL' | 'DOVISH';
export type SafeHavenRisk = 'NORMAL' | 'ELEVATED';

export interface MacroState {
  fedStance: FedStance;
  safeHavenRisk: SafeHavenRisk;
  updatedAtWib: string;
}

const SQLITE_KEY = 'macro_state';

const DEFAULT_MACRO_STATE: MacroState = {
  fedStance: 'NEUTRAL',
  safeHavenRisk: 'NORMAL',
  updatedAtWib: formatWibTimestamp(new Date()),
};

export class MacroContextStore {
  private readonly filePath: string;
  private readonly stateStore?: SqliteStateStore;
  private state: MacroState;

  constructor(
    filePath = path.resolve(process.cwd(), 'data', 'macro-state.json'),
    stateStore?: SqliteStateStore
  ) {
    this.filePath = filePath;
    this.stateStore = stateStore;
    this.state = this.loadInitialState();
  }

  public getState(): MacroState {
    return { ...this.state };
  }

  public setFedStance(fedStance: FedStance): MacroState {
    this.state = {
      ...this.state,
      fedStance,
      updatedAtWib: formatWibTimestamp(new Date()),
    };
    this.persistState();
    return this.getState();
  }

  public setSafeHavenRisk(safeHavenRisk: SafeHavenRisk): MacroState {
    this.state = {
      ...this.state,
      safeHavenRisk,
      updatedAtWib: formatWibTimestamp(new Date()),
    };
    this.persistState();
    return this.getState();
  }

  private sanitize(parsed: Partial<MacroState>): MacroState {
    const fedStance: FedStance =
      parsed.fedStance === 'HAWKISH' ||
      parsed.fedStance === 'DOVISH' ||
      parsed.fedStance === 'NEUTRAL'
        ? parsed.fedStance
        : 'NEUTRAL';
    const safeHavenRisk: SafeHavenRisk =
      parsed.safeHavenRisk === 'ELEVATED' || parsed.safeHavenRisk === 'NORMAL'
        ? parsed.safeHavenRisk
        : 'NORMAL';

    return {
      fedStance,
      safeHavenRisk,
      updatedAtWib:
        typeof parsed.updatedAtWib === 'string'
          ? parsed.updatedAtWib
          : formatWibTimestamp(new Date()),
    };
  }

  private loadInitialState(): MacroState {
    if (this.stateStore) {
      const stored = this.stateStore.getJson<Partial<MacroState>>(SQLITE_KEY);
      if (stored) {
        return this.sanitize(stored);
      }
      // Migrate automatically from legacy JSON file if present
      if (fs.existsSync(this.filePath)) {
        const migrated = this.loadFromDisk();
        this.stateStore.setJson(SQLITE_KEY, migrated);
        return migrated;
      }
      const initial = { ...DEFAULT_MACRO_STATE, updatedAtWib: formatWibTimestamp(new Date()) };
      this.stateStore.setJson(SQLITE_KEY, initial);
      return initial;
    }
    return this.loadFromDisk();
  }

  private loadFromDisk(): MacroState {
    try {
      if (!fs.existsSync(this.filePath)) {
        this.ensureDir();
        const initial = { ...DEFAULT_MACRO_STATE, updatedAtWib: formatWibTimestamp(new Date()) };
        fs.writeFileSync(this.filePath, JSON.stringify(initial, null, 2), 'utf8');
        return initial;
      }

      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<MacroState>;
      return this.sanitize(parsed);
    } catch {
      return { ...DEFAULT_MACRO_STATE, updatedAtWib: formatWibTimestamp(new Date()) };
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
