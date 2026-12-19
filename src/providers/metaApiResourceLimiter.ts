import { ProviderResourceUsage } from './IMarketDataProvider.js';

export type MetaApiLimitScope = 'COOLDOWN_429' | 'PER_MINUTE' | 'PER_HOUR' | 'PER_DAY';

export class MetaApiRateLimitExceededError extends Error {
  public readonly scope: MetaApiLimitScope;
  public readonly retryAfterMs: number;

  constructor(scope: MetaApiLimitScope, retryAfterMs: number, message: string) {
    super(message);
    this.name = 'MetaApiRateLimitExceededError';
    this.scope = scope;
    this.retryAfterMs = Math.max(1000, Math.round(retryAfterMs));
  }
}

export interface MetaApiResourceLimiterOptions {
  maxRestCallsPerMinute?: number;
  maxRestCallsPerHour?: number;
  maxRestCallsPerDay?: number;
  minRequestGapMs?: number;
  default429CooldownMs?: number;
  max429CooldownMs?: number;
  nowFn?: () => number;
  sleepFn?: (ms: number) => Promise<void>;
}

interface MetaApiLikeError {
  name?: string;
  status?: number;
  code?: string;
  message?: string;
  metadata?: {
    recommendedRetryTime?: Date | string | number;
    periodInMinutes?: number;
    requestsPerPeriodAllowed?: number;
  };
}

export function isMetaApiRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as MetaApiLikeError;
  if (err.status === 429 || err.name === 'TooManyRequestsError') {
    return true;
  }
  const msg = typeof err.message === 'string' ? err.message : '';
  return /\b429\b|too\s*many\s*requests/i.test(msg);
}

