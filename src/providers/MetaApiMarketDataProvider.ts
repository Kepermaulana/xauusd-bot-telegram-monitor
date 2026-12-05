import MetaApi from 'metaapi.cloud-sdk/node';
import {
  AccountSnapshot,
  BrokerAccountType,
  Candle,
  IMarketDataProvider,
  MarketTick,
  SymbolSpecification,
  TIMEFRAME_MS,
  Timeframe,
  calculateSpreadPoints,
  roundPrice,
} from './IMarketDataProvider.js';
import {
  createDefaultXauSpecification,
  deriveDigitsFromPoint,
  resolveGoldSymbol,
} from './symbolResolver.js';
import { createLogger } from '../utils/logger.js';
import { getServerTradingDayKey } from '../indicators/vwapCalculator.js';

const logger = createLogger('MetaApiProvider');

const METAAPI_TIMEFRAME_MAP: Record<Timeframe, string> = {
  M1: '1m',
  M5: '5m',
  M15: '15m',
  H1: '1h',
  H4: '4h',
  D1: '1d',
};

export interface MetaApiCandleRecord {
  time: Date | string;
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume?: number;
  volume?: number;
}

export interface MetaApiRpcConnection {
  connect(): Promise<void>;
  waitSynchronized(timeoutInSeconds?: number): Promise<void>;
  close(): Promise<void>;
  getSymbols(): Promise<string[]>;
  getSymbolSpecification(symbol: string): Promise<{
    symbol?: string;
    tickSize?: number;
    digits?: number;
    contractSize?: number;
    minVolume?: number;
    maxVolume?: number;
    volumeStep?: number;
  }>;
  getSymbolPrice(
    symbol: string,
    keepSubscription?: boolean
  ): Promise<{ bid: number; ask: number; time?: Date | string }>;
  getAccountInformation(): Promise<{
    balance: number;
    equity: number;
    currency: string;
    leverage?: number;
    server?: string;
    broker?: string;
    type?: string;
    login?: number;
    investorMode?: boolean;
  }>;
}

export interface MetaApiAccountHandle {
  state: string;
  connectionStatus?: string;
  deploy(): Promise<void>;
  waitConnected(): Promise<void>;
  getRPCConnection(): MetaApiRpcConnection;
  getHistoricalCandles(
    symbol: string,
    timeframe: string,
    startTime?: Date,
    limit?: number
  ): Promise<MetaApiCandleRecord[]>;
}

export interface MetaApiClientLike {
  metatraderAccountApi: {
    getAccount(accountId: string): Promise<MetaApiAccountHandle>;
  };
}

export interface MetaApiProviderOptions {
  token: string;
  accountId: string;
  symbol: string;
  pointSize: number;
  defaultEquityUsd: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxAttempts?: number;
  clientFactory?: (token: string) => MetaApiClientLike;
  sleepFn?: (ms: number) => Promise<void>;
}

function mapBrokerAccountType(rawType?: string): BrokerAccountType | undefined {
  if (!rawType) {
    return undefined;
  }
  const upper = rawType.toUpperCase();
  if (upper.includes('REAL')) {
    return 'REAL';
  }
  if (upper.includes('DEMO')) {
    return 'DEMO';
  }
  if (upper.includes('CONTEST')) {
    return 'CONTEST';
  }
  return undefined;
}

/**
 * Strictly read-only MetaApi Cloud adapter (macOS-friendly headless MT5 access).
 * Supports dynamic FBS gold symbol auto-discovery, broker contract specification reading,
 * and exponential backoff auto-reconnect. NEVER accesses order-sending APIs.
 */
