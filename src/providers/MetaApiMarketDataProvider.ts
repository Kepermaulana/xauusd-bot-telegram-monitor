import MetaApi from 'metaapi.cloud-sdk/node';
import {
  AccountSnapshot,
  BrokerAccountType,
  Candle,
  IMarketDataProvider,
  MarketTick,
  ProviderResourceUsage,
  SymbolSpecification,
  TIMEFRAME_MS,
  Timeframe,
  calculateSpreadPoints,
  getClosedCandlesForTimeframe,
  roundPrice,
} from './IMarketDataProvider.js';
import { isGoldMarketClosedWib } from './feedHealthMonitor.js';
import {
  MetaApiRateLimitExceededError,
  MetaApiResourceLimiter,
  isMetaApiRateLimitError,
} from './metaApiResourceLimiter.js';
import {
  createDefaultXauSpecification,
  deriveDigitsFromPoint,
  resolveGoldSymbol,
} from './symbolResolver.js';
import { getServerTradingDayKey } from '../indicators/vwapCalculator.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { WIB_TIMEZONE } from '../utils/time.js';

const logger = createLogger('MetaApiProvider');

const METAAPI_TIMEFRAME_MAP: Record<Timeframe, string> = {
  M1: '1m',
  M5: '5m',
  M15: '15m',
  H1: '1h',
  H4: '4h',
  D1: '1d',
};

const MAX_METAAPI_CANDLES_PER_REQUEST = 1000;
const BAR_SETTLE_BUFFER_MS = 2000;

export interface MetaApiCandleRecord {
  symbol?: string;
  timeframe?: string;
  time: Date | string;
  open: number;
  high: number;
  low: number;
  close: number;
  tickVolume?: number;
  volume?: number;
}

export interface MetaApiSymbolSpecRecord {
  symbol?: string;
  tickSize?: number;
  digits?: number;
  contractSize?: number;
  minVolume?: number;
  maxVolume?: number;
  volumeStep?: number;
}

export interface MetaApiPriceRecord {
  symbol?: string;
  bid: number;
  ask: number;
  time?: Date | string;
}

export interface MetaApiAccountInfoRecord {
  balance: number;
  equity: number;
  currency: string;
  leverage?: number;
  server?: string;
  broker?: string;
  type?: string;
  login?: number;
  investorMode?: boolean;
}

export interface MetaApiRpcConnection {
  connect(): Promise<void>;
  waitSynchronized(timeoutInSeconds?: number): Promise<void>;
  close(): Promise<void>;
  getSymbols(): Promise<string[]>;
  getSymbolSpecification(symbol: string): Promise<MetaApiSymbolSpecRecord>;
  getSymbolPrice(symbol: string, keepSubscription?: boolean): Promise<MetaApiPriceRecord>;
  getAccountInformation(): Promise<MetaApiAccountInfoRecord>;
}

export interface MetaApiSynchronizationListener {
  onSymbolPriceUpdated?(instanceIndex: string, price: MetaApiPriceRecord): Promise<void> | void;
  onSymbolPricesUpdated?(
    instanceIndex: string,
    prices: MetaApiPriceRecord[],
    equity?: number
  ): Promise<void> | void;
  onAccountInformationUpdated?(
    instanceIndex: string,
    accountInformation: MetaApiAccountInfoRecord
  ): Promise<void> | void;
  onCandlesUpdated?(
    instanceIndex: string,
    candles: MetaApiCandleRecord[]
  ): Promise<void> | void;
  onDisconnected?(instanceIndex: string): Promise<void> | void;
  onBrokerConnectionStatusChanged?(
    instanceIndex: string,
    connected: boolean
  ): Promise<void> | void;
}

export interface MetaApiTerminalState {
  connected?: boolean;
  connectedToBroker?: boolean;
  specifications?: MetaApiSymbolSpecRecord[];
  specification?(symbol: string): MetaApiSymbolSpecRecord | undefined;
  price?(symbol: string): MetaApiPriceRecord | undefined;
  accountInformation?: MetaApiAccountInfoRecord;
}

export interface MetaApiStreamingConnection {
  connect(): Promise<void>;
  close(): Promise<void>;
  waitSynchronized(opts?: { timeoutInSeconds?: number; applicationPattern?: string }): Promise<void>;
  subscribeToMarketData(
    symbol: string,
    subscriptions: Array<{ type: string; timeframe?: string; intervalInMilliseconds?: number }>,
    timeoutInSeconds?: number
  ): Promise<unknown>;
  addSynchronizationListener?(listener: MetaApiSynchronizationListener): void;
  removeSynchronizationListener?(listener: MetaApiSynchronizationListener): void;
  terminalState: MetaApiTerminalState;
}

export interface MetaApiAccountHandle {
  state: string;
  connectionStatus?: string;
  deploy(): Promise<void>;
  undeploy?(): Promise<void>;
  reload?(): Promise<void>;
  waitConnected(timeoutInSeconds?: number): Promise<void>;
  getRPCConnection(): MetaApiRpcConnection;
  getStreamingConnection?(
    historyStorage?: unknown,
    historyStartTime?: Date
  ): MetaApiStreamingConnection;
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
  close?: () => void;
}

