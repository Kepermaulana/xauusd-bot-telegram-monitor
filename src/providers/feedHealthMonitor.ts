import { DataProviderType } from '../config/env.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp } from '../utils/time.js';
import { SymbolSpecification } from './IMarketDataProvider.js';

export type FeedSource = 'METAAPI_LIVE' | 'MT5_BRIDGE_LIVE' | 'CTRADER_LIVE' | 'DERIV_LIVE' | 'MOCK';

export type FeedStatus =
  | 'INITIALIZING'
  | 'HEALTHY'
  | 'STALE_DISCONNECTED'
  | 'MARKET_CLOSED';

export interface FeedHealthSnapshot {
  source: FeedSource;
  providerName: string;
  status: FeedStatus;
  symbol: string;
  contractSize: number;
  minVolume: number;
  lastTickAtMs: number | null;
  lastTickWib: string | null;
  ageSeconds: number | null;
  lastLatencyMs: number | null;
  marketClosed: boolean;
  signalBlocked: boolean;
  blockReason: string | null;
  lastError: string | null;
}

export interface FeedHealthEvaluation extends FeedHealthSnapshot {
  shouldSendStaleAlert: boolean;
  shouldSendRecoveredAlert: boolean;
}

export interface FeedHealthMonitorOptions {
  providerName: DataProviderType | string;
  symbol: string;
  staleSeconds?: number;
  alertCooldownMinutes?: number;
  contractSize?: number;
  minVolume?: number;
  startedAtMs?: number;
  stateStore?: SqliteStateStore;
}

interface PersistedFeedHealthState {
  lastTickAtMs: number | null;
  wasStale: boolean;
  lastStaleAlertAtMs: number | null;
}

const FEED_HEALTH_KEY = 'feed_health';

const WEEKEND_TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jakarta',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function mapProviderToFeedSource(providerName: string): FeedSource {
  if (providerName === 'metaapi') {
    return 'METAAPI_LIVE';
  }
  if (providerName === 'mt5_bridge') {
    return 'MT5_BRIDGE_LIVE';
  }
  if (providerName === 'ctrader') {
    return 'CTRADER_LIVE';
  }
  if (providerName === 'deriv') {
    return 'DERIV_LIVE';
  }
  return 'MOCK';
}

export function formatFeedSourceLabel(source: FeedSource): string {
  switch (source) {
    case 'METAAPI_LIVE':
      return 'LIVE FBS (MetaApi)';
    case 'MT5_BRIDGE_LIVE':
      return 'LIVE FBS (MT5 Bridge)';
    case 'CTRADER_LIVE':
      return 'LIVE cTrader Open API';
    case 'DERIV_LIVE':
      return 'LIVE Deriv Feed (Read-Only)';
    case 'MOCK':
      return 'MODE SIMULASI (MOCK)';
  }
}

/**
 * Returns true during XAU/USD weekend market closure: Saturday 04:00 WIB -> Monday 05:00 WIB.
 */
export function isGoldMarketClosedWib(nowMs: number = Date.now()): boolean {
  const parts = WEEKEND_TIME_FORMATTER.formatToParts(new Date(nowMs));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const weekday = map.get('weekday') ?? '';
  const hourRaw = Number(map.get('hour') ?? '0');
  const hour = hourRaw === 24 ? 0 : hourRaw;

  if (weekday === 'Sat' && hour >= 4) {
    return true;
  }
  if (weekday === 'Sun') {
    return true;
  }
  if (weekday === 'Mon' && hour < 5) {
    return true;
  }
  return false;
}

/**
 * Tracks real-time feed freshness, blocks signals on stale prices (> FEED_STALE_SECONDS),
 * respects weekend gold market hours (WIB), and throttles disconnect/recovery Telegram alerts.
 */
export class FeedHealthMonitor {
  private readonly providerName: string;
  private readonly activeSource: FeedSource;
  private readonly staleThresholdMs: number;
  private readonly alertCooldownMs: number;
  private readonly startedAtMs: number;
  private readonly stateStore?: SqliteStateStore;

  private activeSymbol: string;
  private contractSize: number;
  private minVolume: number;
  private lastTickAtMs: number | null = null;
  private lastLatencyMs: number | null = null;
  private lastError: string | null = null;
  private wasStale = false;
  private lastStaleAlertAtMs: number | null = null;

  constructor(options: FeedHealthMonitorOptions) {
    this.providerName = options.providerName;
    this.activeSource = mapProviderToFeedSource(options.providerName);
    this.activeSymbol = options.symbol;
    this.staleThresholdMs = (options.staleSeconds ?? 60) * 1000;
    this.alertCooldownMs = (options.alertCooldownMinutes ?? 15) * 60 * 1000;
    this.contractSize = options.contractSize ?? 100;
    this.minVolume = options.minVolume ?? 0.01;
    this.startedAtMs = options.startedAtMs ?? Date.now();
    this.stateStore = options.stateStore;

    const saved = this.stateStore?.getJson<PersistedFeedHealthState>(FEED_HEALTH_KEY);
    if (saved) {
      this.lastTickAtMs = typeof saved.lastTickAtMs === 'number' ? saved.lastTickAtMs : null;
      this.wasStale = Boolean(saved.wasStale);
      this.lastStaleAlertAtMs =
        typeof saved.lastStaleAlertAtMs === 'number' ? saved.lastStaleAlertAtMs : null;
    }
  }

