import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { createLogger } from '../utils/logger.js';
import { getErrorMessage } from '../utils/errors.js';
import { WIB_TIMEZONE } from '../utils/time.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';

const logger = createLogger('EconomicCalendar');

const remoteCalendarItemSchema = z.object({
  title: z.string().optional(),
  country: z.string().optional(),
  date: z.string().optional(),
  impact: z.string().optional(),
  forecast: z.string().optional(),
  previous: z.string().optional(),
});

const remoteCalendarListSchema = z.array(remoteCalendarItemSchema);

const cachedEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  country: z.string(),
  impact: z.enum(['High', 'Medium', 'Low']),
  timeMs: z.number(),
  timeWib: z.string(),
  forecast: z.string().optional(),
  previous: z.string().optional(),
});

const calendarCacheSchema = z.object({
  dateWib: z.string(),
  fetchedAtMs: z.number(),
  events: z.array(cachedEventSchema),
});

export interface EconomicEvent {
  id: string;
  title: string;
  country: string;
  impact: 'High' | 'Medium' | 'Low';
  timeMs: number;
  timeWib: string;
  forecast?: string;
  previous?: string;
}

export type NewsGuardPhase = 'CLEAR' | 'HARD_BLACKOUT' | 'POST_NEWS_WINDOW';

export interface CalendarCheckResult {
  status: 'AMAN' | 'NEWS_BLACKOUT' | 'POST_NEWS_MOMENTUM';
  phase: NewsGuardPhase;
  isBlackout: boolean;
  isPostNewsWindow: boolean;
  activeBlackoutEvents: EconomicEvent[];
  activePostNewsEvents: EconomicEvent[];
  todaysHighImpactUsdEvents: EconomicEvent[];
  source: 'remote' | 'cache' | 'fallback' | 'injected';
}

export interface EconomicCalendarOptions {
  cacheFilePath?: string;
  feedUrl?: string;
  preBlackoutMinutes?: number;
  postBlackoutMinutes?: number;
  postNewsWindowEndMinutes?: number;
  /** Legacy fallback if passed by existing config */
  blackoutMinutes?: number;
  timeoutMs?: number;
  injectedEvents?: EconomicEvent[];
}

const HIGH_IMPACT_KEYWORDS =
  /\b(FOMC|NFP|Non-Farm|CPI|Core PCE|PCE|GDP|Federal Funds|Powell|Unemployment|PPI|Retail Sales|ISM)\b/i;

function getWibDateKey(epochMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: WIB_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochMs));
}

export function isHighImpactUsdEvent(title: string, country: string, impact: string): boolean {
  if (country.toUpperCase() !== 'USD') {
    return false;
  }
  if (impact.toLowerCase() === 'high') {
    return true;
  }
  return HIGH_IMPACT_KEYWORDS.test(title);
}

/**
 * Evaluates Asymmetric 2-Phase News Guard:
 * - Phase 1 (Hard Blackout): [T - 15m, T + 5m] -> NEWS_BLACKOUT (blocks all signals)
 * - Phase 2 (Post-News Window): (T + 5m, T + 30m] -> POST_NEWS_MOMENTUM (conditional continuation)
 */
export function evaluateBlackoutWindow(
  events: EconomicEvent[],
  nowMs: number,
  options?: {
    preBlackoutMinutes?: number;
    postBlackoutMinutes?: number;
    postNewsWindowEndMinutes?: number;
  }
): CalendarCheckResult {
  const preMs =
    (options?.preBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.preReleaseBlackoutMinutes) * 60_000;
  const postMs =
    (options?.postBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.postReleaseBlackoutMinutes) * 60_000;
  const postEndMs =
    (options?.postNewsWindowEndMinutes ?? STRATEGY_CONFIG.newsGuard.postNewsWindowEndMinutes) *
    60_000;
  const todayWibKey = getWibDateKey(nowMs);

  const todaysHighImpactUsdEvents = events
    .filter((e) => getWibDateKey(e.timeMs) === todayWibKey)
    .sort((a, b) => a.timeMs - b.timeMs);

  const activeBlackoutEvents = events
    .filter((e) => nowMs >= e.timeMs - preMs && nowMs <= e.timeMs + postMs)
    .sort((a, b) => a.timeMs - b.timeMs);

  const activePostNewsEvents =
    activeBlackoutEvents.length === 0
      ? events
          .filter((e) => nowMs > e.timeMs + postMs && nowMs <= e.timeMs + postEndMs)
          .sort((a, b) => a.timeMs - b.timeMs)
      : [];

  const isBlackout = activeBlackoutEvents.length > 0;
  const isPostNewsWindow = !isBlackout && activePostNewsEvents.length > 0;

  return {
    status: isBlackout ? 'NEWS_BLACKOUT' : isPostNewsWindow ? 'POST_NEWS_MOMENTUM' : 'AMAN',
    phase: isBlackout ? 'HARD_BLACKOUT' : isPostNewsWindow ? 'POST_NEWS_WINDOW' : 'CLEAR',
    isBlackout,
    isPostNewsWindow,
    activeBlackoutEvents,
    activePostNewsEvents,
    todaysHighImpactUsdEvents,
    source: 'injected',
  };
}