export interface MetaApiProviderOptions {
  token: string;
  accountId: string;
  symbol: string;
  pointSize: number;
  defaultEquityUsd: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxAttempts?: number;
  preferStreaming?: boolean;
  quoteIntervalMs?: number;
  maxRestCallsPerMinute?: number;
  maxRestCallsPerHour?: number;
  maxRestCallsPerDay?: number;
  minRequestGapMs?: number;
  accountInfoCacheTtlMs?: number;
  rpcTickMinIntervalMs?: number;
  autoDeploy?: boolean;
  undeployOnWeekend?: boolean;
  clientFactory?: (token: string) => MetaApiClientLike;
  sleepFn?: (ms: number) => Promise<void>;
  limiterSleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

interface CandleCacheEntry {
  candles: Candle[];
  maxCountLoaded: number;
  lastFetchedAtMs: number;
  lastClosedBarTimeMs: number | null;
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

const WEEKEND_UNDEPLOY_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: WIB_TIMEZONE,
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Weekend undeploy window: Saturday 05:15 WIB -> Monday 04:45 WIB (~47.5 hours).
 * Covers both winter/summer NY closes and avoids MetaApi's 6-hour minimum deploy billing penalty.
 */
export function isWithinWeekendUndeployWindowWib(nowMs: number = Date.now()): boolean {
  const parts = WEEKEND_UNDEPLOY_FORMATTER.formatToParts(new Date(nowMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const weekday = map.get('weekday') ?? '';
  const rawHour = Number(map.get('hour') ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get('minute') ?? '0');
  const minutesOfDay = hour * 60 + minute;

  if (weekday === 'Sat' && minutesOfDay >= 5 * 60 + 15) {
    return true;
  }
  if (weekday === 'Sun') {
    return true;
  }
  if (weekday === 'Mon' && minutesOfDay < 4 * 60 + 45) {
    return true;
  }
  return false;
}

function mergeCandles(existing: Candle[], incoming: Candle[], maxRetained = 2000): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const c of existing) {
    if (Number.isFinite(c.timeMs) && c.timeMs > 0) {
      byTime.set(c.timeMs, c);
    }
  }
  for (const c of incoming) {
    if (Number.isFinite(c.timeMs) && c.timeMs > 0) {
      byTime.set(c.timeMs, c);
    }
  }
  const sorted = Array.from(byTime.values()).sort((a, b) => a.timeMs - b.timeMs);
  return sorted.length > maxRetained ? sorted.slice(sorted.length - maxRetained) : sorted;
}

function convertCandleRecords(records: MetaApiCandleRecord[]): Candle[] {
  return records
    .map((r) => ({
      timeMs: new Date(r.time).getTime(),
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.tickVolume ?? r.volume ?? 0,
    }))
    .filter((c) => Number.isFinite(c.timeMs) && c.timeMs > 0)
    .sort((a, b) => a.timeMs - b.timeMs);
}

/**
 * Strictly read-only MetaApi Cloud adapter (macOS/Linux-friendly headless MT5 access).
 * Optimized for MetaApi Free Tier / Trial limits:
 * - Streaming-first quotes & account state (zero per-poll RPC calls)
 * - Smart bar-close incremental candle caching + serialized historical queue (concurrency = 1)
 * - Rolling per-minute/per-hour/daily resource limiter + HTTP 429 cooldown guard
 * - Optional weekend undeploy to stretch trial hosting hours
 */
export class MetaApiMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'metaapi';
  private readonly options: MetaApiProviderOptions;
  private readonly nowFn: () => number;
  private readonly resourceLimiter: MetaApiResourceLimiter;
  private readonly preferStreaming: boolean;
  private readonly quoteIntervalMs: number;
  private readonly accountInfoCacheTtlMs: number;
  private readonly rpcTickMinIntervalMs: number;
  private readonly autoDeploy: boolean;
  private readonly undeployOnWeekend: boolean;

  private clientInstance: MetaApiClientLike | null = null;
  private account: MetaApiAccountHandle | null = null;
  private rpcConnection: MetaApiRpcConnection | null = null;
  private streamingConnection: MetaApiStreamingConnection | null = null;
  private streamingListener: MetaApiSynchronizationListener | null = null;
  private connectionMode: 'STREAMING' | 'RPC' | 'DISCONNECTED' = 'DISCONNECTED';

  private connected = false;
  private brokerConnected = true;
  private weekendStandby = false;
  private lastScheduleCheckMs = 0;
  private activeSymbol: string;
  private availableSymbolsLower = new Set<string>();
  private symbolSpec: SymbolSpecification;
  private cachedAccountInfo: AccountSnapshot | null = null;
  private lastAccountFetchAtMs = 0;
  private latestQuote: { bid: number; ask: number; timeMs: number; receivedAtMs: number } | null = null;
  private latestRpcTick: MarketTick | null = null;
  private lastRateLimitWarnAtMs = 0;
  private lastAutoReconnectAtMs = 0;

  private reconnectingPromise: Promise<void> | null = null;
  private shuttingDown = false;
  private pendingReconnectAbort: (() => void) | null = null;
  private cachedDailyOpen: { dayKey: string; value: number; expiresAtMs: number } | null = null;
  private candleCache = new Map<string, CandleCacheEntry>();

