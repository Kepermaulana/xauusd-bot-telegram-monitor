import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { createLogger } from '../utils/logger.js';
import { getErrorMessage } from '../utils/errors.js';
import { formatWibTimestamp, WIB_TIMEZONE } from '../utils/time.js';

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

export interface CalendarCheckResult {
  status: 'AMAN' | 'NEWS_BLACKOUT';
  isBlackout: boolean;
  activeBlackoutEvents: EconomicEvent[];
  todaysHighImpactUsdEvents: EconomicEvent[];
  source: 'remote' | 'cache' | 'fallback' | 'injected';
}

export interface EconomicCalendarOptions {
  cacheFilePath?: string;
  feedUrl?: string;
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

export function evaluateBlackoutWindow(
  events: EconomicEvent[],
  nowMs: number,
  blackoutMinutes = 30
): CalendarCheckResult {
  const windowMs = blackoutMinutes * 60 * 1000;
  const todayWibKey = getWibDateKey(nowMs);

  const todaysHighImpactUsdEvents = events
    .filter((e) => getWibDateKey(e.timeMs) === todayWibKey)
    .sort((a, b) => a.timeMs - b.timeMs);

  const activeBlackoutEvents = events
    .filter((e) => Math.abs(nowMs - e.timeMs) <= windowMs)
    .sort((a, b) => a.timeMs - b.timeMs);

  return {
    status: activeBlackoutEvents.length > 0 ? 'NEWS_BLACKOUT' : 'AMAN',
    isBlackout: activeBlackoutEvents.length > 0,
    activeBlackoutEvents,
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
  private readonly blackoutMinutes: number;
  private readonly timeoutMs: number;
  private injectedEvents?: EconomicEvent[];

  constructor(options: EconomicCalendarOptions = {}) {
    this.cacheFilePath =
      options.cacheFilePath ?? path.resolve(process.cwd(), 'data', 'economic-calendar-cache.json');
    this.feedUrl =
      options.feedUrl ?? 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
    this.blackoutMinutes = options.blackoutMinutes ?? 30;
    this.timeoutMs = options.timeoutMs ?? STRATEGY_CONFIG.operations.calendarFetchTimeoutMs;
    this.injectedEvents = options.injectedEvents;
  }

  public setInjectedEvents(events: EconomicEvent[] | undefined): void {
    this.injectedEvents = events;
  }

  public async checkCalendar(nowMs = Date.now()): Promise<CalendarCheckResult> {
    if (this.injectedEvents) {
      const res = evaluateBlackoutWindow(this.injectedEvents, nowMs, this.blackoutMinutes);
      return { ...res, source: 'injected' };
    }

    const todayKey = getWibDateKey(nowMs);
    const cached = this.readCache(todayKey);
    if (cached && nowMs - cached.fetchedAtMs < STRATEGY_CONFIG.operations.calendarCacheTtlMs) {
      const res = evaluateBlackoutWindow(cached.events, nowMs, this.blackoutMinutes);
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
          timeWib: formatWibTimestamp(timeMs),
          forecast: item.forecast,
          previous: item.previous,
        });
      }

      this.writeCache({ dateWib: todayKey, fetchedAtMs: nowMs, events });
      const res = evaluateBlackoutWindow(events, nowMs, this.blackoutMinutes);
      return { ...res, source: 'remote' };
    } catch (error) {
      logger.warn('Gagal mengambil kalender ekonomi, memakai cache/fallback aman', {
        error: getErrorMessage(error),
      });

      if (cached) {
        const res = evaluateBlackoutWindow(cached.events, nowMs, this.blackoutMinutes);
        return { ...res, source: 'cache' };
      }

      return {
        status: 'AMAN',
        isBlackout: false,
        activeBlackoutEvents: [],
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
