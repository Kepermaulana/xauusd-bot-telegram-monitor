import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  MarketTick,
  normalizeSpreadToStandardPoints,
  roundPrice,
  STANDARD_XAU_POINT_SIZE,
} from '../providers/IMarketDataProvider.js';
import { SignalSide } from './TradeSignal.js';

export interface TickSample {
  timestampMs: number;
  midPrice: number;
  spreadPoints: number;
  pointSize?: number;
}

export interface TickMicrostructureSnapshot {
  sampleCount: number;
  ticksLast60s: number;
  ticksPerMinute60s: number;
  baselineTicksPerMinute: number;
  velocityRatio: number;
  velocityLabel: 'Aktif' | 'Normal' | 'Sepi';
  netTickPressure: number;
  pressureLabel: 'Bullish' | 'Bearish' | 'Netral';
  currentSpreadPoints: number;
  medianSpreadPoints: number;
  isSpreadAnomaly: boolean;
  spreadAnomalyReason: string | null;
}

export interface TickDirectionCheck {
  confirmed: boolean;
  opposed: boolean;
  bonusPoints: number;
  reason: string | null;
}

function computeMedian(values: number[]): number {
  if (values.length === 0) {
    return 0;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Fixed-size ring buffer (max 300 ticks) tracking live tick velocity,
 * directional tick pressure, and dynamic spread anomalies without unbounded memory growth.
 */
export class TickMicrostructureAnalyzer {
  private readonly capacity: number;
  private readonly buffer: (TickSample | undefined)[];
  private writeIndex = 0;
  private count = 0;

  constructor(capacity: number = STRATEGY_CONFIG.tickMicrostructure.maxBufferSize) {
    this.capacity = Math.max(10, capacity);
    this.buffer = new Array<TickSample | undefined>(this.capacity);
  }

  public getBufferSize(): number {
    return this.count;
  }

  public getCapacity(): number {
    return this.capacity;
  }

  public clear(): void {
    this.buffer.fill(undefined);
    this.writeIndex = 0;
    this.count = 0;
  }

  public recordTick(
    tick: Pick<MarketTick, 'bid' | 'ask' | 'spreadPoints' | 'timestampMs'>,
    pointSize?: number
  ): void {
    const sample: TickSample = {
      timestampMs: tick.timestampMs,
      midPrice: (tick.bid + tick.ask) / 2,
      spreadPoints: tick.spreadPoints,
      pointSize,
    };
    this.buffer[this.writeIndex] = sample;
    this.writeIndex = (this.writeIndex + 1) % this.capacity;
    if (this.count < this.capacity) {
      this.count++;
    }
  }

  private getOrderedSamples(): TickSample[] {
    if (this.count === 0) {
      return [];
    }
    const result: TickSample[] = [];
    const startIdx = this.count < this.capacity ? 0 : this.writeIndex;
    for (let i = 0; i < this.count; i++) {
      const item = this.buffer[(startIdx + i) % this.capacity];
      if (item) {
        result.push(item);
      }
    }
    result.sort((a, b) => a.timestampMs - b.timestampMs);
    return result;
  }

  public analyze(params: {
    maxSpreadPoints: number;
    fallbackSpreadPoints?: number;
    pointSize?: number;
    nowMs?: number;
  }): TickMicrostructureSnapshot {
    const ordered = this.getOrderedSamples();
    const latest = ordered[ordered.length - 1];
    const nowMs = params.nowMs ?? latest?.timestampMs ?? Date.now();
    const defaultPointSize = params.pointSize ?? STANDARD_XAU_POINT_SIZE;

    const baselineCutoff = nowMs - STRATEGY_CONFIG.tickMicrostructure.baselineWindowMs;
    const recentCutoff = nowMs - STRATEGY_CONFIG.tickMicrostructure.recentWindowMs;

    const baselineSamples = ordered.filter(
      (s) => s.timestampMs >= baselineCutoff && s.timestampMs <= nowMs
    );
    const recent60s = baselineSamples.filter((s) => s.timestampMs >= recentCutoff);

    const ticksLast60s = recent60s.length;
    const ticksPerMinute60s = ticksLast60s;

    let baselineTicksPerMinute = 0;
    let freqVelocityRatio = 1;
    let priceDisplacementRatio = 1;
    if (baselineSamples.length >= 2) {
      const oldestMs = baselineSamples[0].timestampMs;
      const spanMinutes = Math.max(1, Math.min(15, (nowMs - oldestMs) / 60_000));
      baselineTicksPerMinute = roundPrice(baselineSamples.length / spanMinutes, 2);
      if (baselineTicksPerMinute > 0) {
        freqVelocityRatio = roundPrice(ticksPerMinute60s / baselineTicksPerMinute, 2);
      }

      // Compute price displacement speed ($/min) so periodic 5s polling still detects breakout impulses
      if (baselineSamples.length >= 4 && recent60s.length >= 2) {
        let baselinePathUsd = 0;
        for (let i = 1; i < baselineSamples.length; i++) {
          baselinePathUsd += Math.abs(
            baselineSamples[i].midPrice - baselineSamples[i - 1].midPrice
          );
        }
        let recentPathUsd = 0;
        for (let i = 1; i < recent60s.length; i++) {
          recentPathUsd += Math.abs(recent60s[i].midPrice - recent60s[i - 1].midPrice);
        }
        const recentSpanMinutes = Math.max(
          1,
          (recent60s[recent60s.length - 1].timestampMs - recent60s[0].timestampMs) / 60_000
        );
        const recentRateUsdPerMin = recentPathUsd / recentSpanMinutes;
        const baselineRateUsdPerMin = baselinePathUsd / spanMinutes;
        if (recentPathUsd >= 0.25 && baselineRateUsdPerMin > 0.05) {
          priceDisplacementRatio = roundPrice(recentRateUsdPerMin / baselineRateUsdPerMin, 2);
        }
      }
    }
    const velocityRatio = Math.max(freqVelocityRatio, priceDisplacementRatio);

    const velocityLabel: 'Aktif' | 'Normal' | 'Sepi' =
      velocityRatio >= STRATEGY_CONFIG.tickMicrostructure.activeVelocityRatio
        ? 'Aktif'
        : velocityRatio <= 0.6 && baselineSamples.length >= 5
          ? 'Sepi'
          : 'Normal';

    let upTicks = 0;
    let downTicks = 0;
    for (let i = 1; i < recent60s.length; i++) {
      const diff = recent60s[i].midPrice - recent60s[i - 1].midPrice;
      if (diff > 1e-9) {
        upTicks++;
      } else if (diff < -1e-9) {
        downTicks++;
      }
    }
    const netTickPressure =
      recent60s.length >= 2
        ? roundPrice(
            Math.max(-1, Math.min(1, (upTicks - downTicks) / recent60s.length)),
            2
          )
        : 0;

    const pressureLabel: 'Bullish' | 'Bearish' | 'Netral' =
      netTickPressure > STRATEGY_CONFIG.tickMicrostructure.bullishPressureThreshold
        ? 'Bullish'
        : netTickPressure < STRATEGY_CONFIG.tickMicrostructure.bearishPressureThreshold
          ? 'Bearish'
          : 'Netral';

    const currentSpreadPoints = normalizeSpreadToStandardPoints(
      latest?.spreadPoints ?? params.fallbackSpreadPoints ?? 0,
      latest?.pointSize ?? defaultPointSize
    );
    const medianSpreadPoints = roundPrice(
      computeMedian(
        baselineSamples.map((s) =>
          normalizeSpreadToStandardPoints(s.spreadPoints, s.pointSize ?? defaultPointSize)
        )
      ),
      1
    );

    const exceedsMax = currentSpreadPoints > params.maxSpreadPoints;
    const dynamicLimit = roundPrice(
      medianSpreadPoints * STRATEGY_CONFIG.tickMicrostructure.spreadAnomalyMedianMultiplier,
      1
    );
    const exceedsDynamic =
      baselineSamples.length >= STRATEGY_CONFIG.tickMicrostructure.minSamplesForSpreadAnomaly &&
      medianSpreadPoints > 0 &&
      currentSpreadPoints > dynamicLimit;

    const isSpreadAnomaly = exceedsMax || exceedsDynamic;
    let spreadAnomalyReason: string | null = null;
    if (exceedsMax) {
      spreadAnomalyReason = `SPREAD_ANOMALY: Spread ${currentSpreadPoints} > batas ${params.maxSpreadPoints} pts`;
    } else if (exceedsDynamic) {
      spreadAnomalyReason = `SPREAD_ANOMALY: Spread ${currentSpreadPoints} pts > 1.8x median (${medianSpreadPoints} pts)`;
    }

    return {
      sampleCount: baselineSamples.length,
      ticksLast60s,
      ticksPerMinute60s,
      baselineTicksPerMinute,
      velocityRatio,
      velocityLabel,
      netTickPressure,
      pressureLabel,
      currentSpreadPoints,
      medianSpreadPoints,
      isSpreadAnomaly,
      spreadAnomalyReason,
    };
  }

  public evaluateDirection(
    side: SignalSide,
    snapshot: TickMicrostructureSnapshot
  ): TickDirectionCheck {
    const cfg = STRATEGY_CONFIG.tickMicrostructure;
    if (snapshot.sampleCount < 3) {
      return { confirmed: false, opposed: false, bonusPoints: 0, reason: null };
    }

    const aligned =
      side === 'BUY'
        ? snapshot.netTickPressure > cfg.bullishPressureThreshold
        : snapshot.netTickPressure < cfg.bearishPressureThreshold;
    const confirmed = snapshot.velocityRatio >= cfg.activeVelocityRatio && aligned;

    const opposed =
      side === 'BUY'
        ? snapshot.netTickPressure < -cfg.opposingPressureThreshold
        : snapshot.netTickPressure > cfg.opposingPressureThreshold;

    if (opposed) {
      return {
        confirmed: false,
        opposed: true,
        bonusPoints: 0,
        reason: `Tick Pressure (${snapshot.netTickPressure.toFixed(2)}) berlawanan tajam dengan arah ${side}`,
      };
    }

    if (confirmed) {
      return {
        confirmed: true,
        opposed: false,
        bonusPoints: cfg.microConfirmationBonusPoints,
        reason: `Micro-konfirmasi ${side} (Velocity ${snapshot.velocityRatio.toFixed(2)}x, Pressure ${snapshot.netTickPressure >= 0 ? '+' : ''}${snapshot.netTickPressure.toFixed(2)})`,
      };
    }

    return { confirmed: false, opposed: false, bonusPoints: 0, reason: null };
  }
}