  constructor(options: MetaApiProviderOptions) {
    this.options = options;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.preferStreaming = options.preferStreaming ?? true;
    this.quoteIntervalMs = Math.max(1000, options.quoteIntervalMs ?? 5000);
    this.accountInfoCacheTtlMs = Math.max(10_000, options.accountInfoCacheTtlMs ?? 300_000);
    this.rpcTickMinIntervalMs = Math.max(1000, options.rpcTickMinIntervalMs ?? 5000);
    this.autoDeploy = options.autoDeploy ?? true;
    this.undeployOnWeekend = options.undeployOnWeekend ?? false;

    this.resourceLimiter = new MetaApiResourceLimiter({
      maxRestCallsPerMinute: options.maxRestCallsPerMinute ?? 15,
      maxRestCallsPerHour: options.maxRestCallsPerHour ?? 180,
      maxRestCallsPerDay: options.maxRestCallsPerDay ?? 1500,
      minRequestGapMs: options.minRequestGapMs ?? 350,
      nowFn: this.nowFn,
      sleepFn: options.limiterSleepFn,
    });

    this.activeSymbol = options.symbol;
    this.symbolSpec = createDefaultXauSpecification(options.symbol, options.pointSize);
  }

  public getActiveSymbol(): string {
    return this.activeSymbol;
  }

  public getSymbolSpecification(): SymbolSpecification {
    return { ...this.symbolSpec };
  }

  public getResourceUsage(): ProviderResourceUsage {
    const mode =
      this.connectionMode === 'STREAMING'
        ? 'STREAMING + CACHE'
        : this.connectionMode === 'RPC'
          ? 'RPC + CACHE'
          : 'STANDBY';
    return this.resourceLimiter.getSnapshot({
      mode,
      weekendUndeployed: this.weekendStandby,
    });
  }

  public async connect(): Promise<void> {
    this.shuttingDown = false;
    this.lastAutoReconnectAtMs = 0;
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
        this.connectionMode = 'DISCONNECTED';

        if (isMetaApiRateLimitError(error)) {
          const retryMs = this.resourceLimiter.recordRateLimitError(error);
          logger.warn(
            `MetaApi rate limit saat connect, menunggu cooldown ${Math.ceil(retryMs / 1000)} detik`,
            { error: lastError.message }
          );
          if (attempt < maxAttempts && !this.shuttingDown) {
            await this.abortableSleep(retryMs);
          }
          continue;
        }

        if (error instanceof MetaApiRateLimitExceededError) {
          logger.warn(`Batas kuota MetaApi tercapai saat connect: ${error.message}`);
          if (attempt < maxAttempts && !this.shuttingDown) {
            await this.abortableSleep(Math.min(60_000, error.retryAfterMs));
          }
          continue;
        }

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

  private async closeActiveConnections(): Promise<void> {
    if (this.streamingConnection) {
      try {
        if (this.streamingListener && this.streamingConnection.removeSynchronizationListener) {
          this.streamingConnection.removeSynchronizationListener(this.streamingListener);
        }
        await this.streamingConnection.close();
      } catch {
        // Ignore stale streaming close errors
      }
      this.streamingConnection = null;
      this.streamingListener = null;
    }

    if (this.rpcConnection) {
      try {
        await this.rpcConnection.close();
      } catch {
        // Ignore stale RPC socket close errors
      }
      this.rpcConnection = null;
    }

    this.connectionMode = 'DISCONNECTED';
  }

  private applySymbolSpec(rawSpec?: MetaApiSymbolSpecRecord): void {
    if (!rawSpec) {
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
      return;
    }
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
  }

  private updateAccountSnapshot(info: MetaApiAccountInfoRecord): AccountSnapshot {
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
      updatedAtMs: this.nowFn(),
    };
    this.cachedAccountInfo = snapshot;
    this.lastAccountFetchAtMs = snapshot.updatedAtMs;
    return snapshot;
  }

  private ingestQuote(price: MetaApiPriceRecord): void {
    if (price.symbol && price.symbol !== this.activeSymbol) {
      return;
    }
    if (!Number.isFinite(price.bid) || !Number.isFinite(price.ask) || price.bid <= 0) {
      return;
    }
    const nowMs = this.nowFn();
    const serverTimeMs = price.time ? new Date(price.time).getTime() : nowMs;
    this.latestQuote = {
      bid: price.bid,
      ask: price.ask,
      timeMs: Number.isFinite(serverTimeMs) ? serverTimeMs : nowMs,
      receivedAtMs: nowMs,
    };
  }

