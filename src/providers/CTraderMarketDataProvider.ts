import crypto from 'node:crypto';
import {
  AccountSnapshot,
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
} from './metaApiResourceLimiter.js';
import {
  createDefaultXauSpecification,
  deriveDigitsFromPoint,
  resolveGoldSymbol,
} from './symbolResolver.js';
import { getServerTradingDayKey } from '../indicators/vwapCalculator.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('CTraderProvider');

export type CTraderEnvironment = 'demo' | 'live';

const CTRADER_WS_URLS: Record<CTraderEnvironment, string> = {
  demo: 'wss://demo.ctraderapi.com:5036',
  live: 'wss://live.ctraderapi.com:5036',
};

const PAYLOAD_TYPE = {
  HEARTBEAT_EVENT: 51,
  APPLICATION_AUTH_REQ: 2100,
  APPLICATION_AUTH_RES: 2101,
  ACCOUNT_AUTH_REQ: 2102,
  ACCOUNT_AUTH_RES: 2103,
  ASSET_LIST_REQ: 2112,
  ASSET_LIST_RES: 2113,
  SYMBOLS_LIST_REQ: 2114,
  SYMBOLS_LIST_RES: 2115,
  SYMBOL_BY_ID_REQ: 2116,
  SYMBOL_BY_ID_RES: 2117,
  TRADER_REQ: 2121,
  TRADER_RES: 2122,
  TRADER_UPDATE_EVENT: 2123,
  SUBSCRIBE_SPOTS_REQ: 2127,
  SUBSCRIBE_SPOTS_RES: 2128,
  SPOT_EVENT: 2131,
  GET_TRENDBARS_REQ: 2137,
  GET_TRENDBARS_RES: 2138,
  ERROR_RES: 2142,
  ACCOUNTS_TOKEN_INVALIDATED_EVENT: 2147,
  GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ: 2149,
  GET_ACCOUNTS_BY_ACCESS_TOKEN_RES: 2150,
  REFRESH_TOKEN_REQ: 2173,
  REFRESH_TOKEN_RES: 2174,
} as const;

const CTRADER_TRENDBAR_PERIOD: Record<Timeframe, number> = {
  M1: 1,
  M5: 5,
  M15: 7,
  H1: 9,
  H4: 10,
  D1: 12,
};

const PRICE_SCALE = 100_000;
const BAR_SETTLE_BUFFER_MS = 2000;
const CTRADER_TOKEN_STATE_KEY = 'ctrader_tokens';

