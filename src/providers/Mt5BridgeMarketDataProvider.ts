import http from 'node:http';
import crypto from 'node:crypto';
import { z } from 'zod';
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
import { createDefaultXauSpecification, deriveDigitsFromPoint } from './symbolResolver.js';
import { createLogger } from '../utils/logger.js';
import { getMt5ServerUtcOffsetHours } from '../utils/timeNormalizer.js';

const logger = createLogger('Mt5BridgeProvider');

const tickPayloadSchema = z.object({
  symbol: z.string().min(1),
  bid: z.number().positive(),
  ask: z.number().positive(),
  spreadPoints: z.number().nonnegative().optional(),
  timeMs: z.number().int().positive().optional(),
  serverTimeMs: z.number().int().positive().optional(),
  utcOffsetSec: z.number().int().optional(),
  dailyOpen: z.number().positive().optional(),
  balance: z.number().nonnegative().optional(),
  equity: z.number().nonnegative().optional(),
  currency: z.string().min(1).optional(),
  leverage: z.number().int().positive().optional(),
  contractSize: z.number().positive().optional(),
  digits: z.number().int().min(0).max(8).optional(),
  pointSize: z.number().positive().optional(),
  minVolume: z.number().positive().optional(),
  maxVolume: z.number().positive().optional(),
  volumeStep: z.number().positive().optional(),
  server: z.string().optional(),
  broker: z.string().optional(),
  accountType: z.enum(['REAL', 'DEMO', 'CONTEST']).optional(),
  login: z.number().int().positive().optional(),
});

const candleItemSchema = z.object({
  timeMs: z.number().int().positive(),
  open: z.number().positive(),
  high: z.number().positive(),
  low: z.number().positive(),
  close: z.number().positive(),
  volume: z.number().nonnegative().default(0),
});

const candlesPayloadSchema = z.object({
  symbol: z.string().min(1),
  timeframe: z.enum(['M1', 'M5', 'M15', 'H1', 'H4', 'D1']),
  utcNormalized: z.boolean().optional(),
  utcOffsetSec: z.number().int().optional(),
  candles: z.array(candleItemSchema).min(1),
});

export interface Mt5BridgeOptions {
  host: string;
  port: number;
  apiKey: string;
  symbol: string;
  pointSize: number;
  defaultEquityUsd: number;
  staleSeconds?: number;
}

/**
 * Local HTTP bridge receiving read-only tick & OHLC candle pushes from mql5/XAU_MonitorBridge.mq5.
 */
