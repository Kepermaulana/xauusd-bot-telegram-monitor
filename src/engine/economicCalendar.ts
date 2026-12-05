import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  STRATEGY_CONFIG,
  TIER1_USD_NEWS_KEYWORDS,
  TIER2_USD_NEWS_KEYWORDS,
} from '../config/strategyConfig.js';
import { createLogger } from '../utils/logger.js';
import { getErrorMessage } from '../utils/errors.js';
import { WIB_TIMEZONE } from '../utils/time.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';

const logger = createLogger('EconomicCalendar');

const CALENDAR_CACHE_VERSION = 2;

const remoteCalendarItemSchema = z.object({
  title: z.string().optional(),
  country: z.string().optional(),
  date: z.string().optional(),
  impact: z.string().optional(),
  forecast: z.string().optional(),
  previous: z.string().optional(),
});

export type RemoteCalendarItem = z.infer<typeof remoteCalendarItemSchema>;

const remoteCalendarListSchema = z.array(remoteCalendarItemSchema);

export type EconomicEventTier = 'TIER1_HIGH' | 'TIER2_MODERATE' | 'NONE';

const cachedEventSchema = z.object({
  id: z.string(),
  title: z.string(),
  country: z.string(),
  impact: z.enum(['High', 'Medium', 'Low']),
  effectiveTier: z.enum(['TIER1_HIGH', 'TIER2_MODERATE', 'NONE']).optional(),
  timeMs: z.number(),
  timeWib: z.string(),
  forecast: z.string().optional(),
  previous: z.string().optional(),
});

const calendarCacheSchema = z.object({
  version: z.number().optional(),
  dateWib: z.string(),
  fetchedAtMs: z.number(),
  events: z.array(cachedEventSchema),
});

export interface EconomicEvent {
  id: string;
  title: string;
  country: string;
  impact: 'High' | 'Medium' | 'Low';
  effectiveTier?: EconomicEventTier;
  timeMs: number;
  timeWib: string;
  forecast?: string;
  previous?: string;
}

export type NewsGuardPhase =
  | 'CLEAR'
  | 'PRE_NEWS_POSITIONING'
  | 'PRE_NEWS_CUTOFF'
  | 'HARD_BLACKOUT'
  | 'POST_NEWS_WINDOW';

export type CalendarStatus =
  | 'AMAN'
  | 'PRE_NEWS_POSITIONING'
  | 'PRE_NEWS_CUTOFF'
  | 'NEWS_BLACKOUT'
  | 'POST_NEWS_MOMENTUM';

export interface CalendarCheckResult {
  status: CalendarStatus;
  phase: NewsGuardPhase;
  isPreNewsPositioning: boolean;
  isPreNewsCutoff: boolean;
  isBlackout: boolean;
  isPostNewsWindow: boolean;
  isTier2PostReleaseSpreadGuard: boolean;
  activePreNewsPositioningEvents: EconomicEvent[];
  activePreNewsCutoffEvents: EconomicEvent[];
  activeBlackoutEvents: EconomicEvent[];
  activePostNewsEvents: EconomicEvent[];
  activeTier2PostReleaseEvents: EconomicEvent[];
  nextHighImpactEvent: EconomicEvent | null;
  evaluatedAtMs: number;
  todaysHighImpactUsdEvents: EconomicEvent[];
  weeklyUsdEvents: EconomicEvent[];
  upcomingWeekEvents: EconomicEvent[];
  source: 'remote' | 'cache' | 'fallback' | 'injected';
}