interface CalendarCachePayload {
  dateWib: string;
  fetchedAtMs: number;
  events: EconomicEvent[];
}

export class EconomicCalendarService {
  private readonly cacheFilePath: string;
  private readonly feedUrl: string;
  private readonly preBlackoutMinutes: number;
  private readonly postBlackoutMinutes: number;
  private readonly postNewsWindowEndMinutes: number;
  private readonly timeoutMs: number;
  private injectedEvents?: EconomicEvent[];

  constructor(options: EconomicCalendarOptions = {}) {
    this.cacheFilePath =
      options.cacheFilePath ?? path.resolve(process.cwd(), 'data', 'economic-calendar-cache.json');
    this.feedUrl =
      options.feedUrl ?? 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
    this.preBlackoutMinutes =
      options.preBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.preReleaseBlackoutMinutes;
    this.postBlackoutMinutes =
      options.postBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.postReleaseBlackoutMinutes;
    this.postNewsWindowEndMinutes =
      options.postNewsWindowEndMinutes ??
      Math.max(
        STRATEGY_CONFIG.newsGuard.postNewsWindowEndMinutes,
        options.blackoutMinutes ?? STRATEGY_CONFIG.newsGuard.postNewsWindowEndMinutes
      );
    this.timeoutMs = options.timeoutMs ?? STRATEGY_CONFIG.operations.calendarFetchTimeoutMs;
    this.injectedEvents = options.injectedEvents;
  }

  public setInjectedEvents(events: EconomicEvent[] | undefined): void {
    this.injectedEvents = events;
  }

  private evaluateEvents(events: EconomicEvent[], nowMs: number): CalendarCheckResult {
    return evaluateBlackoutWindow(events, nowMs, {
      preBlackoutMinutes: this.preBlackoutMinutes,
      postBlackoutMinutes: this.postBlackoutMinutes,
      postNewsWindowEndMinutes: this.postNewsWindowEndMinutes,
    });
  }

  public async checkCalendar(nowMs = Date.now()): Promise<CalendarCheckResult> {
    if (this.injectedEvents) {
      const res = this.evaluateEvents(this.injectedEvents, nowMs);
      return { ...res, source: 'injected' };
    }

    const todayKey = getWibDateKey(nowMs);
    const cached = this.readCache(todayKey);
    if (cached && nowMs - cached.fetchedAtMs < STRATEGY_CONFIG.operations.calendarCacheTtlMs) {
      const res = this.evaluateEvents(cached.events, nowMs);
      return { ...res, source: 'cache' };
    }

    try {
      const response = await fetch(this.feedUrl, {
        headers: { 'User-Agent': 'xauusd-telegram-monitor/1.0' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }
      const rawJson: unknown = await response.json();
      const parsedList = remoteCalendarListSchema.parse(rawJson);

      const events: EconomicEvent[] = [];
      for (const item of parsedList) {
        const title = item.title ?? '';
        const country = item.country ?? '';
        const impact = item.impact ?? '';
        const timeMs = item.date ? new Date(item.date).getTime() : NaN;
        if (!Number.isFinite(timeMs) || !isHighImpactUsdEvent(title, country, impact)) {
          continue;
        }
        events.push({
          id: `${timeMs}-${title.slice(0, 24)}`,
          title,
          country: 'USD',
          impact: 'High',
          timeMs,
          timeWib: formatDualWibMt5Timestamp(timeMs),
          forecast: item.forecast,
          previous: item.previous,
        });
      }

      this.writeCache({ dateWib: todayKey, fetchedAtMs: nowMs, events });
      const res = this.evaluateEvents(events, nowMs);
      return { ...res, source: 'remote' };
    } catch (error) {
      logger.warn('Gagal mengambil kalender ekonomi, memakai cache/fallback aman', {
        error: getErrorMessage(error),
      });

      if (cached) {
        const res = this.evaluateEvents(cached.events, nowMs);
        return { ...res, source: 'cache' };
      }

      return {
        status: 'AMAN',
        phase: 'CLEAR',
        isBlackout: false,
        isPostNewsWindow: false,
        activeBlackoutEvents: [],
        activePostNewsEvents: [],
        todaysHighImpactUsdEvents: [],
        source: 'fallback',
      };
    }
  }

  private readCache(todayKey: string): CalendarCachePayload | null {
    try {
      if (!fs.existsSync(this.cacheFilePath)) {
        return null;
      }
      const raw = fs.readFileSync(this.cacheFilePath, 'utf8');
      const parsed = calendarCacheSchema.safeParse(JSON.parse(raw));
      if (!parsed.success || parsed.data.dateWib !== todayKey) {
        return null;
      }
      return parsed.data;
    } catch {
      return null;
    }
  }

  private writeCache(payload: CalendarCachePayload): void {
    try {
      const dir = path.dirname(this.cacheFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      fs.writeFileSync(this.cacheFilePath, JSON.stringify(payload, null, 2), 'utf8');
    } catch {
      // Cache write failure should never interrupt trading monitor
    }
  }
}