export class Mt5BridgeMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'mt5_bridge';
  private readonly options: Mt5BridgeOptions;
  private readonly staleThresholdMs: number;
  private server: http.Server | null = null;
  private latestTick: MarketTick | null = null;
  private detectedUtcOffsetSec: number | null = null;
  private activeSymbol: string;
  private symbolSpec: SymbolSpecification;
  private accountInfo: AccountSnapshot;
  private candlesByTf: Record<Timeframe, Candle[]> = {
    M1: [],
    M5: [],
    M15: [],
    H1: [],
    H4: [],
    D1: [],
  };

  constructor(options: Mt5BridgeOptions) {
    this.options = options;
    this.staleThresholdMs = (options.staleSeconds ?? 60) * 1000;
    this.activeSymbol = options.symbol;
    this.symbolSpec = createDefaultXauSpecification(options.symbol, options.pointSize);
    this.accountInfo = {
      balance: options.defaultEquityUsd,
      equity: options.defaultEquityUsd,
      currency: 'USD',
      isReadOnly: true,
      updatedAtMs: Date.now(),
    };
  }

  public getActiveSymbol(): string {
    return this.activeSymbol;
  }

  public getSymbolSpecification(): SymbolSpecification {
    return { ...this.symbolSpec };
  }

  public async connect(): Promise<void> {
    if (this.server) {
      return;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 5_000;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, this.options.host, () => {
        logger.info(
          `MT5 Local Bridge aktif di http://${this.options.host}:${this.options.port} (Read-Only Push Receiver)`
        );
        resolve();
      });
    });
  }

  public async disconnect(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
    logger.info('MT5 Local Bridge dimatikan');
  }

  public isHealthy(): boolean {
    if (!this.server || !this.latestTick) {
      return false;
    }
    return Date.now() - this.latestTick.timestampMs < this.staleThresholdMs;
  }

  public async getTick(): Promise<MarketTick> {
    if (!this.latestTick) {
      throw new Error(
        'Belum ada data tick dari MT5 Bridge. Pastikan EA XAU_MonitorBridge.mq5 aktif di terminal MT5.'
      );
    }
    return { ...this.latestTick };
  }

  public async getCandles(timeframe: Timeframe, count: number): Promise<Candle[]> {
    const list = this.candlesByTf[timeframe];
    if (list.length === 0 && timeframe === 'D1' && this.candlesByTf.H4.length >= 6) {
      return this.aggregateH4ToD1(this.candlesByTf.H4, count);
    }
    if (list.length === 0) {
      throw new Error(
        `Belum ada data candle ${timeframe} dari MT5 Bridge. Menunggu push dari XAU_MonitorBridge.mq5.`
      );
    }
    return list.slice(Math.max(0, list.length - count)).map((c) => ({ ...c }));
  }

  private getEffectiveUtcOffsetHours(refTimeMs: number): number {
    if (this.detectedUtcOffsetSec !== null) {
      return Math.round((this.detectedUtcOffsetSec / 3600) * 4) / 4;
    }
    return getMt5ServerUtcOffsetHours(refTimeMs);
  }

  private aggregateH4ToD1(h4Candles: Candle[], count: number): Candle[] {
    const dayMs = 24 * 60 * 60 * 1000;
    const grouped = new Map<number, Candle>();
    for (const c of h4Candles) {
      const offsetMs = this.getEffectiveUtcOffsetHours(c.timeMs) * 3600_000;
      const bucket = Math.floor((c.timeMs + offsetMs) / dayMs) * dayMs - offsetMs;
      const existing = grouped.get(bucket);
      if (!existing) {
        grouped.set(bucket, { ...c, timeMs: bucket });
      } else {
        existing.high = Math.max(existing.high, c.high);
        existing.low = Math.min(existing.low, c.low);
        existing.close = c.close;
        existing.volume += c.volume;
      }
    }
    const sorted = Array.from(grouped.values()).sort((a, b) => a.timeMs - b.timeMs);
    return sorted.slice(Math.max(0, sorted.length - count));
  }

  public async getAccountInfo(): Promise<AccountSnapshot> {
    return { ...this.accountInfo };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const url = parsedUrl.pathname;
    if (req.method === 'GET' && url === '/health') {
      this.sendJson(res, 200, {
        status: 'ok',
        provider: this.name,
        symbol: this.activeSymbol,
        hasTick: Boolean(this.latestTick),
        candles: {
          M1: this.candlesByTf.M1.length,
          M5: this.candlesByTf.M5.length,
          M15: this.candlesByTf.M15.length,
          H1: this.candlesByTf.H1.length,
          H4: this.candlesByTf.H4.length,
          D1: this.candlesByTf.D1.length,
        },
      });
      return;
    }

    const providedKey = req.headers['x-api-key'];
    const apiKeyHeader = Array.isArray(providedKey) ? providedKey[0] : providedKey;
    if (!apiKeyHeader || !this.timingSafeEqual(apiKeyHeader, this.options.apiKey)) {
      this.sendJson(res, 401, { error: 'Unauthorized: invalid X-API-KEY' });
      return;
    }

    if (req.method === 'GET' && url === '/api/mt5/tick') {
      if (!this.latestTick) {
        this.sendJson(res, 404, { error: 'No tick available yet' });
        return;
      }
      this.sendJson(res, 200, {
        tick: this.latestTick,
        spec: this.symbolSpec,
        account: this.accountInfo,
      });
      return;
    }

    if (req.method === 'GET' && url === '/api/mt5/candles') {
      const tfRaw = parsedUrl.searchParams.get('timeframe') ?? 'M15';
      const tfParsed = z.enum(['M1', 'M5', 'M15', 'H1', 'H4', 'D1']).safeParse(tfRaw);
      if (!tfParsed.success) {
        this.sendJson(res, 400, { error: `Invalid timeframe: ${tfRaw}` });
        return;
      }
      const countRaw = Number(parsedUrl.searchParams.get('count') ?? '240');
      const count = Number.isFinite(countRaw) && countRaw > 0 ? Math.min(2000, Math.round(countRaw)) : 240;
      const list = this.candlesByTf[tfParsed.data];
      const candles =
        list.length === 0 && tfParsed.data === 'D1' && this.candlesByTf.H4.length >= 6
          ? this.aggregateH4ToD1(this.candlesByTf.H4, count)
          : list.slice(Math.max(0, list.length - count));
      this.sendJson(res, 200, {
        symbol: this.activeSymbol,
        timeframe: tfParsed.data,
        candles,
      });
      return;
    }

    if (req.method !== 'POST') {
      this.sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readBody(req, 2 * 1024 * 1024);
    } catch (error) {
      this.sendJson(res, 413, { error: (error as Error).message });
      return;
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      this.sendJson(res, 400, { error: 'Invalid JSON payload' });
      return;
    }

    if (url === '/api/mt5/tick') {
      const parsed = tickPayloadSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.sendJson(res, 400, { error: 'Invalid tick payload', issues: parsed.error.issues });
        return;
      }

      const data = parsed.data;
      const pointSize = data.pointSize ?? this.symbolSpec.pointSize ?? this.options.pointSize;
      const digits =
        data.digits ?? this.symbolSpec.digits ?? deriveDigitsFromPoint(pointSize, 2);

      if (data.symbol !== this.activeSymbol) {
        logger.info(`MT5 Bridge menerima simbol aktif chart: "${data.symbol}"`);
      }
      this.activeSymbol = data.symbol;
      this.symbolSpec = {
        symbol: data.symbol,
        contractSize: data.contractSize ?? this.symbolSpec.contractSize,
        digits,
        pointSize,
        minVolume: data.minVolume ?? this.symbolSpec.minVolume,
        maxVolume: data.maxVolume ?? this.symbolSpec.maxVolume,
        volumeStep: data.volumeStep ?? this.symbolSpec.volumeStep,
      };

      const spreadPoints =
        data.spreadPoints !== undefined
          ? Math.round(data.spreadPoints)
          : calculateSpreadPoints(data.bid, data.ask, pointSize);
      const dailyChangePercent =
        data.dailyOpen && data.dailyOpen > 0
          ? roundPrice(((data.bid - data.dailyOpen) / data.dailyOpen) * 100, 2)
          : undefined;

      // Always record local receipt time for timezone-safe stale detection
      const receivedAtMs = Date.now();
      if (data.utcOffsetSec !== undefined) {
        this.detectedUtcOffsetSec = data.utcOffsetSec;
      } else if (data.serverTimeMs !== undefined) {
        const diffSec = (data.serverTimeMs - receivedAtMs) / 1000;
        const snappedHours = Math.round(diffSec / 3600);
        // Only infer broker offset from live ticks when serverTimeMs aligns cleanly with whole-hour broker offsets
        if (Math.abs(snappedHours) <= 5 && Math.abs(diffSec - snappedHours * 3600) <= 600) {
          this.detectedUtcOffsetSec = snappedHours * 3600;
        }
      }

      this.latestTick = {
        symbol: data.symbol,
        bid: roundPrice(data.bid, digits),
        ask: roundPrice(data.ask, digits),
        spreadPoints,
        timestampMs: receivedAtMs,
        serverTimeMs: data.serverTimeMs ?? data.timeMs,
        dailyOpen: data.dailyOpen,
        dailyChangePercent,
      };

      if (
        data.balance !== undefined ||
        data.equity !== undefined ||
        data.server !== undefined ||
        data.accountType !== undefined
      ) {
        this.accountInfo = {
          balance: data.balance ?? this.accountInfo.balance,
          equity: data.equity ?? data.balance ?? this.accountInfo.equity,
          currency: data.currency ?? this.accountInfo.currency,
          leverage: data.leverage ?? this.accountInfo.leverage,
          server: data.server ?? this.accountInfo.server,
          broker: data.broker ?? this.accountInfo.broker,
          accountType: (data.accountType as BrokerAccountType | undefined) ?? this.accountInfo.accountType,
          login: data.login ?? this.accountInfo.login,
          isReadOnly: true,
          updatedAtMs: receivedAtMs,
        };
      }

      this.sendJson(res, 200, { ok: true });
      return;
    }

    if (url === '/api/mt5/candles') {
      const parsed = candlesPayloadSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.sendJson(res, 400, { error: 'Invalid candles payload', issues: parsed.error.issues });
        return;
      }

      const { symbol, timeframe, utcNormalized, utcOffsetSec, candles } = parsed.data;
      if (utcOffsetSec !== undefined) {
        this.detectedUtcOffsetSec = utcOffsetSec;
      }
      const receivedAtMs = Date.now();
      const normalizedCandles = this.normalizeIncomingCandles(
        timeframe,
        candles,
        Boolean(utcNormalized),
        receivedAtMs
      );
      this.activeSymbol = symbol;
      this.mergeCandles(timeframe, normalizedCandles);
      this.sendJson(res, 200, {
        ok: true,
        symbol,
        timeframe,
        stored: this.candlesByTf[timeframe].length,
      });
      return;
    }

    this.sendJson(res, 404, { error: 'Endpoint not found' });
  }

  private normalizeIncomingCandles(
    timeframe: Timeframe,
    candles: Candle[],
    utcNormalized: boolean,
    receivedAtMs: number
  ): Candle[] {
    if (utcNormalized || candles.length === 0) {
      return candles;
    }

    let shiftMs = 0;
    if (this.detectedUtcOffsetSec !== null && this.detectedUtcOffsetSec !== 0) {
      shiftMs = this.detectedUtcOffsetSec * 1000;
    } else {
      const latestCandleTimeMs = Math.max(...candles.map((c) => c.timeMs));
      const tfMs = TIMEFRAME_MS[timeframe];
      // Legacy uncompiled MQL5 pushes server timestamps ahead of UTC (typically GMT+2 / GMT+3)
      if (latestCandleTimeMs > receivedAtMs + 15 * 60_000) {
        const estimatedHours = Math.round((latestCandleTimeMs + tfMs - receivedAtMs) / 3600_000);
        if (estimatedHours >= 1 && estimatedHours <= 5) {
          this.detectedUtcOffsetSec = estimatedHours * 3600;
          shiftMs = this.detectedUtcOffsetSec * 1000;
          logger.info('Auto-normalized legacy MT5 server candle timestamps to UTC', {
            timeframe,
            estimatedHours,
          });
        }
      }
    }

    if (shiftMs === 0) {
      return candles;
    }
    return candles.map((c) => ({
      ...c,
      timeMs: c.timeMs - shiftMs,
    }));
  }

  private mergeCandles(timeframe: Timeframe, incoming: Candle[]): void {
    const map = new Map<number, Candle>();
    for (const c of this.candlesByTf[timeframe]) {
      map.set(c.timeMs, c);
    }
    for (const c of incoming) {
      map.set(c.timeMs, { ...c });
    }
    const sorted = Array.from(map.values()).sort((a, b) => a.timeMs - b.timeMs);
    const maxRetained = timeframe === 'M1' ? 1500 : timeframe === 'M5' ? 600 : 400;
    this.candlesByTf[timeframe] = sorted.slice(Math.max(0, sorted.length - maxRetained));
  }

  private timingSafeEqual(a: string, b: string): boolean {
    const aBuf = Buffer.from(a);
    const bBuf = Buffer.from(b);
    if (aBuf.length !== bBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(aBuf, bBuf);
  }

  private readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new Error('Payload too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}