export interface CTraderWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface CTraderProviderOptions {
  clientId: string;
  clientSecret: string;
  accessToken: string;
  refreshToken?: string;
  accountId?: number;
  environment?: CTraderEnvironment;
  wsUrl?: string;
  symbol: string;
  pointSize: number;
  defaultEquityUsd: number;
  useDefaultEquity?: boolean;
  requestTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxAttempts?: number;
  accountCacheTtlMs?: number;
  minRequestGapMs?: number;
  stateStore?: SqliteStateStore;
  wsFactory?: (url: string) => CTraderWebSocketLike;
  sleepFn?: (ms: number) => Promise<void>;
  limiterSleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

interface CTraderEnvelope {
  clientMsgId?: string | null;
  payloadType: number;
  payload?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (msg: CTraderEnvelope) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CTraderAccountSummary {
  ctidTraderAccountId: number;
  isLive?: boolean;
  traderLogin?: number;
  brokerName?: string;
}

interface CTraderLightSymbol {
  symbolId: number;
  symbolName: string;
  enabled?: boolean;
}

interface CTraderFullSymbol {
  symbolId: number;
  digits?: number;
  pipPosition?: number;
  lotSize?: number;
  minVolume?: number;
  maxVolume?: number;
  stepVolume?: number;
}

interface CTraderTrendbarRaw {
  volume?: number;
  period?: number | string;
  low?: number;
  deltaOpen?: number;
  deltaClose?: number;
  deltaHigh?: number;
  utcTimestampInMinutes?: number;
}

interface CTraderTraderRaw {
  ctidTraderAccountId?: number;
  depositAssetId?: number;
  balance?: number;
  moneyDigits?: number;
  leverageInCents?: number;
  brokerName?: string;
  traderLogin?: number;
}

interface CandleCacheEntry {
  candles: Candle[];
  maxCountLoaded: number;
  lastFetchedAtMs: number;
  lastClosedBarTimeMs: number | null;
}

interface PersistedCTraderTokens {
  sourceAccessTokenHash: string;
  accessToken: string;
  refreshToken?: string;
}

function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function decodeWsMessageData(data: unknown): string {
  if (typeof data === 'string') {
    return data;
  }
  if (Buffer.isBuffer(data)) {
    return data.toString('utf8');
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString('utf8');
  }
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  return String(data ?? '');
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

function getSafeWindowMsForChunk(timeframe: Timeframe, count: number): number {
  const tfMs = TIMEFRAME_MS[timeframe];
  switch (timeframe) {
    case 'M1':
      return Math.min(5 * 24 * 3600_000, Math.max(count * tfMs * 3, 2 * 24 * 3600_000));
    case 'M5':
      return Math.min(14 * 24 * 3600_000, Math.max(count * tfMs * 2, 7 * 24 * 3600_000));
    case 'M15':
      return Math.min(28 * 24 * 3600_000, Math.max(count * tfMs * 2, 14 * 24 * 3600_000));
    case 'H1':
      return Math.max(count * tfMs * 2, 30 * 24 * 3600_000);
    case 'H4':
      return Math.max(count * tfMs * 2, 90 * 24 * 3600_000);
    case 'D1':
      return Math.max(count * tfMs * 2, 220 * 24 * 3600_000);
  }
}

export function resolveCTraderGoldSymbol(
  requestedSymbol: string,
  availableSymbols: CTraderLightSymbol[]
): CTraderLightSymbol {
  const enabled = availableSymbols.filter((s) => s.enabled !== false && Boolean(s.symbolName));
  const names = enabled.map((s) => s.symbolName);

  try {
    const resolved = resolveGoldSymbol(requestedSymbol, names);
    const match = enabled.find((s) => s.symbolName === resolved.symbol);
    if (match) {
      return match;
    }
  } catch {
    // Try slash-normalized matching for brokers that format as "XAU/USD"
  }

  const normalize = (val: string) => val.replaceAll('/', '').trim().toLowerCase();
  const reqNorm = normalize(requestedSymbol);
  const normalizedMatch = enabled.find((s) => {
    const symNorm = normalize(s.symbolName);
    return symNorm === reqNorm || symNorm.startsWith('xauusd') || symNorm.startsWith('gold');
  });

  if (normalizedMatch) {
    return normalizedMatch;
  }

  throw new Error(
    `Simbol "${requestedSymbol}" maupun varian emas (XAUUSD / XAU/USD / GOLD) tidak ditemukan di akun cTrader.`
  );
}

/**
 * Strictly read-only cTrader Open API WebSocket JSON adapter (port 5036).
 * Uses permanent free Demo/Live cTID Open API access with live spot streaming,
 * bar-close incremental trendbar caching, heartbeat keepalive, and token rotation.
 */
export class CTraderMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'ctrader';
  private readonly options: CTraderProviderOptions;
  private readonly environment: CTraderEnvironment;
  private readonly wsUrl: string;
  private readonly nowFn: () => number;
  private readonly requestTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly accountCacheTtlMs: number;
  private readonly resourceLimiter: MetaApiResourceLimiter;
  private readonly sourceAccessTokenHash: string;

  private accessToken: string;
  private refreshToken?: string;
  private ws: CTraderWebSocketLike | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pendingRequests = new Map<string, PendingRpc>();
  private msgSeq = 0;

  private connected = false;
  private shuttingDown = false;
  private pendingReconnectAbort: (() => void) | null = null;
  private reconnectingPromise: Promise<void> | null = null;
  private lastAutoReconnectAtMs = 0;

  private accountId: number | null = null;
  private accountIsLive = false;
  private traderLogin: number | undefined;
  private brokerName: string | undefined;
  private activeSymbol: string;
  private activeSymbolId: number | null = null;
  private symbolByNameLower = new Map<string, CTraderLightSymbol>();
  private assetNameById = new Map<number, string>();
  private symbolSpec: SymbolSpecification;

  private latestBid: number | null = null;
  private latestAsk: number | null = null;
  private latestSpotTimeMs: number | null = null;
  private latestSessionClose: number | null = null;
  private firstSpotWaiters: Array<() => void> = [];

  private cachedAccountInfo: AccountSnapshot | null = null;
  private lastAccountFetchAtMs = 0;
  private cachedDailyOpen: { dayKey: string; value: number; expiresAtMs: number } | null = null;
  private candleCache = new Map<string, CandleCacheEntry>();

  constructor(options: CTraderProviderOptions) {
    this.options = options;
    this.environment = options.environment ?? 'demo';
    this.wsUrl = options.wsUrl ?? CTRADER_WS_URLS[this.environment];
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.requestTimeoutMs = Math.max(3000, options.requestTimeoutMs ?? 15_000);
    this.heartbeatIntervalMs = Math.max(3000, options.heartbeatIntervalMs ?? 10_000);
    this.accountCacheTtlMs = Math.max(10_000, options.accountCacheTtlMs ?? 300_000);
    this.sourceAccessTokenHash = sha256Hex(options.accessToken);
    this.accessToken = options.accessToken;
    this.refreshToken = options.refreshToken;
    this.accountId = options.accountId ?? null;

    const savedTokens = options.stateStore?.getJson<PersistedCTraderTokens>(CTRADER_TOKEN_STATE_KEY);
    if (
      savedTokens &&
      savedTokens.sourceAccessTokenHash === this.sourceAccessTokenHash &&
      savedTokens.accessToken
    ) {
      this.accessToken = savedTokens.accessToken;
      if (savedTokens.refreshToken) {
        this.refreshToken = savedTokens.refreshToken;
      }
    }

    // cTrader allows 5 historical req/s & 50 general req/s; serialize historical calls conservatively
    this.resourceLimiter = new MetaApiResourceLimiter({
      maxRestCallsPerMinute: 60,
      maxRestCallsPerHour: 1200,
      maxRestCallsPerDay: 0,
      minRequestGapMs: options.minRequestGapMs ?? 250,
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
    return this.resourceLimiter.getSnapshot({
      mode: `WS STREAM + CACHE (${this.environment.toUpperCase()})`,
    });
  }

  public isHealthy(): boolean {
    return Boolean(this.connected && this.ws && this.ws.readyState === 1);
  }

  /**
   * Attempts bounded auto-reconnect when the WebSocket drops while polling is active.
   */
  public async reconnectIfNeeded(): Promise<boolean> {
    if (this.shuttingDown || this.isHealthy()) {
      return this.isHealthy();
    }
    try {
      await this.triggerReconnect();
    } catch (error) {
      if (!(error instanceof MetaApiRateLimitExceededError)) {
        logger.warn('Gagal auto-reconnect cTrader WebSocket', {
          error: getErrorMessage(error),
        });
      }
    }
    return this.isHealthy();
  }

  public async connect(): Promise<void> {
    this.shuttingDown = false;
    this.lastAutoReconnectAtMs = 0;
    await this.establishConnectionWithBackoff();
  }

  public async disconnect(): Promise<void> {
    this.shuttingDown = true;
    this.pendingReconnectAbort?.();
    this.closeSocketOnly();
    this.connected = false;
    logger.info('cTrader Open API connection ditutup');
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
        throw new Error('Koneksi cTrader dibatalkan karena shutdown');
      }
      try {
        await this.connectOnce();
        return;
      } catch (error) {
        lastError = error as Error;
        this.connected = false;
        this.closeSocketOnly();
        logger.warn(`Koneksi cTrader percobaan ${attempt}/${maxAttempts} gagal`, {
          error: lastError.message,
        });
        if (attempt < maxAttempts && !this.shuttingDown) {
          const delayMs = Math.min(30_000, baseDelayMs * 2 ** (attempt - 1));
          logger.info(`Mencoba reconnect cTrader dalam ${delayMs} ms...`);
          await this.abortableSleep(delayMs);
        }
      }
    }

    throw lastError ?? new Error('Gagal terhubung ke cTrader Open API setelah beberapa percobaan.');
  }

  private closeSocketOnly(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    for (const [msgId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Koneksi cTrader ditutup sebelum respons ${msgId} diterima.`));
    }
    this.pendingRequests.clear();

    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close();
      } catch {
        // Ignore close errors
      }
    }
  }

  private createWebSocket(url: string): CTraderWebSocketLike {
    if (this.options.wsFactory) {
      return this.options.wsFactory(url);
    }
    const WsCtor = globalThis.WebSocket;
    if (typeof WsCtor !== 'function') {
      throw new Error('Runtime Node.js ini tidak memiliki global WebSocket.');
    }
    return new WsCtor(url) as unknown as CTraderWebSocketLike;
  }

  private async openWebSocket(): Promise<void> {
    this.closeSocketOnly();
    const socket = this.createWebSocket(this.wsUrl);
    this.ws = socket;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          reject(new Error(`Timeout membuka WebSocket cTrader ke ${this.wsUrl}`));
        }
      }, this.requestTimeoutMs);

      socket.onopen = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve();
        }
      };

      socket.onerror = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error(`Gagal koneksi WebSocket cTrader ke ${this.wsUrl}`));
        }
      };

      socket.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('WebSocket cTrader tertutup saat handshake'));
        }
        this.handleSocketClosed();
      };

      socket.onmessage = (event) => {
        this.handleRawMessage(event.data);
      };
    });

    this.heartbeatTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === 1) {
        try {
          this.ws.send(JSON.stringify({ payloadType: PAYLOAD_TYPE.HEARTBEAT_EVENT, payload: {} }));
        } catch {
          // Ignore heartbeat write error; onclose will handle reconnect
        }
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  private handleSocketClosed(): void {
    this.connected = false;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [msgId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`WebSocket cTrader terputus saat menunggu respons ${msgId}.`));
    }
    this.pendingRequests.clear();
  }

  private handleRawMessage(rawData: unknown): void {
    let parsed: CTraderEnvelope;
    try {
      const text = decodeWsMessageData(rawData);
      parsed = JSON.parse(text) as CTraderEnvelope;
    } catch {
      return;
    }

    const msgId = parsed.clientMsgId ?? undefined;
    if (msgId && this.pendingRequests.has(msgId)) {
      const pending = this.pendingRequests.get(msgId)!;
      this.pendingRequests.delete(msgId);
      clearTimeout(pending.timer);

      if (parsed.payloadType === PAYLOAD_TYPE.ERROR_RES) {
        const errCode = String(parsed.payload?.errorCode ?? 'CTRADER_ERROR');
        const desc = String(parsed.payload?.description ?? 'cTrader Open API error');
        pending.reject(
          Object.assign(new Error(`${errCode}: ${desc}`), { ctraderErrorCode: errCode })
        );
      } else {
        pending.resolve(parsed);
      }
      return;
    }

    if (parsed.payloadType === PAYLOAD_TYPE.SPOT_EVENT && parsed.payload) {
      this.handleSpotEvent(parsed.payload);
      return;
    }

    if (parsed.payloadType === PAYLOAD_TYPE.TRADER_UPDATE_EVENT && parsed.payload) {
      const trader = parsed.payload.trader as CTraderTraderRaw | undefined;
      if (trader) {
        this.updateAccountSnapshotFromTrader(trader);
      }
      return;
    }

    if (parsed.payloadType === PAYLOAD_TYPE.ACCOUNTS_TOKEN_INVALIDATED_EVENT) {
      logger.warn('Token akun cTrader diinvalidasi oleh server — perlu refresh/reconnect.');
      this.connected = false;
    }
  }

  private sendRequest(
    payloadType: number,
    payload: Record<string, unknown>
  ): Promise<CTraderEnvelope> {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('WebSocket cTrader belum terhubung'));
    }

    this.msgSeq += 1;
    const clientMsgId = `ct-${this.msgSeq}-${this.nowFn()}`;
    const frame: CTraderEnvelope = { clientMsgId, payloadType, payload };

    return new Promise<CTraderEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(clientMsgId);
        reject(new Error(`Timeout menunggu respons cTrader payloadType=${payloadType}`));
      }, this.requestTimeoutMs);

      this.pendingRequests.set(clientMsgId, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify(frame));
      } catch (error) {
        this.pendingRequests.delete(clientMsgId);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  private isTokenError(error: unknown): boolean {
    if (!error || typeof error !== 'object') {
      return false;
    }
    const err = error as { ctraderErrorCode?: string; message?: string };
    const code = String(err.ctraderErrorCode ?? '');
    const msg = String(err.message ?? '');
    return /TOKEN_EXPIRED|INVALID_TOKEN|CH_ACCESS_TOKEN_EXPIRED|OA_AUTH_TOKEN_EXPIRED/i.test(
      `${code} ${msg}`
    );
  }

  private async tryRefreshAccessToken(): Promise<boolean> {
    if (!this.refreshToken) {
      return false;
    }
    try {
      const res = await this.sendRequest(PAYLOAD_TYPE.REFRESH_TOKEN_REQ, {
        refreshToken: this.refreshToken,
      });
      const nextAccess = res.payload?.accessToken;
      const nextRefresh = res.payload?.refreshToken;
      if (typeof nextAccess === 'string' && nextAccess.length > 0) {
        this.accessToken = nextAccess;
        if (typeof nextRefresh === 'string' && nextRefresh.length > 0) {
          this.refreshToken = nextRefresh;
        }
        this.options.stateStore?.setJson<PersistedCTraderTokens>(
          CTRADER_TOKEN_STATE_KEY,
          {
            sourceAccessTokenHash: this.sourceAccessTokenHash,
            accessToken: this.accessToken,
            refreshToken: this.refreshToken,
          },
          this.nowFn()
        );
        logger.info('cTrader accessToken berhasil diperbarui otomatis via refreshToken.');
        return true;
      }
    } catch (error) {
      logger.warn('Gagal refresh cTrader accessToken', {
        error: getErrorMessage(error),
      });
    }
    return false;
  }

  private async resolveAccountAndAuthenticate(): Promise<void> {
    const fetchAccounts = async () =>
      this.sendRequest(PAYLOAD_TYPE.GET_ACCOUNTS_BY_ACCESS_TOKEN_REQ, {
        accessToken: this.accessToken,
      });

    let accountsRes: CTraderEnvelope;
    try {
      accountsRes = await fetchAccounts();
    } catch (error) {
      if (this.isTokenError(error) && (await this.tryRefreshAccessToken())) {
        accountsRes = await fetchAccounts();
      } else {
        throw error;
      }
    }

    const rawAccounts = (accountsRes.payload?.ctidTraderAccount ?? []) as CTraderAccountSummary[];
    const wantLive = this.environment === 'live';

    if (rawAccounts.length > 0) {
      let matched: CTraderAccountSummary | undefined;
      if (this.accountId !== null) {
        matched = rawAccounts.find((a) => Number(a.ctidTraderAccountId) === this.accountId);
        if (!matched) {
          const availableIds = rawAccounts
            .map((a) => `${a.ctidTraderAccountId}(${a.isLive ? 'live' : 'demo'})`)
            .join(', ');
          throw new Error(
            `CTRADER_ACCOUNT_ID=${this.accountId} tidak ditemukan pada access token Anda. Tersedia: ${availableIds}`
          );
        }
      } else {
        matched = rawAccounts.find((a) => Boolean(a.isLive) === wantLive);
        if (!matched) {
          const availableIds = rawAccounts
            .map((a) => `${a.ctidTraderAccountId}(${a.isLive ? 'live' : 'demo'})`)
            .join(', ');
          throw new Error(
            `Tidak ada akun cTrader bertipe "${this.environment}" pada token ini. Tersedia: ${availableIds}`
          );
        }
        this.accountId = Number(matched.ctidTraderAccountId);
        logger.info(
          `Auto-discovery akun cTrader ${this.environment.toUpperCase()}: ctidTraderAccountId=${this.accountId} (login ${matched.traderLogin ?? 'N/A'})`
        );
      }

      if (matched.isLive !== undefined && Boolean(matched.isLive) !== wantLive) {
        throw new Error(
          `Akun ${matched.ctidTraderAccountId} bertipe ${matched.isLive ? 'LIVE' : 'DEMO'}, sedangkan CTRADER_ENVIRONMENT=${this.environment}. Sesuaikan CTRADER_ENVIRONMENT di .env.`
        );
      }
      this.accountIsLive = Boolean(matched.isLive ?? wantLive);
      this.traderLogin = matched.traderLogin;
      this.brokerName = matched.brokerName;
    } else if (this.accountId === null) {
      throw new Error(
        'Access token cTrader tidak memiliki akun trading. Buat akun Demo cTrader terlebih dahulu di broker/cTrader web.'
      );
    }

    const authAccount = async () =>
      this.sendRequest(PAYLOAD_TYPE.ACCOUNT_AUTH_REQ, {
        ctidTraderAccountId: this.accountId!,
        accessToken: this.accessToken,
      });

    try {
      await authAccount();
    } catch (error) {
      if (this.isTokenError(error) && (await this.tryRefreshAccessToken())) {
        await authAccount();
      } else {
        throw error;
      }
    }
  }

  private async connectOnce(): Promise<void> {
    await this.openWebSocket();

    await this.sendRequest(PAYLOAD_TYPE.APPLICATION_AUTH_REQ, {
      clientId: this.options.clientId,
      clientSecret: this.options.clientSecret,
    });

    await this.resolveAccountAndAuthenticate();

    // Load assets (for deposit currency) and trader account info
    try {
      const assetsRes = await this.sendRequest(PAYLOAD_TYPE.ASSET_LIST_REQ, {
        ctidTraderAccountId: this.accountId!,
      });
      const assets = (assetsRes.payload?.asset ?? []) as Array<{ assetId: number; name: string }>;
      this.assetNameById.clear();
      for (const a of assets) {
        if (Number.isFinite(a.assetId) && typeof a.name === 'string') {
          this.assetNameById.set(Number(a.assetId), a.name);
        }
      }
    } catch (error) {
      logger.warn('Gagal memuat daftar aset cTrader', { error: getErrorMessage(error) });
    }

    try {
      const traderRes = await this.sendRequest(PAYLOAD_TYPE.TRADER_REQ, {
        ctidTraderAccountId: this.accountId!,
      });
      const trader = traderRes.payload?.trader as CTraderTraderRaw | undefined;
      if (trader) {
        this.updateAccountSnapshotFromTrader(trader);
      }
    } catch (error) {
      logger.warn('Gagal memuat info akun trader cTrader', { error: getErrorMessage(error) });
    }

    // Load symbols list and resolve XAU/USD
    const symbolsRes = await this.sendRequest(PAYLOAD_TYPE.SYMBOLS_LIST_REQ, {
      ctidTraderAccountId: this.accountId!,
      includeArchivedSymbols: false,
    });
    const rawSymbols = (symbolsRes.payload?.symbol ?? []) as CTraderLightSymbol[];
    this.symbolByNameLower.clear();
    for (const s of rawSymbols) {
      if (s.enabled !== false && typeof s.symbolName === 'string') {
        this.symbolByNameLower.set(s.symbolName.trim().toLowerCase(), s);
      }
    }

    const resolvedSymbol = resolveCTraderGoldSymbol(this.options.symbol, rawSymbols);
    this.activeSymbol = resolvedSymbol.symbolName;
    this.activeSymbolId = Number(resolvedSymbol.symbolId);

    // Load symbol contract specifications
    try {
      const specRes = await this.sendRequest(PAYLOAD_TYPE.SYMBOL_BY_ID_REQ, {
        ctidTraderAccountId: this.accountId!,
        symbolId: [this.activeSymbolId],
      });
      const fullSymbols = (specRes.payload?.symbol ?? []) as CTraderFullSymbol[];
      const matchedSpec =
        fullSymbols.find((s) => Number(s.symbolId) === this.activeSymbolId) ?? fullSymbols[0];
      this.applySymbolSpec(matchedSpec);
    } catch (error) {
      logger.warn('Gagal membaca spesifikasi simbol cTrader, memakai default XAU/USD', {
        symbol: this.activeSymbol,
        error: getErrorMessage(error),
      });
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
    }

    // Subscribe to real-time spot ticks (read-only stream)
    await this.sendRequest(PAYLOAD_TYPE.SUBSCRIBE_SPOTS_REQ, {
      ctidTraderAccountId: this.accountId!,
      symbolId: [this.activeSymbolId],
      subscribeToSpotTimestamp: true,
    });

    this.connected = true;
    logger.info(
      `cTrader Open API Read-Only aktif (${this.environment.toUpperCase()}, akun ${this.accountId}, simbol ${this.activeSymbol})`,
      this.symbolSpec
    );
  }

  private applySymbolSpec(raw?: CTraderFullSymbol): void {
    if (!raw) {
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
      return;
    }
    const digits =
      raw.digits !== undefined && raw.digits >= 0
        ? raw.digits
        : deriveDigitsFromPoint(this.options.pointSize, 2);
    const pointSize = roundPrice(10 ** -digits, digits);
    const lotSizeRaw = Number(raw.lotSize ?? 10_000);
    const contractSize = lotSizeRaw > 0 ? roundPrice(lotSizeRaw / 100, 4) : 100;
    const minVolume =
      lotSizeRaw > 0 && Number(raw.minVolume) > 0
        ? roundPrice(Number(raw.minVolume) / lotSizeRaw, 4)
        : 0.01;
    const maxVolume =
      lotSizeRaw > 0 && Number(raw.maxVolume) > 0
        ? roundPrice(Number(raw.maxVolume) / lotSizeRaw, 4)
        : 50;
    const volumeStep =
      lotSizeRaw > 0 && Number(raw.stepVolume) > 0
        ? roundPrice(Number(raw.stepVolume) / lotSizeRaw, 4)
        : 0.01;

    this.symbolSpec = {
      symbol: this.activeSymbol,
      contractSize,
      digits,
      pointSize,
      minVolume,
      maxVolume,
      volumeStep,
    };
  }

  private updateAccountSnapshotFromTrader(trader: CTraderTraderRaw): AccountSnapshot {
    const moneyDigits = trader.moneyDigits ?? 2;
    const rawBalance =
      trader.balance !== undefined
        ? roundPrice(Number(trader.balance) / 10 ** moneyDigits, moneyDigits)
        : this.options.defaultEquityUsd;
    const useDefault = this.options.useDefaultEquity ?? false;
    const balance = useDefault ? this.options.defaultEquityUsd : rawBalance;
    const currency = useDefault
      ? 'USD'
      : (trader.depositAssetId !== undefined
          ? this.assetNameById.get(Number(trader.depositAssetId))
          : undefined) ?? 'USD';
    const leverage =
      trader.leverageInCents !== undefined && Number(trader.leverageInCents) > 0
        ? Math.round(Number(trader.leverageInCents) / 100)
        : undefined;

    const snapshot: AccountSnapshot = {
      balance,
      equity: balance,
      currency,
      leverage,
      server: `cTrader-${this.environment}`,
      broker: trader.brokerName ?? this.brokerName ?? 'cTrader',
      accountType: this.accountIsLive ? 'REAL' : 'DEMO',
      login: trader.traderLogin ?? this.traderLogin,
      investorMode: true,
      isReadOnly: true,
      updatedAtMs: this.nowFn(),
    };
    this.cachedAccountInfo = snapshot;
    this.lastAccountFetchAtMs = snapshot.updatedAtMs;
    return snapshot;
  }

  private handleSpotEvent(payload: Record<string, unknown>): void {
    const symbolId = Number(payload.symbolId);
    if (this.activeSymbolId !== null && symbolId !== this.activeSymbolId) {
      return;
    }

    const digits = this.symbolSpec.digits;
    if (payload.bid !== undefined && Number(payload.bid) > 0) {
      this.latestBid = roundPrice(Number(payload.bid) / PRICE_SCALE, digits);
    }
    if (payload.ask !== undefined && Number(payload.ask) > 0) {
      this.latestAsk = roundPrice(Number(payload.ask) / PRICE_SCALE, digits);
    }
    if (payload.sessionClose !== undefined && Number(payload.sessionClose) > 0) {
      this.latestSessionClose = roundPrice(Number(payload.sessionClose) / PRICE_SCALE, digits);
    }
    const rawTs = Number(payload.timestamp);
    this.latestSpotTimeMs = Number.isFinite(rawTs) && rawTs > 0 ? rawTs : this.nowFn();

    if (this.latestBid !== null && this.latestAsk !== null && this.firstSpotWaiters.length > 0) {
      const waiters = this.firstSpotWaiters.splice(0, this.firstSpotWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private async waitForInitialSpot(timeoutMs = 3000): Promise<void> {
    if (this.latestBid !== null && this.latestAsk !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.firstSpotWaiters = this.firstSpotWaiters.filter((w) => w !== onSpot);
        resolve();
      }, timeoutMs);
      const onSpot = () => {
        clearTimeout(timer);
        resolve();
      };
      this.firstSpotWaiters.push(onSpot);
    });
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
        'Menunggu cooldown sebelum reconnect cTrader.'
      );
    }
    this.lastAutoReconnectAtMs = nowMs;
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
      if (
        error instanceof MetaApiRateLimitExceededError ||
        (error instanceof Error && /tidak tersedia di akun cTrader/i.test(error.message))
      ) {
        throw error;
      }
      logger.warn('cTrader connection error, mencoba auto-reconnect...', {
        error: getErrorMessage(error),
      });
      await this.triggerReconnect();
      return operation();
    }
  }

  private async enrichDailyOpen(bidPrice: number, timestampMs: number): Promise<{
    dailyOpen?: number;
    dailyChangePercent?: number;
  }> {
    let dailyOpen = this.latestSessionClose ?? undefined;
    const tradingDayKey = getServerTradingDayKey(timestampMs);

    if (dailyOpen === undefined) {
      if (
        this.cachedDailyOpen &&
        this.cachedDailyOpen.dayKey === tradingDayKey &&
        timestampMs < this.cachedDailyOpen.expiresAtMs
      ) {
        dailyOpen = this.cachedDailyOpen.value;
      } else {
        try {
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
          // Optional enrichment
        }
      }
    }

    const dailyChangePercent =
      dailyOpen !== undefined && dailyOpen > 0
        ? roundPrice(((bidPrice - dailyOpen) / dailyOpen) * 100, 2)
        : undefined;

    return { dailyOpen, dailyChangePercent };
  }

  public async getTick(): Promise<MarketTick> {
    return this.withAutoReconnect(async () => {
      if (!this.isHealthy()) {
        throw new Error('cTrader Open API belum terhubung');
      }

      if (this.latestBid === null || this.latestAsk === null) {
        await this.waitForInitialSpot(3000);
      }

      if (this.latestBid === null || this.latestAsk === null) {
        // Weekend or quiet initial boot fallback from last closed M15 candle if available
        const recent = await this.getCandles('M15', 2).catch(() => []);
        const lastBar = recent[recent.length - 1];
        if (!lastBar) {
          throw new Error(
            `Menunggu tick harga pertama untuk ${this.activeSymbol} dari stream cTrader.`
          );
        }
        const nowMs = this.nowFn();
        const fallbackBid = roundPrice(lastBar.close, this.symbolSpec.digits);
        const fallbackAsk = roundPrice(
          fallbackBid + this.symbolSpec.pointSize * 20,
          this.symbolSpec.digits
        );
        const { dailyOpen, dailyChangePercent } = await this.enrichDailyOpen(fallbackBid, nowMs);
        return {
          symbol: this.activeSymbol,
          bid: fallbackBid,
          ask: fallbackAsk,
          spreadPoints: calculateSpreadPoints(fallbackBid, fallbackAsk, this.symbolSpec.pointSize),
          timestampMs: nowMs,
          serverTimeMs: lastBar.timeMs,
          dailyOpen,
          dailyChangePercent,
        };
      }

      const timestampMs = this.nowFn();
      const bid = this.latestBid;
      const ask = Math.max(bid, this.latestAsk);
      const spreadPoints = calculateSpreadPoints(bid, ask, this.symbolSpec.pointSize);
      const { dailyOpen, dailyChangePercent } = await this.enrichDailyOpen(bid, timestampMs);

      return {
        symbol: this.activeSymbol,
        bid,
        ask,
        spreadPoints,
        timestampMs,
        serverTimeMs: this.latestSpotTimeMs ?? timestampMs,
        dailyOpen,
        dailyChangePercent,
      };
    });
  }

  public async getCandles(timeframe: Timeframe, count: number): Promise<Candle[]> {
    if (this.activeSymbolId === null) {
      throw new Error('Simbol aktif cTrader belum tersinkronisasi.');
    }
    return this.getCandlesForSymbolId(this.activeSymbol, this.activeSymbolId, timeframe, count);
  }

  public async getExternalCandles(
    symbol: string,
    timeframe: Timeframe,
    count: number
  ): Promise<Candle[]> {
    const matched = this.symbolByNameLower.get(symbol.trim().toLowerCase());
    if (!matched) {
      throw new Error(`Simbol eksternal "${symbol}" tidak tersedia di akun cTrader.`);
    }
    return this.getCandlesForSymbolId(matched.symbolName, matched.symbolId, timeframe, count);
  }

  private applyLivePriceToFormingCandle(
    candles: Candle[],
    timeframe: Timeframe,
    nowMs: number
  ): Candle[] {
    const liveBid = this.latestBid;
    if (liveBid === null || candles.length === 0 || isGoldMarketClosedWib(nowMs)) {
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

  private decodeTrendbars(bars: CTraderTrendbarRaw[]): Candle[] {
    const digits = this.symbolSpec.digits;
    return bars
      .map((b) => {
        const timeMs = Number(b.utcTimestampInMinutes ?? 0) * 60_000;
        const rawLow = Number(b.low ?? 0);
        const low = roundPrice(rawLow / PRICE_SCALE, digits);
        const open = roundPrice((rawLow + Number(b.deltaOpen ?? 0)) / PRICE_SCALE, digits);
        const high = roundPrice((rawLow + Number(b.deltaHigh ?? 0)) / PRICE_SCALE, digits);
        const close = roundPrice((rawLow + Number(b.deltaClose ?? 0)) / PRICE_SCALE, digits);
        const volume = Number(b.volume ?? 0);
        return { timeMs, open, high, low, close, volume };
      })
      .filter((c) => c.timeMs > 0 && c.low > 0)
      .sort((a, b) => a.timeMs - b.timeMs);
  }

  private async fetchTrendbarsChunked(
    symbolId: number,
    timeframe: Timeframe,
    count: number,
    nowMs: number
  ): Promise<Candle[]> {
    const period = CTRADER_TRENDBAR_PERIOD[timeframe];
    const windowMs = getSafeWindowMsForChunk(timeframe, count);
    const res1 = await this.resourceLimiter.runHistorical(() =>
      this.sendRequest(PAYLOAD_TYPE.GET_TRENDBARS_REQ, {
        ctidTraderAccountId: this.accountId!,
        symbolId,
        period,
        fromTimestamp: Math.max(0, nowMs - windowMs),
        toTimestamp: nowMs,
        count,
      })
    );

    let combined = this.decodeTrendbars(
      (res1.payload?.trendbar ?? []) as CTraderTrendbarRaw[]
    );

    // If weekend gaps caused fewer than requested bars (e.g. /forensic M1 1500), fetch 1 older chunk
    if (combined.length > 0 && combined.length < count && count > 500) {
      const oldestMs = combined[0].timeMs;
      const remaining = count - combined.length;
      const res2 = await this.resourceLimiter.runHistorical(() =>
        this.sendRequest(PAYLOAD_TYPE.GET_TRENDBARS_REQ, {
          ctidTraderAccountId: this.accountId!,
          symbolId,
          period,
          fromTimestamp: Math.max(0, oldestMs - windowMs),
          toTimestamp: oldestMs,
          count: remaining,
        })
      );
      const older = this.decodeTrendbars(
        (res2.payload?.trendbar ?? []) as CTraderTrendbarRaw[]
      );
      combined = mergeCandles(combined, older);
    }

    return combined;
  }

  private async getCandlesForSymbolId(
    symbol: string,
    symbolId: number,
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

    return this.withAutoReconnect(async () => {
      if (!this.isHealthy()) {
        throw new Error('cTrader Open API belum terhubung');
      }

      const fetchNowMs = this.nowFn();
      const canIncremental = Boolean(
        cached && cached.maxCountLoaded >= count && cached.candles.length > 0
      );
      const fetchCount = canIncremental ? Math.min(count, 6) : count;

      const fetched = await this.fetchTrendbarsChunked(
        symbolId,
        timeframe,
        fetchCount,
        fetchNowMs
      );
      const merged =
        canIncremental && cached ? mergeCandles(cached.candles, fetched) : fetched;

      const closed = getClosedCandlesForTimeframe(merged, TIMEFRAME_MS[timeframe], fetchNowMs);
      this.candleCache.set(cacheKey, {
        candles: merged,
        maxCountLoaded: Math.max(cached?.maxCountLoaded ?? 0, count),
        lastFetchedAtMs: fetchNowMs,
        lastClosedBarTimeMs:
          closed.length > 0
            ? closed[closed.length - 1].timeMs
            : cached?.lastClosedBarTimeMs ?? null,
      });

      const sliced = merged.slice(Math.max(0, merged.length - count));
      return this.applyLivePriceToFormingCandle(sliced, timeframe, fetchNowMs);
    });
  }

  public async getAccountInfo(): Promise<AccountSnapshot> {
    const nowMs = this.nowFn();
    if (
      this.cachedAccountInfo &&
      nowMs - this.lastAccountFetchAtMs < this.accountCacheTtlMs
    ) {
      this.resourceLimiter.recordCacheHit();
      return { ...this.cachedAccountInfo };
    }

    if (!this.isHealthy() || this.accountId === null) {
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
      const traderRes = await this.resourceLimiter.runRpc(() =>
        this.sendRequest(PAYLOAD_TYPE.TRADER_REQ, {
          ctidTraderAccountId: this.accountId!,
        })
      );
      const trader = traderRes.payload?.trader as CTraderTraderRaw | undefined;
      if (!trader) {
        return (
          this.cachedAccountInfo ?? {
            balance: this.options.defaultEquityUsd,
            equity: this.options.defaultEquityUsd,
            currency: 'USD',
            isReadOnly: true,
            updatedAtMs: this.nowFn(),
          }
        );
      }
      return this.updateAccountSnapshotFromTrader(trader);
    });
  }
}
