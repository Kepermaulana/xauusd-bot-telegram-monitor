import { z } from 'zod';
import { DataProviderType } from '../config/env.js';
import { calculateEMA, getLatestDefined } from '../indicators/technical.js';
import { Candle, IMarketDataProvider, roundPrice } from './IMarketDataProvider.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { formatWibTimestamp } from '../utils/time.js';

const logger = createLogger('DxyProvider');

const yahooDxyResponseSchema = z.object({
  chart: z
    .object({
      result: z
        .array(
          z.object({
            indicators: z
              .object({
                quote: z
                  .array(
                    z.object({
                      close: z.array(z.number().nullable()).optional(),
                    })
                  )
                  .optional(),
              })
              .optional(),
          })
        )
        .optional(),
    })
    .optional(),
});

export type DxyTrend = 'STRENGTHENING' | 'WEAKENING' | 'NEUTRAL';

export interface DxySnapshot {
  trend: DxyTrend;
  price: number | null;
  changePercent: number | null;
  source: 'mt5' | 'yahoo' | 'mock' | 'fallback';
  updatedAtWib: string;
}

export interface DxyProviderOptions {
  marketProvider?: IMarketDataProvider;
  dataProviderType: DataProviderType;
  cacheTtlMs?: number;
  timeoutMs?: number;
  yahooUrl?: string;
}

export function classifyDxySeries(closes: number[]): {
  trend: DxyTrend;
  price: number | null;
  changePercent: number | null;
} {
  if (closes.length < 4) {
    return { trend: 'NEUTRAL', price: closes[closes.length - 1] ?? null, changePercent: null };
  }

  const latest = closes[closes.length - 1];
  const refIdx = Math.max(0, closes.length - 12);
  const refPrice = closes[refIdx];
  const changePercent = refPrice > 0 ? roundPrice(((latest - refPrice) / refPrice) * 100, 2) : 0;
  const ema20 = getLatestDefined(calculateEMA(closes, Math.min(20, closes.length))) ?? latest;

  let trend: DxyTrend = 'NEUTRAL';
  if (changePercent >= 0.12 && latest >= ema20) {
    trend = 'STRENGTHENING';
  } else if (changePercent <= -0.12 && latest <= ema20) {
    trend = 'WEAKENING';
  }

  return {
    trend,
    price: roundPrice(latest, 2),
    changePercent,
  };
}

export class DxyProvider {
  private readonly marketProvider?: IMarketDataProvider;
  private readonly dataProviderType: DataProviderType;
  private readonly cacheTtlMs: number;
  private readonly timeoutMs: number;
  private readonly yahooUrl: string;
  private cached: { value: DxySnapshot; expiresAtMs: number } | null = null;

  constructor(options: DxyProviderOptions) {
    this.marketProvider = options.marketProvider;
    this.dataProviderType = options.dataProviderType;
    this.cacheTtlMs = options.cacheTtlMs ?? 15 * 60 * 1000;
    this.timeoutMs = options.timeoutMs ?? 4500;
    this.yahooUrl =
      options.yahooUrl ??
      'https://query1.finance.yahoo.com/v8/finance/chart/DX-Y.NYB?interval=1h&range=5d';
  }

  public async getDxySnapshot(): Promise<DxySnapshot> {
    const nowMs = Date.now();
    if (this.cached && nowMs < this.cached.expiresAtMs) {
      return this.cached.value;
    }

    if (this.dataProviderType === 'mock') {
      const mockSnapshot: DxySnapshot = {
        trend: 'WEAKENING',
        price: 103.85,
        changePercent: -0.24,
        source: 'mock',
        updatedAtWib: formatWibTimestamp(nowMs),
      };
      this.cached = { value: mockSnapshot, expiresAtMs: nowMs + this.cacheTtlMs };
      return mockSnapshot;
    }

    // Try MT5 external symbol DXY / USDX first if supported
    if (this.marketProvider?.getExternalCandles) {
      for (const sym of ['DXY', 'USDX']) {
        try {
          const candles: Candle[] = await this.marketProvider.getExternalCandles(sym, 'H1', 30);
          if (candles.length >= 6) {
            const parsed = classifyDxySeries(candles.map((c) => c.close));
            const snap: DxySnapshot = {
              ...parsed,
              source: 'mt5',
              updatedAtWib: formatWibTimestamp(nowMs),
            };
            this.cached = { value: snap, expiresAtMs: nowMs + this.cacheTtlMs };
            return snap;
          }
        } catch {
          // Broker may not carry DXY symbol; continue to Yahoo fallback
        }
      }
    }

    // Fallback to Yahoo Finance DX-Y.NYB with timeout & graceful fallback
    try {
      const res = await fetch(this.yahooUrl, {
        headers: { 'User-Agent': 'xauusd-telegram-monitor/1.0' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const rawJson: unknown = await res.json();
      const json = yahooDxyResponseSchema.parse(rawJson);
      const rawCloses = json.chart?.result?.[0]?.indicators?.quote?.[0]?.close ?? [];
      const closes = rawCloses.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      if (closes.length >= 6) {
        const parsed = classifyDxySeries(closes);
        const snap: DxySnapshot = {
          ...parsed,
          source: 'yahoo',
          updatedAtWib: formatWibTimestamp(nowMs),
        };
        this.cached = { value: snap, expiresAtMs: nowMs + this.cacheTtlMs };
        return snap;
      }
    } catch (error) {
      logger.warn('Gagal mengambil data DXY dari Yahoo Finance, memakai fallback netral', {
        error: getErrorMessage(error),
      });
    }

    const fallback: DxySnapshot = this.cached?.value ?? {
      trend: 'NEUTRAL',
      price: null,
      changePercent: null,
      source: 'fallback',
      updatedAtWib: formatWibTimestamp(nowMs),
    };
    this.cached = { value: fallback, expiresAtMs: nowMs + 2 * 60 * 1000 };
    return fallback;
  }
}
