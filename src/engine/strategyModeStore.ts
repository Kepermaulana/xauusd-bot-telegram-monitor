import fs from 'node:fs';
import path from 'node:path';
import { formatWibTimestamp } from '../utils/time.js';

export type StrategyMode = 'strict' | 'balanced';

export interface StrategyModeState {
  mode: StrategyMode;
  updatedAtWib: string;
}

const DEFAULT_STRATEGY_STATE: StrategyModeState = {
  mode: 'balanced',
  updatedAtWib: formatWibTimestamp(new Date()),
};

/**
 * Persists user-selected decision strategy mode (strict vs balanced) in data/strategy-mode.json.
 */
export class StrategyModeStore {
  private readonly filePath: string;
  private state: StrategyModeState;

  constructor(filePath = path.resolve(process.cwd(), 'data', 'strategy-mode.json')) {
    this.filePath = filePath;
    this.state = this.loadFromDisk();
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
    this.saveToDisk();
    return this.getState();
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
      const mode: StrategyMode =
        parsed.mode === 'strict' || parsed.mode === 'balanced' ? parsed.mode : 'balanced';

      return {
        mode,
        updatedAtWib:
          typeof parsed.updatedAtWib === 'string'
            ? parsed.updatedAtWib
            : formatWibTimestamp(new Date()),
      };
    } catch {
      return {
        ...DEFAULT_STRATEGY_STATE,
        updatedAtWib: formatWibTimestamp(new Date()),
      };
    }
  }

  private saveToDisk(): void {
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