  private ingestStreamCandles(records: MetaApiCandleRecord[]): void {
    const reverseTfMap: Record<string, Timeframe> = {
      '1m': 'M1',
      '5m': 'M5',
      '15m': 'M15',
      '1h': 'H1',
      '4h': 'H4',
      '1d': 'D1',
    };
    const grouped = new Map<string, Candle[]>();
    for (const r of records) {
      if (r.symbol && r.symbol !== this.activeSymbol) {
        continue;
      }
      const tf = r.timeframe ? reverseTfMap[r.timeframe] : undefined;
      if (!tf) {
        continue;
      }
      const key = `${r.symbol ?? this.activeSymbol}:${tf}`;
      const list = grouped.get(key) ?? [];
      const timeMs = new Date(r.time).getTime();
      if (Number.isFinite(timeMs) && timeMs > 0) {
        list.push({
          timeMs,
          open: r.open,
          high: r.high,
          low: r.low,
          close: r.close,
          volume: r.tickVolume ?? r.volume ?? 0,
        });
        grouped.set(key, list);
      }
    }

    const nowMs = this.nowFn();
    for (const [key, incoming] of grouped.entries()) {
      const existing = this.candleCache.get(key);
      if (!existing) {
        continue;
      }
      const tf = key.split(':')[1] as Timeframe;
      const merged = mergeCandles(existing.candles, incoming);
      const closed = getClosedCandlesForTimeframe(merged, TIMEFRAME_MS[tf], nowMs);
      this.candleCache.set(key, {
        candles: merged,
        maxCountLoaded: Math.max(existing.maxCountLoaded, merged.length),
        lastFetchedAtMs: nowMs,
        lastClosedBarTimeMs:
          closed.length > 0 ? closed[closed.length - 1].timeMs : existing.lastClosedBarTimeMs,
      });
    }
  }

  private async connectOnce(): Promise<void> {
    await this.closeActiveConnections();

    const client = this.getOrCreateClient();
    const account = await this.resourceLimiter.runRpc(() =>
      client.metatraderAccountApi.getAccount(this.options.accountId)
    );
    this.account = account;

    const nowMs = this.nowFn();
    if (this.undeployOnWeekend && isWithinWeekendUndeployWindowWib(nowMs)) {
      if (account.state === 'DEPLOYED' && typeof account.undeploy === 'function') {
        logger.info('Pasar akhir pekan tutup & METAAPI_UNDEPLOY_ON_WEEKEND=true — undeploy akun untuk menghemat kuota trial.');
        await this.resourceLimiter.runRpc(() => account.undeploy!());
      }
      this.weekendStandby = true;
      this.connected = false;
      this.connectionMode = 'DISCONNECTED';
      return;
    }

    this.weekendStandby = false;

    if (account.state !== 'DEPLOYED') {
      if (!this.autoDeploy) {
        throw new Error(
          `Akun MetaApi berada dalam status "${account.state}" dan METAAPI_AUTO_DEPLOY=false. Silakan deploy manual dari dashboard MetaApi.`
        );
      }
      logger.info('Deploying MetaApi account connection...');
      await this.resourceLimiter.runRpc(() => account.deploy());
    }

    await account.waitConnected();

    // Prefer Streaming WebSocket connection when supported (saves ~95% RPC CPU credits)
    if (this.preferStreaming && typeof account.getStreamingConnection === 'function') {
      await this.connectViaStreaming(account);
      return;
    }

    await this.connectViaRpc(account);
  }

  private async connectViaStreaming(account: MetaApiAccountHandle): Promise<void> {
    const streaming = account.getStreamingConnection!(undefined, new Date(this.nowFn()));
    const listener: MetaApiSynchronizationListener = {
      onSymbolPriceUpdated: (_idx, price) => {
        this.ingestQuote(price);
      },
      onSymbolPricesUpdated: (_idx, prices) => {
        for (const p of prices) {
          this.ingestQuote(p);
        }
      },
      onAccountInformationUpdated: (_idx, info) => {
        this.updateAccountSnapshot(info);
      },
      onCandlesUpdated: (_idx, candles) => {
        this.ingestStreamCandles(candles);
      },
      onDisconnected: () => {
        this.brokerConnected = false;
      },
      onBrokerConnectionStatusChanged: (_idx, isBrokerConnected) => {
        this.brokerConnected = isBrokerConnected;
      },
    };

    if (streaming.addSynchronizationListener) {
      streaming.addSynchronizationListener(listener);
    }

    await streaming.connect();
    await streaming.waitSynchronized({ timeoutInSeconds: 60 });

    const syncedSpecs = streaming.terminalState.specifications ?? [];
    let availableSymbols = syncedSpecs
      .map((s) => s.symbol)
      .filter((s): s is string => typeof s === 'string' && s.length > 0);

    if (availableSymbols.length === 0) {
      const rpcFallback = account.getRPCConnection();
      await rpcFallback.connect();
      await rpcFallback.waitSynchronized(30);
      availableSymbols = await this.resourceLimiter.runRpc(() => rpcFallback.getSymbols());
      const resolved = resolveGoldSymbol(this.options.symbol, availableSymbols);
      this.activeSymbol = resolved.symbol;
      const spec = await this.resourceLimiter.runRpc(() =>
        rpcFallback.getSymbolSpecification(this.activeSymbol)
      );
      this.applySymbolSpec(spec);
      const info = await this.resourceLimiter.runRpc(() => rpcFallback.getAccountInformation());
      this.updateAccountSnapshot(info);
      await rpcFallback.close().catch(() => undefined);
    } else {
      const resolved = resolveGoldSymbol(this.options.symbol, availableSymbols);
      this.activeSymbol = resolved.symbol;
      if (resolved.autoDiscovered) {
        logger.info(
          `Auto-discovery simbol emas FBS: "${this.options.symbol}" -> simbol aktif "${this.activeSymbol}"`
        );
      } else {
        logger.info(`Simbol aktif terverifikasi di broker: "${this.activeSymbol}"`);
      }
      const spec = streaming.terminalState.specification?.(this.activeSymbol);
      this.applySymbolSpec(spec);
      if (streaming.terminalState.accountInformation) {
        this.updateAccountSnapshot(streaming.terminalState.accountInformation);
      }
    }

    this.availableSymbolsLower = new Set(availableSymbols.map((s) => s.toLowerCase()));

    await streaming.subscribeToMarketData(this.activeSymbol, [
      { type: 'quotes', intervalInMilliseconds: this.quoteIntervalMs },
    ]);

    const initialPrice = streaming.terminalState.price?.(this.activeSymbol);
    if (initialPrice) {
      this.ingestQuote(initialPrice);
    }

    this.streamingConnection = streaming;
    this.streamingListener = listener;
    this.connectionMode = 'STREAMING';
    this.brokerConnected = streaming.terminalState.connectedToBroker ?? true;
    this.connected = true;

    logger.info(
      `MetaApi Streaming Read-Only aktif untuk akun ${this.options.accountId} (${this.activeSymbol}, interval quote ${this.quoteIntervalMs} ms)`,
      this.symbolSpec
    );
  }

