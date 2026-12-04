export type Timeframe = 'M1' | 'M5' | 'M15' | 'H1' | 'H4' | 'D1';

export interface MarketTick {
  symbol: string;
  bid: number;
  ask: number;
  spreadPoints: number;
  timestampMs: number;
  serverTimeMs?: number;
  dailyOpen?: number;
  dailyChangePercent?: number;
}

export interface Candle {
  timeMs: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface SymbolSpecification {
  symbol: string;
  contractSize: number;
  digits: number;
  pointSize: number;
  minVolume: number;
  maxVolume: number;
  volumeStep: number;
}

export type BrokerAccountType = 'REAL' | 'DEMO' | 'CONTEST' | 'SIMULATION';

export interface AccountSnapshot {
  balance: number;
  equity: number;
  currency: string;
  leverage?: number;
  server?: string;
  broker?: string;
  accountType?: BrokerAccountType;
  login?: number;
  investorMode?: boolean;
  isReadOnly: true;
  updatedAtMs: number;
}

/**
 * Strictly read-only market data interface.
 * Implementations MUST NEVER expose order execution or position mutation methods.
 */
export interface IMarketDataProvider {
  readonly name: string;
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getTick(): Promise<MarketTick>;
  getCandles(timeframe: Timeframe, count: number): Promise<Candle[]>;
  getAccountInfo(): Promise<AccountSnapshot>;
  getExternalCandles?(symbol: string, timeframe: Timeframe, count: number): Promise<Candle[]>;
  getActiveSymbol?(): string;
  getSymbolSpecification?(): SymbolSpecification;
  isHealthy(): boolean;
}

export const TIMEFRAME_MS: Record<Timeframe, number> = {
  M1: 60 * 1000,
  M5: 5 * 60 * 1000,
  M15: 15 * 60 * 1000,
  H1: 60 * 60 * 1000,
  H4: 4 * 60 * 60 * 1000,
  D1: 24 * 60 * 60 * 1000,
};

export function roundPrice(value: number, decimals = 2): number {
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

export function calculateSpreadPoints(bid: number, ask: number, pointSize: number): number {
  if (pointSize <= 0) {
    return 0;
  }
  return Math.max(0, Math.round((ask - bid) / pointSize));
}