export function extractRetryAfterMs(
  error: unknown,
  nowMs: number,
  defaultCooldownMs = 30_000,
  maxCooldownMs = 15 * 60_000
): number {
  if (error && typeof error === 'object') {
    const err = error as MetaApiLikeError;
    const rawRetry = err.metadata?.recommendedRetryTime;
    if (rawRetry !== undefined && rawRetry !== null) {
      const parsedMs =
        rawRetry instanceof Date
          ? rawRetry.getTime()
          : typeof rawRetry === 'number'
            ? rawRetry
            : Date.parse(String(rawRetry));
      if (Number.isFinite(parsedMs)) {
        const delta = parsedMs - nowMs;
        return Math.max(5_000, Math.min(maxCooldownMs, delta));
      }
    }
  }
  return Math.max(5_000, Math.min(maxCooldownMs, defaultCooldownMs));
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getUtcDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/**
 * Enforces MetaApi Free-Tier / Trial resource budgets:
 * - Serializes historical market data requests (concurrency = 1) to stay within account concurrency caps.
 * - Spaces requests by minRequestGapMs to prevent 1-second CPU credit bursts.
 * - Enforces rolling per-minute, per-hour, and daily call ceilings with graceful cache fallback.
 * - Honors HTTP 429 recommendedRetryTime cooldowns.
 */
export class MetaApiResourceLimiter {
  private readonly maxRestCallsPerMinute: number;
  private readonly maxRestCallsPerHour: number;
  private readonly maxRestCallsPerDay: number;
  private readonly minRequestGapMs: number;
  private readonly default429CooldownMs: number;
  private readonly max429CooldownMs: number;
  private readonly nowFn: () => number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private callTimestampsMs: number[] = [];
  private dayKey: string;
  private callsToday = 0;
  private cacheHits = 0;
  private total429Count = 0;
  private cooldownUntilMs = 0;
  private lastRequestAtMs = 0;
  private historicalChain: Promise<void> = Promise.resolve();

  constructor(options: MetaApiResourceLimiterOptions = {}) {
    this.maxRestCallsPerMinute = Math.max(1, options.maxRestCallsPerMinute ?? 15);
    this.maxRestCallsPerHour = Math.max(
      this.maxRestCallsPerMinute,
      options.maxRestCallsPerHour ?? 180
    );
    this.maxRestCallsPerDay = Math.max(0, options.maxRestCallsPerDay ?? 1500);
    this.minRequestGapMs = Math.max(0, options.minRequestGapMs ?? 350);
    this.default429CooldownMs = Math.max(5_000, options.default429CooldownMs ?? 30_000);
    this.max429CooldownMs = Math.max(this.default429CooldownMs, options.max429CooldownMs ?? 15 * 60_000);
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.dayKey = getUtcDayKey(this.nowFn());
  }

  private pruneAndRollDay(nowMs: number): void {
    const oneHourAgo = nowMs - 3_600_000;
    if (this.callTimestampsMs.length > 0 && this.callTimestampsMs[0] <= oneHourAgo) {
      this.callTimestampsMs = this.callTimestampsMs.filter((ts) => ts > oneHourAgo);
    }

    const currentDay = getUtcDayKey(nowMs);
    if (currentDay !== this.dayKey) {
      this.dayKey = currentDay;
      this.callsToday = 0;
    }
  }

  private assertWithinBudget(nowMs: number): void {
    this.pruneAndRollDay(nowMs);

    if (nowMs < this.cooldownUntilMs) {
      const remainingMs = this.cooldownUntilMs - nowMs;
      throw new MetaApiRateLimitExceededError(
        'COOLDOWN_429',
        remainingMs,
        `MetaApi sedang dalam masa cooldown 429 (${Math.ceil(remainingMs / 1000)} detik tersisa).`
      );
    }

    const oneMinuteAgo = nowMs - 60_000;
    const callsLastMinute = this.callTimestampsMs.filter((ts) => ts > oneMinuteAgo).length;
    if (callsLastMinute >= this.maxRestCallsPerMinute) {
      const oldestInMinute = this.callTimestampsMs.find((ts) => ts > oneMinuteAgo) ?? nowMs;
      const retryAfterMs = Math.max(1_000, oldestInMinute + 60_000 - nowMs);
      throw new MetaApiRateLimitExceededError(
        'PER_MINUTE',
        retryAfterMs,
        `Batas aman MetaApi per menit tercapai (${callsLastMinute}/${this.maxRestCallsPerMinute}).`
      );
    }

    const callsLastHour = this.callTimestampsMs.length;
    if (callsLastHour >= this.maxRestCallsPerHour) {
      const oldestInHour = this.callTimestampsMs[0] ?? nowMs;
      const retryAfterMs = Math.max(5_000, oldestInHour + 3_600_000 - nowMs);
      throw new MetaApiRateLimitExceededError(
        'PER_HOUR',
        retryAfterMs,
        `Batas aman MetaApi per jam tercapai (${callsLastHour}/${this.maxRestCallsPerHour}).`
      );
    }

    if (this.maxRestCallsPerDay > 0 && this.callsToday >= this.maxRestCallsPerDay) {
      throw new MetaApiRateLimitExceededError(
        'PER_DAY',
        60_000,
        `Batas aman MetaApi harian tercapai (${this.callsToday}/${this.maxRestCallsPerDay}).`
      );
    }
  }

  private async waitSpacingIfNeeded(): Promise<void> {
    if (this.minRequestGapMs <= 0 || this.lastRequestAtMs <= 0) {
      return;
    }
    const elapsed = this.nowFn() - this.lastRequestAtMs;
    const waitMs = this.minRequestGapMs - elapsed;
    if (waitMs > 0) {
      await this.sleepFn(waitMs);
    }
  }

  private recordCallStart(nowMs: number): void {
    this.pruneAndRollDay(nowMs);
    this.callTimestampsMs.push(nowMs);
    this.callsToday += 1;
    this.lastRequestAtMs = nowMs;
  }

  public recordRateLimitError(error: unknown): number {
    const nowMs = this.nowFn();
    this.total429Count += 1;
    const retryAfterMs = extractRetryAfterMs(
      error,
      nowMs,
      this.default429CooldownMs,
      this.max429CooldownMs
    );
    this.cooldownUntilMs = Math.max(this.cooldownUntilMs, nowMs + retryAfterMs);
    return retryAfterMs;
  }

  public recordCacheHit(): void {
    this.cacheHits += 1;
  }

  /**
   * Executes a MetaApi Historical Market Data call through a strict concurrency=1 queue
   * with spacing and rolling rate-budget enforcement.
   */
  public async runHistorical<T>(operation: () => Promise<T>): Promise<T> {
    const runTask = async (): Promise<T> => {
      const nowBeforeWait = this.nowFn();
      this.assertWithinBudget(nowBeforeWait);
      await this.waitSpacingIfNeeded();
      const nowAtDispatch = this.nowFn();
      this.assertWithinBudget(nowAtDispatch);
      this.recordCallStart(nowAtDispatch);
      try {
        return await operation();
      } catch (error) {
        if (isMetaApiRateLimitError(error)) {
          this.recordRateLimitError(error);
        }
        throw error;
      }
    };

    const next = this.historicalChain.then(runTask, runTask);
    this.historicalChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  /**
   * Executes a MetaApi RPC/REST metadata call under rolling rate-budget enforcement.
   */
  public async runRpc<T>(operation: () => Promise<T>): Promise<T> {
    const nowBeforeWait = this.nowFn();
    this.assertWithinBudget(nowBeforeWait);
    await this.waitSpacingIfNeeded();
    const nowAtDispatch = this.nowFn();
    this.assertWithinBudget(nowAtDispatch);
    this.recordCallStart(nowAtDispatch);
    try {
      return await operation();
    } catch (error) {
      if (isMetaApiRateLimitError(error)) {
        this.recordRateLimitError(error);
      }
      throw error;
    }
  }

  public getSnapshot(extra: {
    mode: string;
    weekendUndeployed?: boolean;
  }): ProviderResourceUsage {
    const nowMs = this.nowFn();
    this.pruneAndRollDay(nowMs);
    const oneMinuteAgo = nowMs - 60_000;
    const callsLastMinute = this.callTimestampsMs.filter((ts) => ts > oneMinuteAgo).length;
    const cooldownRemainingSec =
      nowMs < this.cooldownUntilMs ? Math.ceil((this.cooldownUntilMs - nowMs) / 1000) : 0;

    return {
      mode: extra.mode,
      callsLastMinute,
      maxCallsPerMinute: this.maxRestCallsPerMinute,
      callsLastHour: this.callTimestampsMs.length,
      maxCallsPerHour: this.maxRestCallsPerHour,
      callsToday: this.callsToday,
      maxCallsPerDay: this.maxRestCallsPerDay,
      cacheHits: this.cacheHits,
      cooldownRemainingSec,
      total429Count: this.total429Count,
      weekendUndeployed: extra.weekendUndeployed,
    };
  }
}
