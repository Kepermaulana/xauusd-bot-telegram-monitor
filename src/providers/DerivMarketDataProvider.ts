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
} from './symbolResolver.js';
import { getServerTradingDayKey } from '../indicators/vwapCalculator.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('DerivProvider');

const DERIV_GRANULARITY_SEC: Record<Timeframe, number> = {
  M1: 60,
  M5: 300,
  M15: 900,
  H1: 3600,
  H4: 14400,
  D1: 86400,
};

const MAX_DERIV_CANDLES_PER_REQUEST = 5000;
const BAR_SETTLE_BUFFER_MS = 2000;
export const DEFAULT_DERIV_PUBLIC_WS_URL = 'wss://api.derivws.com/trading/v1/options/ws/public';

export interface DerivWebSocketLike {
  readonly readyState: number;
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface DerivProviderOptions {
  appId?: string;
  symbol?: string;
  requestedSymbol?: string;
  wsUrl?: string;
  pointSize: number;
  defaultEquityUsd: number;
  requestTimeoutMs?: number;
  pingIntervalMs?: number;
  reconnectBaseDelayMs?: number;
  reconnectMaxAttempts?: number;
  minRequestGapMs?: number;
  wsFactory?: (url: string) => DerivWebSocketLike;
  sleepFn?: (ms: number) => Promise<void>;
  limiterSleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

interface DerivActiveSymbolRecord {
  symbol?: string;
  underlying_symbol?: string;
  display_name?: string;
  pip?: number;
  pip_size?: number;
  exchange_is_open?: number | boolean;
}

interface DerivCandleRecord {
  epoch: number;
  open: number;
  high: number;
  low: number;
  close: number;
}

interface DerivTickRecord {
  symbol?: string;
  bid?: number;
  ask?: number;
  quote?: number;
  epoch?: number;
  pip_size?: number;
}

interface DerivResponseEnvelope {
  req_id?: number;
  msg_type?: string;
  error?: {
    code?: string;
    message?: string;
  };
  active_symbols?: DerivActiveSymbolRecord[];
  tick?: DerivTickRecord;
  candles?: DerivCandleRecord[];
}

interface PendingRequest {
  resolve: (res: DerivResponseEnvelope) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CandleCacheEntry {
  candles: Candle[];
  maxCountLoaded: number;
  lastFetchedAtMs: number;
  lastClosedBarTimeMs: number | null;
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

function mergeCandles(existing: Candle[], incoming: Candle[], maxRetained = 5000): Candle[] {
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

export function resolveDerivGoldSymbol(
  preferredSymbol: string,
  activeSymbols: DerivActiveSymbolRecord[]
): { symbol: string; record?: DerivActiveSymbolRecord } {
  const normalizedName = (rec: DerivActiveSymbolRecord): string =>
    (rec.symbol ?? rec.underlying_symbol ?? '').trim();

  const records = activeSymbols.filter((r) => normalizedName(r).length > 0);
  if (records.length === 0) {
    return { symbol: preferredSymbol };
  }

  const candidates = [preferredSymbol, 'frxXAUUSD', 'XAUUSD', 'WLDXAU'];
  for (const candidate of candidates) {
    const exact = records.find(
      (r) => normalizedName(r).toLowerCase() === candidate.trim().toLowerCase()
    );
    if (exact) {
      return { symbol: normalizedName(exact), record: exact };
    }
  }

  const fuzzy = records.find((r) => normalizedName(r).toLowerCase().includes('xauusd'));
  if (fuzzy) {
    return { symbol: normalizedName(fuzzy), record: fuzzy };
  }

  return { symbol: preferredSymbol };
}

/**
 * Strictly read-only Deriv WebSocket v3 market-data adapter.
 * Requires zero KYC or manual approval: streams real-time XAU/USD (frxXAUUSD)
 * Bid/Ask ticks and fetches OHLC candles for all timeframes (M1..D1) while using
 * DEFAULT_EQUITY_USD for read-only lot calculations.
 */
export class DerivMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'deriv';
  private readonly options: DerivProviderOptions;
  private readonly appId: string;
  private readonly wsUrl: string;
  private readonly nowFn: () => number;
  private readonly requestTimeoutMs: number;
  private readonly pingIntervalMs: number;
  private readonly resourceLimiter: MetaApiResourceLimiter;

  private ws: DerivWebSocketLike | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private pendingRequests = new Map<number, PendingRequest>();
  private reqSeq = 0;

  private connected = false;
  private shuttingDown = false;
  private pendingReconnectAbort: (() => void) | null = null;
  private reconnectingPromise: Promise<void> | null = null;
  private lastAutoReconnectAtMs = 0;

  private activeSymbol: string;
  private availableSymbolsLower = new Set<string>();
  private symbolSpec: SymbolSpecification;

  private latestBid: number | null = null;
  private latestAsk: number | null = null;
  private latestTickTimeMs: number | null = null;
  private latestTickReceivedAtMs: number | null = null;
  private firstTickWaiters: Array<() => void> = [];

  private cachedDailyOpen: { dayKey: string; value: number; expiresAtMs: number } | null = null;
  private candleCache = new Map<string, CandleCacheEntry>();

  constructor(options: DerivProviderOptions) {
    this.options = options;
    this.appId = (options.appId ?? '1089').trim() || '1089';
    this.wsUrl =
      options.wsUrl ??
      (this.appId === '1089'
        ? DEFAULT_DERIV_PUBLIC_WS_URL
        : `wss://ws.derivws.com/websockets/v3?app_id=${encodeURIComponent(this.appId)}`);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.requestTimeoutMs = Math.max(3000, options.requestTimeoutMs ?? 15_000);
    this.pingIntervalMs = Math.max(5000, options.pingIntervalMs ?? 25_000);

    this.resourceLimiter = new MetaApiResourceLimiter({
      maxRestCallsPerMinute: 60,
      maxRestCallsPerHour: 1500,
      maxRestCallsPerDay: 0,
      minRequestGapMs: options.minRequestGapMs ?? 250,
      nowFn: this.nowFn,
      sleepFn: options.limiterSleepFn,
    });

    const preferred =
      options.symbol && options.symbol.trim().length > 0
        ? options.symbol.trim()
        : options.requestedSymbol && options.requestedSymbol.trim().toLowerCase().startsWith('frx')
          ? options.requestedSymbol.trim()
          : 'frxXAUUSD';
    this.activeSymbol = preferred;
    this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, options.pointSize);
  }

  public getActiveSymbol(): string {
    return this.activeSymbol;
  }

  public getSymbolSpecification(): SymbolSpecification {
    return { ...this.symbolSpec };
  }

  public getResourceUsage(): ProviderResourceUsage {
    return this.resourceLimiter.getSnapshot({
      mode: 'WS STREAM + CACHE (DERIV PUBLIC)',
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
        logger.warn('Gagal auto-reconnect Deriv WebSocket', {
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
    logger.info('Deriv WebSocket connection ditutup');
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
        throw new Error('Koneksi Deriv dibatalkan karena shutdown');
      }
      try {
        await this.connectOnce();
        return;
      } catch (error) {
        lastError = error as Error;
        this.connected = false;
        this.closeSocketOnly();
        logger.warn(`Koneksi Deriv percobaan ${attempt}/${maxAttempts} gagal`, {
          error: lastError.message,
        });
        if (attempt < maxAttempts && !this.shuttingDown) {
          const delayMs = Math.min(30_000, baseDelayMs * 2 ** (attempt - 1));
          logger.info(`Mencoba reconnect Deriv dalam ${delayMs} ms...`);
          await this.abortableSleep(delayMs);
        }
      }
    }

    throw lastError ?? new Error('Gagal terhubung ke Deriv WebSocket API setelah beberapa percobaan.');
  }

  private closeSocketOnly(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }

    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Koneksi Deriv ditutup sebelum respons req_id=${reqId} diterima.`));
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
        // Ignore socket close error
      }
    }
  }

  private createWebSocket(url: string): DerivWebSocketLike {
    if (this.options.wsFactory) {
      return this.options.wsFactory(url);
    }
    const WsCtor = globalThis.WebSocket;
    if (typeof WsCtor !== 'function') {
      throw new Error('Runtime Node.js ini tidak memiliki global WebSocket.');
    }
    return new WsCtor(url) as unknown as DerivWebSocketLike;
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
          reject(new Error(`Timeout membuka WebSocket Deriv ke ${this.wsUrl}`));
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
          reject(new Error(`Gagal koneksi WebSocket Deriv ke ${this.wsUrl}`));
        }
      };

      socket.onclose = () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(new Error('WebSocket Deriv tertutup saat handshake'));
        }
        this.handleSocketClosed();
      };

      socket.onmessage = (event) => {
        this.handleRawMessage(event.data);
      };
    });

    this.pingTimer = setInterval(() => {
      if (this.ws && this.ws.readyState === 1) {
        try {
          this.ws.send(JSON.stringify({ ping: 1 }));
        } catch {
          // Ignore write errors; onclose will recover
        }
      }
    }, this.pingIntervalMs);
    this.pingTimer.unref?.();
  }

  private handleSocketClosed(): void {
    this.connected = false;
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const [reqId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`WebSocket Deriv terputus saat menunggu req_id=${reqId}.`));
    }
    this.pendingRequests.clear();
  }

  private handleRawMessage(rawData: unknown): void {
    let parsed: DerivResponseEnvelope;
    try {
      parsed = JSON.parse(decodeWsMessageData(rawData)) as DerivResponseEnvelope;
    } catch {
      return;
    }

    if (parsed.msg_type === 'tick' && parsed.tick) {
      this.handleTickEvent(parsed.tick);
    }

    const reqId = parsed.req_id;
    if (reqId !== undefined && this.pendingRequests.has(reqId)) {
      const pending = this.pendingRequests.get(reqId)!;
      this.pendingRequests.delete(reqId);
      clearTimeout(pending.timer);

      if (parsed.error) {
        const code = parsed.error.code ?? 'DERIV_ERROR';
        const msg = parsed.error.message ?? 'Deriv API error';
        pending.reject(Object.assign(new Error(`${code}: ${msg}`), { derivErrorCode: code }));
      } else {
        pending.resolve(parsed);
      }
    }
  }

  private sendRequest(payload: Record<string, unknown>): Promise<DerivResponseEnvelope> {
    if (!this.ws || this.ws.readyState !== 1) {
      return Promise.reject(new Error('WebSocket Deriv belum terhubung'));
    }

    this.reqSeq += 1;
    const reqId = this.reqSeq;
    const body = { ...payload, req_id: reqId };

    return new Promise<DerivResponseEnvelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(reqId);
        reject(new Error(`Timeout menunggu respons Deriv req_id=${reqId}`));
      }, this.requestTimeoutMs);

      this.pendingRequests.set(reqId, { resolve, reject, timer });
      try {
        this.ws!.send(JSON.stringify(body));
      } catch (error) {
        this.pendingRequests.delete(reqId);
        clearTimeout(timer);
        reject(error as Error);
      }
    });
  }

  private applyPrecision(pipOrPipSize?: number): void {
    if (pipOrPipSize === undefined || !Number.isFinite(pipOrPipSize) || pipOrPipSize <= 0) {
      return;
    }
    let digits = this.symbolSpec.digits;
    let pointSize = this.symbolSpec.pointSize;

    if (pipOrPipSize < 1) {
      pointSize = pipOrPipSize;
      digits = deriveDigitsFromPoint(pointSize, 2);
    } else if (Number.isInteger(pipOrPipSize) && pipOrPipSize <= 8) {
      digits = pipOrPipSize;
      pointSize = roundPrice(10 ** -digits, digits);
    }

    this.symbolSpec = {
      ...this.symbolSpec,
      symbol: this.activeSymbol,
      digits,
      pointSize,
    };
  }

  private handleTickEvent(tick: DerivTickRecord): void {
    if (tick.symbol && tick.symbol !== this.activeSymbol) {
      return;
    }

    if (tick.pip_size !== undefined) {
      this.applyPrecision(tick.pip_size);
    }

    const digits = this.symbolSpec.digits;
    const rawBid = tick.bid ?? tick.quote;
    const rawAsk = tick.ask ?? tick.quote ?? rawBid;
    if (rawBid === undefined || !Number.isFinite(rawBid) || rawBid <= 0) {
      return;
    }

    const bid = roundPrice(Number(rawBid), digits);
    const ask = roundPrice(Math.max(bid, Number(rawAsk ?? rawBid)), digits);
    const tsMs =
      tick.epoch && Number.isFinite(tick.epoch) ? Number(tick.epoch) * 1000 : this.nowFn();

    this.latestBid = bid;
    this.latestAsk = ask;
    this.latestTickTimeMs = tsMs;
    this.latestTickReceivedAtMs = this.nowFn();

    if (this.firstTickWaiters.length > 0) {
      const waiters = this.firstTickWaiters.splice(0, this.firstTickWaiters.length);
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private async waitForInitialTick(timeoutMs = 3000): Promise<void> {
    if (this.latestBid !== null && this.latestAsk !== null) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.firstTickWaiters = this.firstTickWaiters.filter((w) => w !== onTick);
        resolve();
      }, timeoutMs);
      const onTick = () => {
        clearTimeout(timer);
        resolve();
      };
      this.firstTickWaiters.push(onTick);
    });
  }

  private async connectOnce(): Promise<void> {
    await this.openWebSocket();

    try {
      const activeRes = await this.sendRequest({
        active_symbols: 'brief',
      });
      const activeList = activeRes.active_symbols ?? [];
      this.availableSymbolsLower.clear();
      for (const rec of activeList) {
        const name = (rec.symbol ?? rec.underlying_symbol ?? '').trim().toLowerCase();
        if (name) {
          this.availableSymbolsLower.add(name);
        }
      }

      const resolved = resolveDerivGoldSymbol(this.activeSymbol, activeList);
      this.activeSymbol = resolved.symbol;
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
      if (resolved.record) {
        this.applyPrecision(resolved.record.pip ?? resolved.record.pip_size);
      }
    } catch (error) {
      logger.warn('Gagal memuat active_symbols Deriv, memakai simbol default', {
        symbol: this.activeSymbol,
        error: getErrorMessage(error),
      });
      this.symbolSpec = createDefaultXauSpecification(this.activeSymbol, this.options.pointSize);
    }

    // Subscribe to real-time tick stream (continues cleanly even when market is closed/quiet)
    try {
      await this.sendRequest({
        ticks: this.activeSymbol,
        subscribe: 1,
      });
    } catch (error) {
      if (!isGoldMarketClosedWib(this.nowFn())) {
        throw error;
      }
      logger.warn('Subscribe tick Deriv dilewati karena market tutup akhir pekan', {
        error: getErrorMessage(error),
      });
    }

    this.connected = true;
    logger.info(
      `Deriv WebSocket Read-Only terhubung (${this.activeSymbol}, app_id=${this.appId})`,
      this.symbolSpec
    );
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
        'Menunggu cooldown sebelum reconnect Deriv.'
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
        (error instanceof Error && /tidak tersedia di feed Deriv/i.test(error.message))
      ) {
        throw error;
      }
      logger.warn('Deriv connection error, mencoba auto-reconnect...', {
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
    let dailyOpen: number | undefined;
    const tradingDayKey = getServerTradingDayKey(timestampMs);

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

    const dailyChangePercent =
      dailyOpen !== undefined && dailyOpen > 0
        ? roundPrice(((bidPrice - dailyOpen) / dailyOpen) * 100, 2)
        : undefined;

    return { dailyOpen, dailyChangePercent };
  }

  public async getTick(): Promise<MarketTick> {
    return this.withAutoReconnect(async () => {
      if (!this.isHealthy()) {
        throw new Error('Deriv WebSocket belum terhubung');
      }

      if (this.latestBid === null || this.latestAsk === null) {
        await this.waitForInitialTick(3000);
      }

      if (this.latestBid === null || this.latestAsk === null) {
        const recent = await this.getCandles('M15', 2).catch(() => []);
        const lastBar = recent[recent.length - 1];
        if (!lastBar) {
          throw new Error(`Menunggu tick harga pertama untuk ${this.activeSymbol} dari Deriv.`);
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

      const nowMs = this.nowFn();
      const bid = this.latestBid;
      const ask = Math.max(bid, this.latestAsk);
      const spreadPoints = calculateSpreadPoints(bid, ask, this.symbolSpec.pointSize);
      const { dailyOpen, dailyChangePercent } = await this.enrichDailyOpen(bid, nowMs);

      return {
        symbol: this.activeSymbol,
        bid,
        ask,
        spreadPoints,
        // Preserve actual WS tick arrival timestamp so FeedHealthMonitor catches silent feed freezes
        timestampMs: this.latestTickReceivedAtMs ?? this.latestTickTimeMs ?? nowMs,
        serverTimeMs: this.latestTickTimeMs ?? nowMs,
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
    const clean = symbol.trim();
    if (
      this.availableSymbolsLower.size > 0 &&
      !this.availableSymbolsLower.has(clean.toLowerCase())
    ) {
      throw new Error(`Simbol eksternal "${symbol}" tidak tersedia di feed Deriv.`);
    }
    return this.getCandlesForSymbol(clean, timeframe, count);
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

  private decodeCandles(raw: DerivCandleRecord[]): Candle[] {
    const digits = this.symbolSpec.digits;
    return raw
      .map((c) => ({
        timeMs: Number(c.epoch) * 1000,
        open: roundPrice(Number(c.open), digits),
        high: roundPrice(Number(c.high), digits),
        low: roundPrice(Number(c.low), digits),
        close: roundPrice(Number(c.close), digits),
        volume: 0,
      }))
      .filter((c) => Number.isFinite(c.timeMs) && c.timeMs > 0 && c.close > 0)
      .sort((a, b) => a.timeMs - b.timeMs);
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

    return this.withAutoReconnect(async () => {
      if (!this.isHealthy()) {
        throw new Error('Deriv WebSocket belum terhubung');
      }

      const fetchNowMs = this.nowFn();
      const canIncremental = Boolean(
        cached && cached.maxCountLoaded >= count && cached.candles.length > 0
      );
      const fetchCount = Math.min(
        MAX_DERIV_CANDLES_PER_REQUEST,
        canIncremental ? Math.min(count, 6) : count
      );

      const res = await this.resourceLimiter.runHistorical(() =>
        this.sendRequest({
          ticks_history: symbol,
          adjust_start_time: 1,
          start: 1,
          count: fetchCount,
          end: 'latest',
          granularity: DERIV_GRANULARITY_SEC[timeframe],
          style: 'candles',
        })
      );

      const fetched = this.decodeCandles(res.candles ?? []);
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
    return {
      balance: this.options.defaultEquityUsd,
      equity: this.options.defaultEquityUsd,
      currency: 'USD',
      broker: 'Deriv Public Feed',
      server: 'ws.derivws.com',
      accountType: 'DEMO',
      investorMode: true,
      isReadOnly: true,
      updatedAtMs: this.nowFn(),
    };
  }
}