  private persistState(): void {
    this.stateStore?.setJson<PersistedFeedHealthState>(FEED_HEALTH_KEY, {
      lastTickAtMs: this.lastTickAtMs,
      wasStale: this.wasStale,
      lastStaleAlertAtMs: this.lastStaleAlertAtMs,
    });
  }

  public recordTick(params: {
    timestampMs: number;
    symbol?: string;
    spec?: SymbolSpecification;
    latencyMs?: number;
  }): void {
    this.lastTickAtMs = params.timestampMs;
    if (params.symbol) {
      this.activeSymbol = params.symbol;
    }
    if (params.spec) {
      this.activeSymbol = params.spec.symbol;
      this.contractSize = params.spec.contractSize;
      this.minVolume = params.spec.minVolume;
    }
    if (params.latencyMs !== undefined) {
      this.lastLatencyMs = Math.max(0, Math.round(params.latencyMs));
    }
    this.lastError = null;
    this.persistState();
  }

  public recordFailure(errorMessage: string): void {
    this.lastError = errorMessage;
  }

  public updateMetadata(params: {
    symbol?: string;
    spec?: SymbolSpecification;
  }): void {
    if (params.symbol) {
      this.activeSymbol = params.symbol;
    }
    if (params.spec) {
      this.activeSymbol = params.spec.symbol;
      this.contractSize = params.spec.contractSize;
      this.minVolume = params.spec.minVolume;
    }
  }

  public getSnapshot(nowMs: number = Date.now()): FeedHealthSnapshot {
    const marketClosed = isGoldMarketClosedWib(nowMs);
    const ageMs = this.lastTickAtMs !== null ? Math.max(0, nowMs - this.lastTickAtMs) : null;
    const ageSeconds = ageMs !== null ? Math.floor(ageMs / 1000) : null;
    const lastTickWib =
      this.lastTickAtMs !== null ? formatWibTimestamp(this.lastTickAtMs) : null;

    let status: FeedStatus;
    let signalBlocked = false;
    let blockReason: string | null = null;

    if (marketClosed) {
      status = 'MARKET_CLOSED';
      signalBlocked = true;
      blockReason = 'Pasar XAU/USD tutup akhir pekan (Sabtu 04:00 WIB - Senin 05:00 WIB)';
    } else if (this.lastTickAtMs === null) {
      const bootElapsed = Math.max(0, nowMs - this.startedAtMs);
      if (bootElapsed > this.staleThresholdMs) {
        status = 'STALE_DISCONNECTED';
        signalBlocked = true;
        blockReason = `Belum ada tick harga masuk sejak ${Math.floor(bootElapsed / 1000)} detik lalu`;
      } else {
        status = 'INITIALIZING';
        signalBlocked = true;
        blockReason = 'Menunggu tick harga pertama dari provider';
      }
    } else if (ageMs !== null && ageMs > this.staleThresholdMs) {
      status = 'STALE_DISCONNECTED';
      signalBlocked = true;
      blockReason = `Harga basi / feed terputus (${ageSeconds} detik tanpa tick baru > batas ${Math.floor(this.staleThresholdMs / 1000)} detik)`;
    } else {
      status = 'HEALTHY';
    }

    return {
      source: this.activeSource,
      providerName: this.providerName,
      status,
      symbol: this.activeSymbol,
      contractSize: this.contractSize,
      minVolume: this.minVolume,
      lastTickAtMs: this.lastTickAtMs,
      lastTickWib,
      ageSeconds,
      lastLatencyMs: this.lastLatencyMs,
      marketClosed,
      signalBlocked,
      blockReason,
      lastError: this.lastError,
    };
  }

  /**
   * Evaluates feed health and emits one-shot transition flags for Telegram disconnect/recovery alerts.
   */
  public evaluate(nowMs: number = Date.now()): FeedHealthEvaluation {
    const snapshot = this.getSnapshot(nowMs);
    let shouldSendStaleAlert = false;
    let shouldSendRecoveredAlert = false;

    if (snapshot.status === 'STALE_DISCONNECTED') {
      const prevWasStale = this.wasStale;
      this.wasStale = true;
      if (
        this.lastStaleAlertAtMs === null ||
        nowMs - this.lastStaleAlertAtMs >= this.alertCooldownMs
      ) {
        this.lastStaleAlertAtMs = nowMs;
        shouldSendStaleAlert = true;
      }
      if (!prevWasStale || shouldSendStaleAlert) {
        this.persistState();
      }
    } else if (snapshot.status === 'HEALTHY' && this.wasStale) {
      this.wasStale = false;
      shouldSendRecoveredAlert = true;
      this.persistState();
    } else if (snapshot.status === 'MARKET_CLOSED') {
      // Do not keep stale alarm latched over scheduled weekend closure
      if (this.wasStale) {
        this.wasStale = false;
        this.persistState();
      }
    }

    return {
      ...snapshot,
      shouldSendStaleAlert,
      shouldSendRecoveredAlert,
    };
  }
}