export interface EconomicCalendarOptions {
  cacheFilePath?: string;
  feedUrl?: string;
  preNewsStartMinutes?: number;
  preNewsCutoffMinutes?: number;
  preBlackoutMinutes?: number;
  postBlackoutMinutes?: number;
  postNewsWindowEndMinutes?: number;
  tier2PreBlackoutMinutes?: number;
  tier2PostBlackoutMinutes?: number;
  tier2PostSpreadWindowMinutes?: number;
  /** Legacy fallback if passed by existing config */
  blackoutMinutes?: number;
  timeoutMs?: number;
  injectedEvents?: EconomicEvent[];
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildKeywordMatchers(keywords: readonly string[]): RegExp[] {
  return keywords.map((kw) => {
    const trimmed = kw.trim();
    const escaped = escapeRegex(trimmed);
    const isShortAcronym = /^[A-Za-z0-9]{2,5}$/.test(trimmed);
    return isShortAcronym ? new RegExp(`\\b${escaped}\\b`, 'i') : new RegExp(`\\b${escaped}`, 'i');
  });
}

const TIER1_KEYWORD_MATCHERS = buildKeywordMatchers(TIER1_USD_NEWS_KEYWORDS);
const TIER2_KEYWORD_MATCHERS = buildKeywordMatchers(TIER2_USD_NEWS_KEYWORDS);
const ADP_PATTERN = /\bADP\b/i;

function getWibDateKey(epochMs: number): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: WIB_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(epochMs));
}

/**
 * Classifies a raw economic calendar item into:
 * - TIER1_HIGH: USD High impact, OR USD Medium impact matching TIER1_USD_NEWS_KEYWORDS
 * - TIER2_MODERATE: USD Medium impact matching TIER2_USD_NEWS_KEYWORDS (and ADP variants)
 * - NONE: Non-USD or noisy Medium/Low events (Natural Gas Storage, Crude Oil Inventories, etc.)
 */
export function classifyUsdNewsEvent(
  title: string,
  country: string,
  impact: string
): EconomicEventTier {
  if (country.trim().toUpperCase() !== 'USD') {
    return 'NONE';
  }
  const normImpact = impact.trim().toLowerCase();
  if (normImpact === 'high') {
    return 'TIER1_HIGH';
  }
  if (normImpact !== 'medium') {
    return 'NONE';
  }

  // ADP Non-Farm Employment Change (Medium) belongs to Tier-2 Compact Guard, not Tier-1 NFP
  if (ADP_PATTERN.test(title)) {
    return 'TIER2_MODERATE';
  }

  if (TIER1_KEYWORD_MATCHERS.some((rx) => rx.test(title))) {
    return 'TIER1_HIGH';
  }
  if (TIER2_KEYWORD_MATCHERS.some((rx) => rx.test(title))) {
    return 'TIER2_MODERATE';
  }
  return 'NONE';
}

export function resolveEventTier(event: EconomicEvent): EconomicEventTier {
  return event.effectiveTier ?? classifyUsdNewsEvent(event.title, event.country, event.impact);
}

export function isHighImpactUsdEvent(title: string, country: string, impact: string): boolean {
  return classifyUsdNewsEvent(title, country, impact) === 'TIER1_HIGH';
}

export function parseCalendarItem(item: RemoteCalendarItem): EconomicEvent | null {
  const title = (item.title ?? '').trim();
  const country = (item.country ?? '').trim();
  const rawImpact = (item.impact ?? '').trim();
  const timeMs = item.date ? new Date(item.date).getTime() : NaN;
  if (!title || !Number.isFinite(timeMs)) {
    return null;
  }

  const impactLower = rawImpact.toLowerCase();
  const impact: EconomicEvent['impact'] =
    impactLower === 'high' ? 'High' : impactLower === 'medium' ? 'Medium' : 'Low';
  const effectiveTier = classifyUsdNewsEvent(title, country, rawImpact);

  return {
    id: `${timeMs}-${title.slice(0, 24)}`,
    title,
    country: country.toUpperCase() || 'USD',
    impact,
    effectiveTier,
    timeMs,
    timeWib: formatDualWibMt5Timestamp(timeMs),
    forecast: item.forecast,
    previous: item.previous,
  };
}

export function parseCalendarFeedItems(items: RemoteCalendarItem[]): EconomicEvent[] {
  const parsed: EconomicEvent[] = [];
  for (const item of items) {
    const ev = parseCalendarItem(item);
    if (!ev || ev.effectiveTier === 'NONE') {
      continue;
    }
    parsed.push(ev);
  }
  return parsed.sort((a, b) => a.timeMs - b.timeMs);
}