  private async connectViaRpc(account: MetaApiAccountHandle): Promise<void> {
    const rpc = account.getRPCConnection();
    await rpc.connect();
    await rpc.waitSynchronized(30);

    const availableSymbols = await this.resourceLimiter.runRpc(() => rpc.getSymbols());
    this.availableSymbolsLower = new Set(availableSymbols.map((s) => s.toLowerCase()));
    const resolved = resolveGoldSymbol(this.options.symbol, availableSymbols);
    this.activeSymbol = resolved.symbol;

    if (resolved.autoDiscovered) {
      logger.info(
        `Auto-discovery simbol emas FBS: "${this.options.symbol}" -> simbol aktif "${this.activeSymbol}"`
      );
    } else {
      logger.info(`Simbol aktif terverifikasi di broker: "${this.activeSymbol}"`);
    }

    try {
      const rawSpec = await this.resourceLimiter.runRpc(() =>
        rpc.getSymbolSpecification(this.activeSymbol)
      );
      this.applySymbolSpec(rawSpec);
      logger.info('Spesifikasi kontrak broker dimuat', this.symbolSpec);
    } catch (error) {
      logger.warn('Gagal membaca symbol specification, memakai default XAU/USD', {
        symbol: this.activeSymbol,
        error: (error as Error).message,
      });
      this.applySymbolSpec(undefined);
    }

    try {
      const info = await this.resourceLimiter.runRpc(() => rpc.getAccountInformation());
      this.updateAccountSnapshot(info);
    } catch (error) {
      logger.warn('Gagal membaca metadata awal akun MetaApi', {
        error: (error as Error).message,
      });
    }

    this.rpcConnection = rpc;
    this.connectionMode = 'RPC';
    this.brokerConnected = true;
    this.connected = true;
    logger.info(
      `MetaApi Read-Only terhubung ke akun ${this.options.accountId} (${this.activeSymbol})`
    );
  }

  private getOrCreateClient(): MetaApiClientLike {
    if (this.clientInstance) {
      return this.clientInstance;
    }
    if (this.options.clientFactory) {
      this.clientInstance = this.options.clientFactory(this.options.token);
      return this.clientInstance;
    }
    const MetaApiCtor = (MetaApi as unknown as { default?: typeof MetaApi }).default ?? MetaApi;
    this.clientInstance = new MetaApiCtor(this.options.token, {
      application: 'xauusd_telegram_monitor',
      retryOpts: {
        retries: 2,
        minDelayInSeconds: 2,
        maxDelayInSeconds: 30,
      },
      synchronizationThrottler: {
        maxConcurrentSynchronizations: 1,
      },
    }) as unknown as MetaApiClientLike;
    return this.clientInstance;
  }

  public async disconnect(): Promise<void> {
    this.shuttingDown = true;
    this.pendingReconnectAbort?.();
    await this.closeActiveConnections();
    if (this.clientInstance?.close) {
      try {
        this.clientInstance.close();
      } catch {
        // Ignore client close errors during shutdown
      }
    }
    this.clientInstance = null;
    this.account = null;
    this.connected = false;
    logger.info('MetaApi connection ditutup');
  }

  public isHealthy(): boolean {
    if (this.weekendStandby) {
      return false;
    }
    if (!this.connected || !this.account) {
      return false;
    }
    if (this.streamingConnection) {
      const termConnected = this.streamingConnection.terminalState.connected;
      return termConnected !== false && this.brokerConnected;
    }
    return this.rpcConnection !== null;
  }

