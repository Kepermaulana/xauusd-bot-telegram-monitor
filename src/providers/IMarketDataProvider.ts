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

export interface ProviderResourceUsage {
  mode: string;
  callsLastMinute: number;
  maxCallsPerMinute: number;
  callsLastHour: number;
  maxCallsPerHour: number;
  callsToday: number;
  maxCallsPerDay: number;
  cacheHits: number;
  cooldownRemainingSec: number;
  total429Count: number;
  weekendUndeployed?: boolean;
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
  getResourceUsage?(): ProviderResourceUsage;
  onMarketScheduleCheck?(nowMs?: number): Promise<void>;
  reconnectIfNeeded?(): Promise<boolean>;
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

export const STANDARD_XAU_POINT_SIZE = 0.01;

/**
 * Converts broker-native spread points to standard $0.01-equivalent XAU/USD points
 * so spread thresholds behave consistently on both 2-decimal (0.01) and 3-decimal (0.001) brokers.
 */
export function normalizeSpreadToStandardPoints(
  spreadPoints: number,
  pointSize = STANDARD_XAU_POINT_SIZE
): number {
  if (!Number.isFinite(spreadPoints) || spreadPoints <= 0) {
    return 0;
  }
  const safePointSize =
    Number.isFinite(pointSize) && pointSize > 0 ? pointSize : STANDARD_XAU_POINT_SIZE;
  return roundPrice((spreadPoints * safePointSize) / STANDARD_XAU_POINT_SIZE, 2);
}

/**
 * Returns closed candles strictly excluding any currently forming bar.
 * When nowMs is supplied, only drops the trailing bar if it is still open relative to nowMs
 * (so providers pushing closed-only bars such as MT5 CopyRates(..., shift=1) never lose a valid closed bar).
 */
export function getClosedCandlesForTimeframe(
  candles: Candle[],
  tfMs: number,
  nowMs?: number
): Candle[] {
  if (candles.length === 0) {
    return [];
  }
  if (nowMs === undefined || !Number.isFinite(nowMs)) {
    return candles.length > 1 ? candles.slice(0, -1) : candles;
  }
  const clockSkewToleranceMs = 60_000;
  let endIndex = candles.length;
  while (endIndex > 0) {
    const candidate = candles[endIndex - 1];
    if (candidate.timeMs <= nowMs + clockSkewToleranceMs && candidate.timeMs + tfMs > nowMs) {
      endIndex -= 1;
    } else {
      break;
    }
  }
  return endIndex === candles.length ? candles : candles.slice(0, endIndex);
}
