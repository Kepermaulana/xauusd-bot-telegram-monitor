import { AppConfig } from '../config/env.js';
import {
  TickMicrostructureAnalyzer,
  TickMicrostructureSnapshot,
} from '../engine/tickMicrostructureAnalyzer.js';
import { FeedHealthMonitor } from '../providers/feedHealthMonitor.js';
import {
  AccountSnapshot,
  Candle,
  IMarketDataProvider,
  MarketTick,
  SymbolSpecification,
  Timeframe,
} from '../providers/IMarketDataProvider.js';
import { createDefaultXauSpecification } from '../providers/symbolResolver.js';
import { getErrorMessage } from '../utils/errors.js';

export interface LiveMonitorSnapshot {
  tick: MarketTick;
  m5: Candle[];
  m15: Candle[];
  h1: Candle[];
  h4: Candle[];
  d1: Candle[];
  account: AccountSnapshot;
  spec: SymbolSpecification;
  equityUsd: number;
}

export interface FullAnalysisSnapshot extends LiveMonitorSnapshot {}

export interface ScalpingSnapshot extends LiveMonitorSnapshot {
  m1: Candle[];
}

/**
 * Centralizes market data fetching, broker contract spec resolution, and feed health tracking.
 * Eliminates duplicate candle/tick orchestration across polling loop and Telegram handlers.
 */
export class MarketSnapshotService {
  private readonly config: AppConfig;
  private readonly provider: IMarketDataProvider;
  private readonly feedMonitor: FeedHealthMonitor;
  private readonly tickAnalyzer: TickMicrostructureAnalyzer;

  constructor(params: {
    config: AppConfig;
    provider: IMarketDataProvider;
    feedMonitor: FeedHealthMonitor;
    tickAnalyzer?: TickMicrostructureAnalyzer;
  }) {
    this.config = params.config;
    this.provider = params.provider;
    this.feedMonitor = params.feedMonitor;
    this.tickAnalyzer = params.tickAnalyzer ?? new TickMicrostructureAnalyzer();
  }

  public getTickMicrostructureSnapshot(
    fallbackSpreadPoints?: number,
    nowMs?: number
  ): TickMicrostructureSnapshot {
    return this.tickAnalyzer.analyze({
      maxSpreadPoints: this.config.maxSpreadPoints,
      fallbackSpreadPoints,
      pointSize: this.getBrokerSpec().pointSize,
      nowMs,
    });
  }

  public getBrokerSpec(): SymbolSpecification {
    const activeSym = this.provider.getActiveSymbol?.() ?? this.config.mt5Symbol;
    return (
      this.provider.getSymbolSpecification?.() ??
      createDefaultXauSpecification(activeSym, this.config.symbolPoint)
    );
  }

  public async fetchTrackedTick(): Promise<MarketTick> {
    const startedAt = Date.now();
    try {
      const tick = await this.provider.getTick();
      const spec = this.getBrokerSpec();
      this.tickAnalyzer.recordTick(tick, spec.pointSize);
      this.feedMonitor.recordTick({
        timestampMs: tick.timestampMs,
        symbol: tick.symbol,
        spec,
        latencyMs: Date.now() - startedAt,
      });
      return tick;
    } catch (error) {
      this.feedMonitor.recordFailure(getErrorMessage(error));
      throw error;
    }
  }

  public async fetchLiveMonitorSnapshot(): Promise<LiveMonitorSnapshot> {
    const [tick, m5, m15, h1, h4, d1, account] = await Promise.all([
      this.fetchTrackedTick(),
      this.provider.getCandles('M5', 120).catch(() => []),
      this.provider.getCandles('M15', 220),
      this.provider.getCandles('H1', 220),
      this.provider.getCandles('H4', 220),
      this.provider.getCandles('D1', 30).catch(() => []),
      this.provider.getAccountInfo(),
    ]);
    const spec = this.getBrokerSpec();
    const equityUsd = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
    return { tick, m5, m15, h1, h4, d1, account, spec, equityUsd };
  }

  public async fetchFullAnalysisSnapshot(tickOverride?: MarketTick): Promise<FullAnalysisSnapshot> {
    const [tick, d1, h4, h1, m15, m5, account] = await Promise.all([
      tickOverride ? Promise.resolve(tickOverride) : this.fetchTrackedTick(),
      this.provider.getCandles('D1', 120),
      this.provider.getCandles('H4', 240),
      this.provider.getCandles('H1', 240),
      this.provider.getCandles('M15', 240),
      this.provider.getCandles('M5', 160).catch(() => []),
      this.provider.getAccountInfo(),
    ]);
    const spec = this.getBrokerSpec();
    const equityUsd = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
    return { tick, d1, h4, h1, m15, m5, account, spec, equityUsd };
  }

  public async fetchScalpingSnapshot(tickOverride?: MarketTick): Promise<ScalpingSnapshot> {
    const [tick, m1, m5, m15, h1, h4, d1, account] = await Promise.all([
      tickOverride ? Promise.resolve(tickOverride) : this.fetchTrackedTick(),
      this.provider.getCandles('M1', 120).catch(() => []),
      this.provider.getCandles('M5', 160),
      this.provider.getCandles('M15', 220),
      this.provider.getCandles('H1', 220),
      this.provider.getCandles('H4', 120).catch(() => []),
      this.provider.getCandles('D1', 30).catch(() => []),
      this.provider.getAccountInfo(),
    ]);
    const spec = this.getBrokerSpec();
    const equityUsd = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
    return { tick, m1, m5, m15, h1, h4, d1, account, spec, equityUsd };
  }

  public async fetchPriceSnapshot(): Promise<{
    tick: MarketTick;
    m15: Candle[];
    h1: Candle[];
    h4: Candle[];
    d1: Candle[];
    tickMicrostructure: TickMicrostructureSnapshot;
  }> {
    const [tick, m15, h1, h4, d1] = await Promise.all([
      this.fetchTrackedTick(),
      this.provider.getCandles('M15', 220),
      this.provider.getCandles('H1', 220),
      this.provider.getCandles('H4', 220),
      this.provider.getCandles('D1', 30).catch(() => []),
    ]);
    return {
      tick,
      m15,
      h1,
      h4,
      d1,
      tickMicrostructure: this.getTickMicrostructureSnapshot(tick.spreadPoints, tick.timestampMs),
    };
  }

  public async fetchChartSnapshot(timeframe: Timeframe): Promise<{
    tick: MarketTick;
    candles: Candle[];
    spec: SymbolSpecification;
  }> {
    const [tick, candles] = await Promise.all([
      this.fetchTrackedTick(),
      this.provider.getCandles(timeframe, 240),
    ]);
    return { tick, candles, spec: this.getBrokerSpec() };
  }
}