function getEventDisplayPriority(title: string): number {
  const t = title.toLowerCase();
  if (/non-farm|nonfarm|\bnfp\b|payroll/.test(t)) return 100;
  if (/\bfomc\b|federal funds|fed chair|powell/.test(t)) return 95;
  if (/\bcpi\b|consumer price/.test(t)) return 90;
  if (/core pce|pce price/.test(t)) return 85;
  if (/\bgdp\b|gross domestic/.test(t)) return 80;
  if (/retail sales/.test(t)) return 75;
  if (/\bppi\b|producer price/.test(t)) return 70;
  if (/jobless claims|unemployment/.test(t)) return 65;
  return 10;
}

function compareEventsByTimeAndPriority(a: EconomicEvent, b: EconomicEvent): number {
  if (a.timeMs !== b.timeMs) {
    return a.timeMs - b.timeMs;
  }
  return getEventDisplayPriority(b.title) - getEventDisplayPriority(a.title);
}

/**
 * Evaluates Hybrid Tier-1 (4-Phase Asymmetric News Guard) & Tier-2 (Compact News Guard):
 * - TIER1_HIGH:
 *   - Phase 0 (Pre-News Positioning): [T - 180m, T - 45m) -> PRE_NEWS_POSITIONING
 *   - Phase 1A (Pre-News Cutoff): [T - 45m, T - 15m) -> PRE_NEWS_CUTOFF
 *   - Phase 1B (Hard Blackout): [T - 15m, T + 5m] -> NEWS_BLACKOUT
 *   - Phase 2 (Post-News Window): (T + 5m, T + 30m] -> POST_NEWS_MOMENTUM
 * - TIER2_MODERATE (Compact News Guard):
 *   - Hard Blackout: [T - 10m, T + 5m] -> NEWS_BLACKOUT (no 45m pre-cutoff)
 *   - Post-Release Spread Guard: (T + 5m, T + 15m] -> validates spread <= max & <= 1.5x median
 * - NONE (noisy Medium/Low USD events): ignored.
 */