  /**
   * Handles optional weekend undeploy/deploy transitions (checked at most once per 60s)
   * to preserve MetaApi trial hosting hours while honoring the 6-hour minimum billing rule.
   */
  public async onMarketScheduleCheck(nowMs: number = this.nowFn()): Promise<void> {
    if (!this.undeployOnWeekend || this.shuttingDown || !this.account) {
      return;
    }
    if (nowMs - this.lastScheduleCheckMs < 60_000) {
      return;
    }
    this.lastScheduleCheckMs = nowMs;

    const inUndeployWindow = isWithinWeekendUndeployWindowWib(nowMs);
    if (inUndeployWindow && !this.weekendStandby) {
      if (typeof this.account.undeploy === 'function') {
        logger.info('Memasuki window libur akhir pekan — menutup stream & undeploy akun MetaApi untuk hemat kuota.');
        await this.closeActiveConnections();
        this.connected = false;
        this.weekendStandby = true;
        try {
          await this.resourceLimiter.runRpc(() => this.account!.undeploy!());
        } catch (error) {
          logger.warn('Gagal undeploy akun MetaApi pada akhir pekan', {
            error: (error as Error).message,
          });
        }
      }
      return;
    }

    if (!inUndeployWindow && this.weekendStandby) {
      logger.info('Pasar Senin segera dibuka — melakukan redeploy & reconnect akun MetaApi...');
      this.weekendStandby = false;
      this.lastAutoReconnectAtMs = 0;
      await this.triggerReconnect();
    }
  }

  private async triggerReconnect(): Promise<void> {
    if (this.reconnectingPromise) {
      return this.reconnectingPromise;
    }
    const nowMs = this.nowFn();
    if (this.lastAutoReconnectAtMs > 0 && nowMs - this.lastAutoReconnectAtMs < 10_000) {
      throw new MetaApiRateLimitExceededError(
        'COOLDOWN_429',
        10_000 - (nowMs - this.lastAutoReconnectAtMs),
        'Menunggu cooldown sebelum reconnect MetaApi.'
      );
    }
    this.lastAutoReconnectAtMs = nowMs;
    this.connected = false;
    this.connectionMode = 'DISCONNECTED';
    this.reconnectingPromise = this.establishConnectionWithBackoff().finally(() => {
      this.reconnectingPromise = null;
    });
    return this.reconnectingPromise;
  }