export class MetaApiMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'metaapi';
  private readonly options: MetaApiProviderOptions;
  private account: MetaApiAccountHandle | null = null;
  private connection: MetaApiRpcConnection | null = null;
  private connected = false;
  private activeSymbol: string;
  private symbolSpec: SymbolSpecification;
  private cachedAccountInfo: AccountSnapshot | null = null;
  private reconnectingPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private pendingReconnectAbort: (() => void) | null = null;
  private cachedDailyOpen: { dayKey: string; value: number; expiresAtMs: number } | null = null;

  constructor(options: MetaApiProviderOptions) {
    this.options = options;
    this.activeSymbol = options.symbol;
    this.symbolSpec = createDefaultXauSpecification(options.symbol, options.pointSize);
  }

  public getActiveSymbol(): string {
    return this.activeSymbol;
  }

  public getSymbolSpecification(): SymbolSpecification {
    return { ...this.symbolSpec };
  }

  public async connect(): Promise<void> {
    this.shuttingDown = false;
    await this.establishConnectionWithBackoff();
  }

  private abortableSleep(ms: number): Promise<void> {
    if (this.options.sleepFn) {
      return this.options.sleepFn(ms);
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingReconnectAbort = null;
        resolve();
      }, ms);
      this.pendingReconnectAbort = () => {
        clearTimeout(timer);
        this.pendingReconnectAbort = null;
        resolve();
      };
    });
  }

  private async establishConnectionWithBackoff(): Promise<void> {
    const maxAttempts = this.options.reconnectMaxAttempts ?? 4;
    const baseDelayMs = this.options.reconnectBaseDelayMs ?? 1000;

    let lastError: Error | null = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (this.shuttingDown) {
        throw new Error('Koneksi MetaApi dibatalkan karena shutdown');
      }
      try {
        await this.connectOnce();
        return;
      } catch (error) {
        lastError = error as Error;
        this.connected = false;
        logger.warn(`Koneksi MetaApi percobaan ${attempt}/${maxAttempts} gagal`, {
          error: lastError.message,
        });
        if (attempt < maxAttempts && !this.shuttingDown) {
          const delayMs = Math.min(30_000, baseDelayMs * 2 ** (attempt - 1));
          logger.info(`Mencoba reconnect MetaApi dalam ${delayMs} ms (exponential backoff)...`);
          await this.abortableSleep(delayMs);
        }
      }
    }

    throw lastError ?? new Error('Gagal terhubung ke MetaApi setelah beberapa percobaan.');
  }

  private async connectOnce(): Promise<void> {
    if (this.connection) {
      try {
        await this.connection.close();
      } catch {
        // Ignore stale socket close errors
      }
    }

    const client = this.createClient();
    const account = await client.metatraderAccountApi.getAccount(this.options.accountId);

    if (account.state !== 'DEPLOYED') {
      logger.info('Deploying MetaApi account connection...');
      await account.deploy();
    }

    await account.waitConnected();
    const rpc = account.getRPCConnection();
    await rpc.connect();
    await rpc.waitSynchronized(30);

    // Resolve symbol dynamically (handles FBS suffixes such as XAUUSDc / XAUUSDm / XAUUSD.p / GOLD)
    const availableSymbols = await rpc.getSymbols();
    const resolved = resolveGoldSymbol(this.options.symbol, availableSymbols);
    this.activeSymbol = resolved.symbol;

    if (resolved.autoDiscovered) {
      logger.info(
        `Auto-discovery simbol emas FBS: "${this.options.symbol}" -> simbol aktif "${this.activeSymbol}"`
      );
    } else {
      logger.info(`Simbol aktif terverifikasi di broker: "${this.activeSymbol}"`);
    }

    // Read actual broker contract specification
    try {
      const rawSpec = await rpc.getSymbolSpecification(this.activeSymbol);
      const pointSize =
        rawSpec.tickSize && rawSpec.tickSize > 0 ? rawSpec.tickSize : this.options.pointSize;
      const digits =
        rawSpec.digits !== undefined && rawSpec.digits >= 0
          ? rawSpec.digits
          : deriveDigitsFromPoint(pointSize, 2);

      this.symbolSpec = {
        symbol: this.activeSymbol,
        contractSize:
          rawSpec.contractSize && rawSpec.contractSize > 0 ? rawSpec.contractSize : 100,
        digits,
        pointSize,
        minVolume: rawSpec.minVolume && rawSpec.minVolume > 0 ? rawSpec.minVolume : 0.01,
        maxVolume: rawSpec.maxVolume && rawSpec.maxVolume > 0 ? rawSpec.maxVolume : 50,
        volumeStep: rawSpec.volumeStep && rawSpec.volumeStep > 0 ? rawSpec.volumeStep : 0.01,
      };
      logger.info('Spesifikasi kontrak broker dimuat', this.symbolSpec);
    } catch (error) {
      logger.warn('Gagal membaca symbol specification, memakai default XAU/USD', {
        symbol: this.activeSymbol,
        error: (error as Error).message,
      });
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
    }

    // Cache initial account metadata
    try {
      const info = await rpc.getAccountInformation();
      this.cachedAccountInfo = {
        balance: info.balance,
        equity: info.equity,
        currency: info.currency || 'USD',
        leverage: info.leverage,
        server: info.server,
        broker: info.broker,
        accountType: mapBrokerAccountType(info.type),
        login: info.login,
        investorMode: info.investorMode,
        isReadOnly: true,
        updatedAtMs: Date.now(),
      };
    } catch (error) {
      logger.warn('Gagal membaca metadata awal akun MetaApi', {
        error: (error as Error).message,
      });
    }

    this.account = account;
    this.connection = rpc;
    this.connected = true;
    logger.info(
      `MetaApi Read-Only terhubung ke akun ${this.options.accountId} (${this.activeSymbol})`
    );
  }

  private createClient(): MetaApiClientLike {
    if (this.options.clientFactory) {
      return this.options.clientFactory(this.options.token);
    }
    const MetaApiCtor = (MetaApi as unknown as { default?: typeof MetaApi }).default ?? MetaApi;
    return new MetaApiCtor(this.options.token) as unknown as MetaApiClientLike;
  }

  public async disconnect(): Promise<void> {
    this.shuttingDown = true;
    this.pendingReconnectAbort?.();
    if (this.connection) {
      await this.connection.close();
    }
    this.connection = null;
    this.account = null;
    this.connected = false;
    logger.info('MetaApi connection ditutup');
  }

  public isHealthy(): boolean {
    return this.connected && this.connection !== null && this.account !== null;
  }

  private async triggerReconnect(): Promise<void> {
    if (this.reconnectingPromise) {
      return this.reconnectingPromise;
    }
    this.connected = false;
    this.reconnectingPromise = this.establishConnectionWithBackoff().finally(() => {
      this.reconnectingPromise = null;
    });
    return this.reconnectingPromise;
  }

  private async withAutoReconnect<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      logger.warn('MetaApi RPC error, mencoba auto-reconnect...', {
        error: (error as Error).message,
      });
      await this.triggerReconnect();
      return operation();
    }
  }

  public async getTick(): Promise<MarketTick> {
    return this.withAutoReconnect(async () => {
      if (!this.connection) {
        throw new Error('MetaApi belum terhubung');
      }

      const price = await this.connection.getSymbolPrice(this.activeSymbol, true);
      const pointSize = this.symbolSpec.pointSize || this.options.pointSize;
      const spreadPoints = calculateSpreadPoints(price.bid, price.ask, pointSize);
      const serverTimeMs = price.time ? new Date(price.time).getTime() : Date.now();
      const timestampMs = Date.now();

      let dailyOpen: number | undefined;
      let dailyChangePercent: number | undefined;
      const tradingDayKey = getServerTradingDayKey(timestampMs);
      if (
        this.cachedDailyOpen &&
        this.cachedDailyOpen.dayKey === tradingDayKey &&
        timestampMs < this.cachedDailyOpen.expiresAtMs
      ) {
        dailyOpen = this.cachedDailyOpen.value;
      } else {
        try {
          const h1 = await this.getCandles('H1', 28);
          const todayBars = h1
            .filter((c) => getServerTradingDayKey(c.timeMs) === tradingDayKey)
            .sort((a, b) => a.timeMs - b.timeMs);
          if (todayBars.length > 0) {
            dailyOpen = todayBars[0].open;
          } else {
            const d1 = await this.getCandles('D1', 2);
            const todayD1 = d1.find((c) => getServerTradingDayKey(c.timeMs) === tradingDayKey);
            if (todayD1) {
              dailyOpen = todayD1.open;
            }
          }
          if (dailyOpen !== undefined) {
            this.cachedDailyOpen = {
              dayKey: tradingDayKey,
              value: dailyOpen,
              expiresAtMs: timestampMs + 15 * 60 * 1000,
            };
          }
        } catch {
          // Optional daily open enrichment
        }
      }
      if (dailyOpen !== undefined && dailyOpen > 0) {
        dailyChangePercent = roundPrice(((price.bid - dailyOpen) / dailyOpen) * 100, 2);
      }

      return {
        symbol: this.activeSymbol,
        bid: roundPrice(price.bid, this.symbolSpec.digits),
        ask: roundPrice(price.ask, this.symbolSpec.digits),
        spreadPoints,
        timestampMs,
        serverTimeMs,
        dailyOpen,
        dailyChangePercent,
      };
    });
  }

  public async getCandles(timeframe: Timeframe, count: number): Promise<Candle[]> {
    return this.getCandlesForSymbol(this.activeSymbol, timeframe, count);
  }

  public async getExternalCandles(
    symbol: string,
    timeframe: Timeframe,
    count: number
  ): Promise<Candle[]> {
    return this.getCandlesForSymbol(symbol, timeframe, count);
  }

  private async getCandlesForSymbol(
    symbol: string,
    timeframe: Timeframe,
    count: number
  ): Promise<Candle[]> {
    return this.withAutoReconnect(async () => {
      if (!this.account) {
        throw new Error('MetaApi belum terhubung');
      }

      const tfStr = METAAPI_TIMEFRAME_MAP[timeframe];
      const startTime = new Date(Date.now() - TIMEFRAME_MS[timeframe] * (count + 10));
      const records = await this.account.getHistoricalCandles(
        symbol,
        tfStr,
        startTime,
        count
      );

      return records
        .map((r) => ({
          timeMs: new Date(r.time).getTime(),
          open: r.open,
          high: r.high,
          low: r.low,
          close: r.close,
          volume: r.tickVolume ?? r.volume ?? 0,
        }))
        .sort((a, b) => a.timeMs - b.timeMs)
        .slice(-count);
    });
  }

  public async getAccountInfo(): Promise<AccountSnapshot> {
    if (!this.connection) {
      return (
        this.cachedAccountInfo ?? {
          balance: this.options.defaultEquityUsd,
          equity: this.options.defaultEquityUsd,
          currency: 'USD',
          isReadOnly: true,
          updatedAtMs: Date.now(),
        }
      );
    }

    return this.withAutoReconnect(async () => {
      if (!this.connection) {
        throw new Error('MetaApi belum terhubung');
      }
      const info = await this.connection.getAccountInformation();
      const snapshot: AccountSnapshot = {
        balance: info.balance,
        equity: info.equity,
        currency: info.currency || 'USD',
        leverage: info.leverage,
        server: info.server,
        broker: info.broker,
        accountType: mapBrokerAccountType(info.type),
        login: info.login,
        investorMode: info.investorMode,
        isReadOnly: true,
        updatedAtMs: Date.now(),
      };
      this.cachedAccountInfo = snapshot;
      return snapshot;
    });
  }
}