export function evaluateBlackoutWindow(
  events: EconomicEvent[],
  nowMs: number,
  options?: {
    preNewsStartMinutes?: number;
    preNewsCutoffMinutes?: number;
    preBlackoutMinutes?: number;
    postBlackoutMinutes?: number;
    postNewsWindowEndMinutes?: number;
    tier2PreBlackoutMinutes?: number;
    tier2PostBlackoutMinutes?: number;
    tier2PostSpreadWindowMinutes?: number;
  }
): CalendarCheckResult {
  const preNewsStartMs =
    (options?.preNewsStartMinutes ?? STRATEGY_CONFIG.newsGuard.preNewsStartMinutes) * 60_000;
  const preNewsCutoffMs =
    (options?.preNewsCutoffMinutes ?? STRATEGY_CONFIG.newsGuard.preNewsCutoffMinutes) * 60_000;
  const preMs =
    (options?.preBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.preReleaseBlackoutMinutes) * 60_000;
  const postMs =
    (options?.postBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.postReleaseBlackoutMinutes) * 60_000;
  const postEndMs =
    (options?.postNewsWindowEndMinutes ?? STRATEGY_CONFIG.newsGuard.postNewsWindowEndMinutes) *
    60_000;
  const tier2PreMs =
    (options?.tier2PreBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.tier2PreReleaseBlackoutMinutes) *
    60_000;
  const tier2PostMs =
    (options?.tier2PostBlackoutMinutes ??
      STRATEGY_CONFIG.newsGuard.tier2PostReleaseBlackoutMinutes) * 60_000;
  const tier2SpreadEndMs =
    (options?.tier2PostSpreadWindowMinutes ??
      STRATEGY_CONFIG.newsGuard.tier2PostSpreadWindowMinutes) * 60_000;

  const todayWibKey = getWibDateKey(nowMs);

  const normalizedEvents: EconomicEvent[] = events
    .map((e) => ({
      ...e,
      effectiveTier: resolveEventTier(e),
    }))
    .filter((e) => e.effectiveTier !== 'NONE')
    .sort(compareEventsByTimeAndPriority);

  const tier1Events = normalizedEvents.filter((e) => e.effectiveTier === 'TIER1_HIGH');
  const tier2Events = normalizedEvents.filter((e) => e.effectiveTier === 'TIER2_MODERATE');

  const todaysHighImpactUsdEvents = normalizedEvents.filter(
    (e) => getWibDateKey(e.timeMs) === todayWibKey
  );
  const upcomingWeekEvents = normalizedEvents.filter((e) => e.timeMs >= nowMs);
  const nextHighImpactEvent = upcomingWeekEvents[0] ?? null;

  const activeBlackoutEvents = [
    ...tier1Events.filter((e) => nowMs >= e.timeMs - preMs && nowMs <= e.timeMs + postMs),
    ...tier2Events.filter((e) => nowMs >= e.timeMs - tier2PreMs && nowMs <= e.timeMs + tier2PostMs),
  ].sort(compareEventsByTimeAndPriority);

  const activePreNewsCutoffEvents =
    activeBlackoutEvents.length === 0
      ? tier1Events.filter((e) => nowMs >= e.timeMs - preNewsCutoffMs && nowMs < e.timeMs - preMs)
      : [];

  const activePostNewsEvents =
    activeBlackoutEvents.length === 0 && activePreNewsCutoffEvents.length === 0
      ? tier1Events.filter((e) => nowMs > e.timeMs + postMs && nowMs <= e.timeMs + postEndMs)
      : [];

  const activePreNewsPositioningEvents =
    activeBlackoutEvents.length === 0 &&
    activePreNewsCutoffEvents.length === 0 &&
    activePostNewsEvents.length === 0
      ? tier1Events.filter(
          (e) => nowMs >= e.timeMs - preNewsStartMs && nowMs < e.timeMs - preNewsCutoffMs
        )
      : [];

  const activeTier2PostReleaseEvents =
    activeBlackoutEvents.length === 0 && activePreNewsCutoffEvents.length === 0
      ? tier2Events.filter(
          (e) => nowMs > e.timeMs + tier2PostMs && nowMs <= e.timeMs + tier2SpreadEndMs
        )
      : [];

  const isBlackout = activeBlackoutEvents.length > 0;
  const isPreNewsCutoff = !isBlackout && activePreNewsCutoffEvents.length > 0;
  const isPostNewsWindow = !isBlackout && !isPreNewsCutoff && activePostNewsEvents.length > 0;
  const isPreNewsPositioning =
    !isBlackout &&
    !isPreNewsCutoff &&
    !isPostNewsWindow &&
    activePreNewsPositioningEvents.length > 0;
  const isTier2PostReleaseSpreadGuard = !isBlackout && activeTier2PostReleaseEvents.length > 0;

  const status: CalendarStatus = isBlackout
    ? 'NEWS_BLACKOUT'
    : isPreNewsCutoff
      ? 'PRE_NEWS_CUTOFF'
      : isPostNewsWindow
        ? 'POST_NEWS_MOMENTUM'
        : isPreNewsPositioning
          ? 'PRE_NEWS_POSITIONING'
          : 'AMAN';

  const phase: NewsGuardPhase = isBlackout
    ? 'HARD_BLACKOUT'
    : isPreNewsCutoff
      ? 'PRE_NEWS_CUTOFF'
      : isPostNewsWindow
        ? 'POST_NEWS_WINDOW'
        : isPreNewsPositioning
          ? 'PRE_NEWS_POSITIONING'
          : 'CLEAR';

  return {
    status,
    phase,
    isPreNewsPositioning,
    isPreNewsCutoff,
    isBlackout,
    isPostNewsWindow,
    isTier2PostReleaseSpreadGuard,
    activePreNewsPositioningEvents,
    activePreNewsCutoffEvents,
    activeBlackoutEvents,
    activePostNewsEvents,
    activeTier2PostReleaseEvents,
    nextHighImpactEvent,
    evaluatedAtMs: nowMs,
    todaysHighImpactUsdEvents,
    weeklyUsdEvents: normalizedEvents,
    upcomingWeekEvents,
    source: 'injected',
  };
}

interface CalendarCachePayload {
  version: number;
  dateWib: string;
  fetchedAtMs: number;
  events: EconomicEvent[];
}

