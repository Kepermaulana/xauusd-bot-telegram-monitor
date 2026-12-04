import {
  AccountSnapshot,
  Candle,
  IMarketDataProvider,
  MarketTick,
  SymbolSpecification,
  TIMEFRAME_MS,
  Timeframe,
  calculateSpreadPoints,
  roundPrice,
} from './IMarketDataProvider.js';
import { createDefaultXauSpecification } from './symbolResolver.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('MockProvider');

export interface MockProviderOptions {
  symbol: string;
  pointSize: number;
  defaultEquityUsd: number;
  initialPrice?: number;
}

/**
 * Realistic in-memory XAU/USD market data generator for instant testing without MT5 credentials.
 */
export class MockMarketDataProvider implements IMarketDataProvider {
  public readonly name = 'mock';
  private readonly symbol: string;
  private readonly pointSize: number;
  private readonly defaultEquityUsd: number;
  private connected = false;
  private currentBid: number;
  private dailyOpen: number;
  private candlesByTf: Record<Timeframe, Candle[]> = {
    M1: [],
    M5: [],
    M15: [],
    H1: [],
    H4: [],
    D1: [],
  };

  constructor(options: MockProviderOptions) {
    this.symbol = options.symbol;
    this.pointSize = options.pointSize;
    this.defaultEquityUsd = options.defaultEquityUsd;
    this.currentBid = options.initialPrice ?? 2652.4;
    this.dailyOpen = 2644.8;
    this.seedCandles();
  }

  public async connect(): Promise<void> {
    this.connected = true;
    logger.info(`Mock market data provider aktif untuk ${this.symbol} (Read-Only Simulation)`);
  }

  public async disconnect(): Promise<void> {
    this.connected = false;
    logger.info('Mock market data provider dihentikan');
  }

  public isHealthy(): boolean {
    return this.connected;
  }

  public getActiveSymbol(): string {
    return this.symbol;
  }

  public getSymbolSpecification(): SymbolSpecification {
    return createDefaultXauSpecification(this.symbol, this.pointSize);
  }

  public async getTick(): Promise<MarketTick> {
    this.advanceMarketTick();
    const spreadUsd = 0.22 + (Math.sin(Date.now() / 7000) + 1) * 0.04;
    const bid = roundPrice(this.currentBid);
    const ask = roundPrice(bid + spreadUsd);
    const spreadPoints = calculateSpreadPoints(bid, ask, this.pointSize);
    const dailyChangePercent = roundPrice(((bid - this.dailyOpen) / this.dailyOpen) * 100, 2);

    return {
      symbol: this.symbol,
      bid,
      ask,
      spreadPoints,
      timestampMs: Date.now(),
      dailyOpen: this.dailyOpen,
      dailyChangePercent,
    };
  }

  public async getCandles(timeframe: Timeframe, count: number): Promise<Candle[]> {
    this.syncLatestBar(timeframe);
    const list = this.candlesByTf[timeframe];
    return list.slice(Math.max(0, list.length - count)).map((c) => ({ ...c }));
  }

  public async getAccountInfo(): Promise<AccountSnapshot> {
    return {
      balance: this.defaultEquityUsd,
      equity: this.defaultEquityUsd,
      currency: 'USD',
      leverage: 500,
      server: 'Mock-Simulation',
      broker: 'Simulation',
      accountType: 'SIMULATION',
      investorMode: true,
      isReadOnly: true,
      updatedAtMs: Date.now(),
    };
  }

  /**
   * Generates deterministic yet realistic multi-timeframe candles aligned to UTC bars.
   */
  private seedCandles(): void {
    const nowMs = Date.now();
    const timeframes: Timeframe[] = ['D1', 'H4', 'H1', 'M15', 'M5', 'M1'];

    for (const tf of timeframes) {
      const tfMs = TIMEFRAME_MS[tf];
      const barCount = tf === 'D1' ? 120 : tf === 'M1' ? 400 : 260;
      const latestBarStart = Math.floor(nowMs / tfMs) * tfMs;
      const candles: Candle[] = [];

      let price =
        this.currentBid -
        (tf === 'D1' ? 85 : tf === 'H4' ? 38 : tf === 'H1' ? 18 : tf === 'M15' ? 8 : tf === 'M5' ? 4 : 2);
      const volatility =
        tf === 'D1' ? 12.0 : tf === 'H4' ? 5.2 : tf === 'H1' ? 2.8 : tf === 'M15' ? 1.4 : tf === 'M5' ? 0.8 : 0.4;

      for (let i = barCount - 1; i >= 0; i--) {
        const timeMs = latestBarStart - i * tfMs;
        // Mild bullish macro drift + wave oscillation
        const wave = Math.sin(i * 0.45) * (volatility * 0.65) + Math.cos(i * 0.17) * (volatility * 0.35);
        const drift =
          0.06 *
          (tf === 'D1' ? 6.0 : tf === 'H4' ? 2.2 : tf === 'H1' ? 1.0 : tf === 'M15' ? 0.45 : tf === 'M5' ? 0.2 : 0.08);
        const open = roundPrice(price);
        const close = roundPrice(open + drift + wave * 0.45);
        const wickUp = Math.abs(Math.sin(i * 1.3)) * volatility * 0.7;
        const wickDown = Math.abs(Math.cos(i * 1.7)) * volatility * 0.7;
        const high = roundPrice(Math.max(open, close) + wickUp);
        const low = roundPrice(Math.min(open, close) - wickDown);

        candles.push({
          timeMs,
          open,
          high,
          low,
          close,
          volume: Math.round(450 + Math.abs(Math.sin(i)) * 900),
        });
        price = close;
      }

      this.candlesByTf[tf] = candles;
    }

    const lastM15 = this.candlesByTf.M15[this.candlesByTf.M15.length - 1];
    if (lastM15) {
      this.currentBid = lastM15.close;
    }
  }

  private advanceMarketTick(): void {
    const delta = (Math.random() - 0.495) * 0.65;
    this.currentBid = roundPrice(Math.max(1800, this.currentBid + delta));
    for (const tf of ['M1', 'M5', 'M15', 'H1', 'H4', 'D1'] as Timeframe[]) {
      this.syncLatestBar(tf);
    }
  }

  private syncLatestBar(timeframe: Timeframe): void {
    const tfMs = TIMEFRAME_MS[timeframe];
    const currentBarStart = Math.floor(Date.now() / tfMs) * tfMs;
    const list = this.candlesByTf[timeframe];
    const last = list[list.length - 1];

    if (!last) {
      return;
    }

    if (currentBarStart > last.timeMs) {
      list.push({
        timeMs: currentBarStart,
        open: last.close,
        high: Math.max(last.close, this.currentBid),
        low: Math.min(last.close, this.currentBid),
        close: this.currentBid,
        volume: 120,
      });
      if (list.length > 320) {
        list.shift();
      }
    } else {
      last.close = this.currentBid;
      last.high = Math.max(last.high, this.currentBid);
      last.low = Math.min(last.low, this.currentBid);
      last.volume += 5;
    }
  }
}