  private async withAutoReconnect<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (
        error instanceof MetaApiRateLimitExceededError ||
        isMetaApiRateLimitError(error) ||
        (error instanceof Error && /tidak tersedia di broker/i.test(error.message))
      ) {
        throw error;
      }
      logger.warn('MetaApi connection error, mencoba auto-reconnect...', {
        error: (error as Error).message,
      });
      await this.triggerReconnect();
      return operation();
    }
  }

  private async enrichDailyOpen(bidPrice: number, timestampMs: number): Promise<{
    dailyOpen?: number;
    dailyChangePercent?: number;
  }> {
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
        // Warm full H1 (240) cache in 1 call so fetchFullAnalysisSnapshot gets an immediate cache hit
        const h1 = await this.getCandles('H1', 240);
        const todayBars = h1
          .filter((c) => getServerTradingDayKey(c.timeMs) === tradingDayKey)
          .sort((a, b) => a.timeMs - b.timeMs);
        if (todayBars.length > 0) {
          dailyOpen = todayBars[0].open;
        } else {
          const d1 = await this.getCandles('D1', 120);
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
      dailyChangePercent = roundPrice(((bidPrice - dailyOpen) / dailyOpen) * 100, 2);
    }

    return { dailyOpen, dailyChangePercent };
  }

  public async getTick(): Promise<MarketTick> {
    if (this.weekendStandby) {
      throw new Error('Akun MetaApi sedang dalam mode hemat akhir pekan (UNDEPLOYED).');
    }

    return this.withAutoReconnect(async () => {
      const timestampMs = this.nowFn();
      const pointSize = this.symbolSpec.pointSize || this.options.pointSize;

      if (this.streamingConnection) {
        const termPrice = this.streamingConnection.terminalState.price?.(this.activeSymbol);
        const termTimeMs = termPrice?.time ? new Date(termPrice.time).getTime() : 0;
        if (
          termPrice &&
          Number.isFinite(termPrice.bid) &&
          termPrice.bid > 0 &&
          (!this.latestQuote ||
            (Number.isFinite(termTimeMs) && termTimeMs > this.latestQuote.timeMs))
        ) {
          this.ingestQuote(termPrice);
        }
        const quote = this.latestQuote;
        if (!quote) {
          throw new Error(
            `Quote streaming MetaApi untuk ${this.activeSymbol} belum tersedia.`
          );
        }

        const spreadPoints = calculateSpreadPoints(quote.bid, quote.ask, pointSize);
        const { dailyOpen, dailyChangePercent } = await this.enrichDailyOpen(
          quote.bid,
          timestampMs
        );
        return {
          symbol: this.activeSymbol,
          bid: roundPrice(quote.bid, this.symbolSpec.digits),
          ask: roundPrice(quote.ask, this.symbolSpec.digits),
          spreadPoints,
          timestampMs,
          serverTimeMs: quote.timeMs,
          dailyOpen,
          dailyChangePercent,
        };
      }

      if (!this.rpcConnection) {
        throw new Error('MetaApi belum terhubung');
      }

      if (
        this.latestRpcTick &&
        timestampMs - this.latestRpcTick.timestampMs < this.rpcTickMinIntervalMs
      ) {
        this.resourceLimiter.recordCacheHit();
        return { ...this.latestRpcTick };
      }

      try {
        const price = await this.resourceLimiter.runRpc(() =>
          this.rpcConnection!.getSymbolPrice(this.activeSymbol, true)
        );
        const spreadPoints = calculateSpreadPoints(price.bid, price.ask, pointSize);
        const serverTimeMs = price.time ? new Date(price.time).getTime() : timestampMs;
        const { dailyOpen, dailyChangePercent } = await this.enrichDailyOpen(
          price.bid,
          timestampMs
        );

        const tick: MarketTick = {
          symbol: this.activeSymbol,
          bid: roundPrice(price.bid, this.symbolSpec.digits),
          ask: roundPrice(price.ask, this.symbolSpec.digits),
          spreadPoints,
          timestampMs,
          serverTimeMs,
          dailyOpen,
          dailyChangePercent,
        };
        this.latestRpcTick = tick;
        this.latestQuote = {
          bid: price.bid,
          ask: price.ask,
          timeMs: serverTimeMs,
          receivedAtMs: timestampMs,
        };
        return tick;
      } catch (error) {
        if (
          (error instanceof MetaApiRateLimitExceededError || isMetaApiRateLimitError(error)) &&
          this.latestRpcTick &&
          timestampMs - this.latestRpcTick.timestampMs < 60_000
        ) {
          this.resourceLimiter.recordCacheHit();
          this.logRateLimitFallbackOnce(getErrorMessage(error));
          return { ...this.latestRpcTick };
        }
        throw error;
      }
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
    if (
      this.availableSymbolsLower.size > 0 &&
      !this.availableSymbolsLower.has(symbol.trim().toLowerCase())
    ) {
      throw new Error(`Simbol eksternal "${symbol}" tidak tersedia di broker MetaApi.`);
    }
    return this.getCandlesForSymbol(symbol, timeframe, count);
  }

  private logRateLimitFallbackOnce(reason: string): void {
    const nowMs = this.nowFn();
    if (nowMs - this.lastRateLimitWarnAtMs >= 30_000) {
      this.lastRateLimitWarnAtMs = nowMs;
      logger.warn('MetaApi rate/budget guard aktif — memakai data cache lokal sementara', {
        reason,
      });
    }
  }

  private applyLivePriceToFormingCandle(
    candles: Candle[],
    timeframe: Timeframe,
    nowMs: number
  ): Candle[] {
    const liveBid = this.latestQuote?.bid;
    if (!liveBid || candles.length === 0 || isGoldMarketClosedWib(nowMs)) {
      return candles.map((c) => ({ ...c }));
    }
    const tfMs = TIMEFRAME_MS[timeframe];
    const cloned = candles.map((c) => ({ ...c }));
    const last = cloned[cloned.length - 1];
    if (last.timeMs <= nowMs && last.timeMs + tfMs > nowMs) {
      last.close = roundPrice(liveBid, this.symbolSpec.digits);
      last.high = Math.max(last.high, last.close);
      last.low = Math.min(last.low, last.close);
    }
    return cloned;
  }

  private isCandleCacheFresh(
    cached: CandleCacheEntry,
    timeframe: Timeframe,
    requestedCount: number,
    nowMs: number
  ): boolean {
    if (cached.candles.length === 0 || cached.maxCountLoaded < requestedCount) {
      return false;
    }

    if (isGoldMarketClosedWib(nowMs)) {
      return true;
    }

    const tfMs = TIMEFRAME_MS[timeframe];
    const minRetryAfterCloseMs = timeframe === 'M1' ? 15_000 : 60_000;
    if (nowMs - cached.lastFetchedAtMs < minRetryAfterCloseMs) {
      return true;
    }

    if (cached.lastClosedBarTimeMs !== null) {
      const nextClosedBarAvailableAtMs =
        cached.lastClosedBarTimeMs + 2 * tfMs + BAR_SETTLE_BUFFER_MS;
      return nowMs < nextClosedBarAvailableAtMs;
    }

    return nowMs - cached.lastFetchedAtMs < Math.min(tfMs, 60_000);
  }

  private async fetchPaginatedHistoricalCandles(
    account: MetaApiAccountHandle,
    symbol: string,
    timeframe: Timeframe,
    count: number,
    nowMs: number
  ): Promise<Candle[]> {
    const tfStr = METAAPI_TIMEFRAME_MAP[timeframe];
    if (count <= MAX_METAAPI_CANDLES_PER_REQUEST) {
      const records = await this.resourceLimiter.runHistorical(() =>
        account.getHistoricalCandles(symbol, tfStr, new Date(nowMs), count)
      );
      return convertCandleRecords(records);
    }

    // Paginate backwards cleanly (capped at 2 requests max) for requests > 1000 (e.g. /forensic M1 1500)
    const firstRecords = await this.resourceLimiter.runHistorical(() =>
      account.getHistoricalCandles(symbol, tfStr, new Date(nowMs), MAX_METAAPI_CANDLES_PER_REQUEST)
    );
    let combined = convertCandleRecords(firstRecords);

    if (combined.length > 0 && combined.length < count) {
      const remaining = Math.min(MAX_METAAPI_CANDLES_PER_REQUEST, count - combined.length);
      const earliestMs = combined[0].timeMs;
      const secondRecords = await this.resourceLimiter.runHistorical(() =>
        account.getHistoricalCandles(
          symbol,
          tfStr,
          new Date(Math.max(0, earliestMs - 1000)),
          remaining
        )
      );
      combined = mergeCandles(combined, convertCandleRecords(secondRecords));
    }

    return combined;
  }

  private async getCandlesForSymbol(
    symbol: string,
    timeframe: Timeframe,
    count: number
  ): Promise<Candle[]> {
    const cacheKey = `${symbol}:${timeframe}`;
    const nowMs = this.nowFn();
    const cached = this.candleCache.get(cacheKey);

    if (cached && this.isCandleCacheFresh(cached, timeframe, count, nowMs)) {
      this.resourceLimiter.recordCacheHit();
      const sliced = cached.candles.slice(Math.max(0, cached.candles.length - count));
      return this.applyLivePriceToFormingCandle(sliced, timeframe, nowMs);
    }

    if (this.weekendStandby) {
      if (cached && cached.candles.length > 0) {
        this.resourceLimiter.recordCacheHit();
        const sliced = cached.candles.slice(Math.max(0, cached.candles.length - count));
        return this.applyLivePriceToFormingCandle(sliced, timeframe, nowMs);
      }
      throw new Error('Akun MetaApi sedang dalam mode hemat akhir pekan (UNDEPLOYED).');
    }

    return this.withAutoReconnect(async () => {
      if (!this.account) {
        throw new Error('MetaApi belum terhubung');
      }

      const fetchNowMs = this.nowFn();
      const canIncremental = Boolean(cached && cached.maxCountLoaded >= count && cached.candles.length > 0);
      const fetchCount = canIncremental ? Math.min(count, 6) : count;

      try {
        const fetched = await this.fetchPaginatedHistoricalCandles(
          this.account,
          symbol,
          timeframe,
          fetchCount,
          fetchNowMs
        );
        const merged = canIncremental && cached
          ? mergeCandles(cached.candles, fetched)
          : fetched;

        const closed = getClosedCandlesForTimeframe(merged, TIMEFRAME_MS[timeframe], fetchNowMs);
        const nextEntry: CandleCacheEntry = {
          candles: merged,
          maxCountLoaded: Math.max(cached?.maxCountLoaded ?? 0, count),
          lastFetchedAtMs: fetchNowMs,
          lastClosedBarTimeMs:
            closed.length > 0
              ? closed[closed.length - 1].timeMs
              : cached?.lastClosedBarTimeMs ?? null,
        };
        this.candleCache.set(cacheKey, nextEntry);

        const sliced = merged.slice(Math.max(0, merged.length - count));
        return this.applyLivePriceToFormingCandle(sliced, timeframe, fetchNowMs);
      } catch (error) {
        if (
          (error instanceof MetaApiRateLimitExceededError || isMetaApiRateLimitError(error)) &&
          cached &&
          cached.candles.length > 0
        ) {
          this.resourceLimiter.recordCacheHit();
          this.logRateLimitFallbackOnce(getErrorMessage(error));
          const sliced = cached.candles.slice(Math.max(0, cached.candles.length - count));
          return this.applyLivePriceToFormingCandle(sliced, timeframe, fetchNowMs);
        }
        throw error;
      }
    });
  }

  public async getAccountInfo(): Promise<AccountSnapshot> {
    if (this.streamingConnection) {
      const streamedInfo = this.streamingConnection.terminalState.accountInformation;
      if (streamedInfo) {
        return this.updateAccountSnapshot(streamedInfo);
      }
      if (this.cachedAccountInfo) {
        this.resourceLimiter.recordCacheHit();
        return { ...this.cachedAccountInfo };
      }
    }

    const nowMs = this.nowFn();
    if (
      this.cachedAccountInfo &&
      nowMs - this.lastAccountFetchAtMs < this.accountInfoCacheTtlMs
    ) {
      this.resourceLimiter.recordCacheHit();
      return { ...this.cachedAccountInfo };
    }

    if (!this.rpcConnection) {
      return (
        this.cachedAccountInfo ?? {
          balance: this.options.defaultEquityUsd,
          equity: this.options.defaultEquityUsd,
          currency: 'USD',
          isReadOnly: true,
          updatedAtMs: nowMs,
        }
      );
    }

    return this.withAutoReconnect(async () => {
      if (!this.rpcConnection) {
        throw new Error('MetaApi belum terhubung');
      }
      try {
        const info = await this.resourceLimiter.runRpc(() =>
          this.rpcConnection!.getAccountInformation()
        );
        return this.updateAccountSnapshot(info);
      } catch (error) {
        if (
          (error instanceof MetaApiRateLimitExceededError || isMetaApiRateLimitError(error)) &&
          this.cachedAccountInfo
        ) {
          this.resourceLimiter.recordCacheHit();
          this.logRateLimitFallbackOnce(getErrorMessage(error));
          return { ...this.cachedAccountInfo };
        }
        throw error;
      }
    });
  }
}