export class EconomicCalendarService {
  private readonly cacheFilePath: string;
  private readonly feedUrl: string;
  private readonly preNewsStartMinutes: number;
  private readonly preNewsCutoffMinutes: number;
  private readonly preBlackoutMinutes: number;
  private readonly postBlackoutMinutes: number;
  private readonly postNewsWindowEndMinutes: number;
  private readonly tier2PreBlackoutMinutes: number;
  private readonly tier2PostBlackoutMinutes: number;
  private readonly tier2PostSpreadWindowMinutes: number;
  private readonly timeoutMs: number;
  private injectedEvents?: EconomicEvent[];

  constructor(options: EconomicCalendarOptions = {}) {
    this.cacheFilePath =
      options.cacheFilePath ?? path.resolve(process.cwd(), 'data', 'economic-calendar-cache.json');
    this.feedUrl =
      options.feedUrl ?? 'https://nfs.faireconomy.media/ff_calendar_thisweek.json';
    this.preNewsStartMinutes =
      options.preNewsStartMinutes ?? STRATEGY_CONFIG.newsGuard.preNewsStartMinutes;
    this.preNewsCutoffMinutes =
      options.preNewsCutoffMinutes ?? STRATEGY_CONFIG.newsGuard.preNewsCutoffMinutes;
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
    this.tier2PreBlackoutMinutes =
      options.tier2PreBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.tier2PreReleaseBlackoutMinutes;
    this.tier2PostBlackoutMinutes =
      options.tier2PostBlackoutMinutes ?? STRATEGY_CONFIG.newsGuard.tier2PostReleaseBlackoutMinutes;
    this.tier2PostSpreadWindowMinutes =
      options.tier2PostSpreadWindowMinutes ??
      STRATEGY_CONFIG.newsGuard.tier2PostSpreadWindowMinutes;
    this.timeoutMs = options.timeoutMs ?? STRATEGY_CONFIG.operations.calendarFetchTimeoutMs;
    this.injectedEvents = options.injectedEvents;
  }

  public setInjectedEvents(events: EconomicEvent[] | undefined): void {
    this.injectedEvents = events;
  }

  private evaluateEvents(events: EconomicEvent[], nowMs: number): CalendarCheckResult {
    return evaluateBlackoutWindow(events, nowMs, {
      preNewsStartMinutes: this.preNewsStartMinutes,
      preNewsCutoffMinutes: this.preNewsCutoffMinutes,
      preBlackoutMinutes: this.preBlackoutMinutes,
      postBlackoutMinutes: this.postBlackoutMinutes,
      postNewsWindowEndMinutes: this.postNewsWindowEndMinutes,
      tier2PreBlackoutMinutes: this.tier2PreBlackoutMinutes,
      tier2PostBlackoutMinutes: this.tier2PostBlackoutMinutes,
      tier2PostSpreadWindowMinutes: this.tier2PostSpreadWindowMinutes,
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
      const events = parseCalendarFeedItems(parsedList);

      this.writeCache({
        version: CALENDAR_CACHE_VERSION,
        dateWib: todayKey,
        fetchedAtMs: nowMs,
        events,
      });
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
        isPreNewsPositioning: false,
        isPreNewsCutoff: false,
        isBlackout: false,
        isPostNewsWindow: false,
        isTier2PostReleaseSpreadGuard: false,
        activePreNewsPositioningEvents: [],
        activePreNewsCutoffEvents: [],
        activeBlackoutEvents: [],
        activePostNewsEvents: [],
        activeTier2PostReleaseEvents: [],
        nextHighImpactEvent: null,
        evaluatedAtMs: nowMs,
        todaysHighImpactUsdEvents: [],
        weeklyUsdEvents: [],
        upcomingWeekEvents: [],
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
      if (
        !parsed.success ||
        parsed.data.version !== CALENDAR_CACHE_VERSION ||
        parsed.data.dateWib !== todayKey
      ) {
        return null;
      }
      return {
        version: CALENDAR_CACHE_VERSION,
        dateWib: parsed.data.dateWib,
        fetchedAtMs: parsed.data.fetchedAtMs,
        events: parsed.data.events,
      };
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
