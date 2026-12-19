import { isGoldMarketClosedWib } from '../providers/feedHealthMonitor.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getWibDateParts } from '../utils/time.js';

export type SessionReminderId = 'LONDON_PRIME' | 'LONDON_NY_OVERLAP';

export interface SessionReminderWindow {
  id: SessionReminderId;
  title: string;
  shortLabel: string;
  windowLabel: string;
  startMinutesOfDay: number;
  endMinutesOfDay: number;
  tips: readonly string[];
}

export interface SessionReminderTrigger {
  window: SessionReminderWindow;
  dateKey: string;
  clockWib: string;
  timestampWib: string;
}

export interface SessionReminderWindowStatus {
  window: SessionReminderWindow;
  isActiveNow: boolean;
  sentToday: boolean;
}

interface PersistedSessionReminderState {
  lastSentDateByWindow: Partial<Record<SessionReminderId, string>>;
}

const SESSION_REMINDERS_KEY = 'session_reminders';

export const SESSION_REMINDER_WINDOWS: readonly SessionReminderWindow[] = [
  {
    id: 'LONDON_PRIME',
    title: '🇬🇧 PENGINGAT SESI LONDON AKTIF — XAU/USD',
    shortLabel: 'Sesi London',
    windowLabel: '14:30 – 17:00 WIB',
    startMinutesOfDay: 14 * 60 + 30,
    endMinutesOfDay: 17 * 60,
    tips: [
      'Likuiditas sesi Eropa/London mulai masuk; pergerakan XAU/USD cenderung lebih terarah dibanding sesi Asia.',
      'Pastikan Trend H4 & H1 searah, hindari entry di RSI jenuh (>70 / <30), dan cek jarak ke S/R M15.',
    ],
  },
  {
    id: 'LONDON_NY_OVERLAP',
    title: '🇺🇸🇬🇧 PENGINGAT OVERLAP LONDON–NEW YORK — XAU/USD',
    shortLabel: 'Overlap London–New York',
    windowLabel: '19:30 – 22:30 WIB',
    startMinutesOfDay: 19 * 60 + 30,
    endMinutesOfDay: 22 * 60 + 30,
    tips: [
      'Jam likuiditas puncak harian XAU/USD; volatilitas dapat meningkat cepat dalam hitungan menit.',
      'Waspadai rilis data ekonomi AS (umumnya 19:30 / 20:30 WIB): cek /news untuk jadwal blackout & tunggu spread stabil.',
    ],
  },
] as const;

/**
 * Tracks active WIB trading session reminder windows (London 14:30-17:00 WIB &
 * London-NY Overlap 19:30-22:30 WIB) and ensures at most one Telegram notification
 * per window per WIB trading day, persisted across restarts via SqliteStateStore.
 */
export class SessionReminderTracker {
  private readonly stateStore?: SqliteStateStore;
  private readonly lastSentDateByWindow: Partial<Record<SessionReminderId, string>> = {};
  private inFlightKey: string | null = null;
  private readonly lastFailedAtByKey = new Map<string, number>();

  constructor(stateStore?: SqliteStateStore) {
    this.stateStore = stateStore;
    const saved = this.stateStore?.getJson<PersistedSessionReminderState>(SESSION_REMINDERS_KEY);
    if (saved?.lastSentDateByWindow) {
      for (const win of SESSION_REMINDER_WINDOWS) {
        const dateVal = saved.lastSentDateByWindow[win.id];
        if (typeof dateVal === 'string' && dateVal.length > 0) {
          this.lastSentDateByWindow[win.id] = dateVal;
        }
      }
    }
  }

  public getActiveWindow(nowMs: number = Date.now()): SessionReminderWindow | null {
    const { minutesOfDay } = getWibDateParts(nowMs);
    for (const win of SESSION_REMINDER_WINDOWS) {
      if (minutesOfDay >= win.startMinutesOfDay && minutesOfDay <= win.endMinutesOfDay) {
        return win;
      }
    }
    return null;
  }

  /**
   * Returns a reminder trigger if currently inside an active session window (and market is open)
   * and no reminder has been sent for that window on the current WIB date.
   * Call `markSent` only after Telegram delivery succeeds.
   */
  public checkPendingReminder(
    nowMs: number = Date.now(),
    options?: { enabled?: boolean }
  ): SessionReminderTrigger | null {
    if (options?.enabled === false) {
      return null;
    }

    if (isGoldMarketClosedWib(nowMs)) {
      return null;
    }

    const activeWindow = this.getActiveWindow(nowMs);
    if (!activeWindow) {
      return null;
    }

    const wib = getWibDateParts(nowMs);
    if (this.lastSentDateByWindow[activeWindow.id] === wib.dateKey) {
      return null;
    }

    return {
      window: activeWindow,
      dateKey: wib.dateKey,
      clockWib: wib.clock,
      timestampWib: wib.fullTimestamp,
    };
  }

  /**
   * Acquires a single-flight delivery slot for the current active session reminder,
   * suppressing duplicate retries while delivery is in-flight or within retryCooldownMs after failure.
   */
  public beginDelivery(
    nowMs: number = Date.now(),
    options?: { enabled?: boolean; retryCooldownMs?: number }
  ): SessionReminderTrigger | null {
    const pending = this.checkPendingReminder(nowMs, { enabled: options?.enabled });
    if (!pending) {
      return null;
    }

    const key = `${pending.window.id}:${pending.dateKey}`;
    if (this.inFlightKey === key) {
      return null;
    }

    const retryCooldownMs = options?.retryCooldownMs ?? 120_000;
    const lastFailedAt = this.lastFailedAtByKey.get(key);
    if (lastFailedAt !== undefined && nowMs - lastFailedAt < retryCooldownMs) {
      return null;
    }

    this.inFlightKey = key;
    return pending;
  }

  public markDeliveryFailed(
    windowId: SessionReminderId,
    dateKey: string,
    nowMs: number = Date.now()
  ): void {
    const key = `${windowId}:${dateKey}`;
    if (this.inFlightKey === key) {
      this.inFlightKey = null;
    }
    this.lastFailedAtByKey.set(key, nowMs);
  }

  public markSent(windowId: SessionReminderId, dateKey: string, nowMs: number = Date.now()): void {
    const key = `${windowId}:${dateKey}`;
    if (this.inFlightKey === key) {
      this.inFlightKey = null;
    }
    this.lastFailedAtByKey.delete(key);
    this.lastSentDateByWindow[windowId] = dateKey;
    this.stateStore?.setJson<PersistedSessionReminderState>(
      SESSION_REMINDERS_KEY,
      { lastSentDateByWindow: { ...this.lastSentDateByWindow } },
      nowMs
    );
  }

  public getTodayStatus(nowMs: number = Date.now()): SessionReminderWindowStatus[] {
    const { dateKey } = getWibDateParts(nowMs);
    const activeWindow = isGoldMarketClosedWib(nowMs) ? null : this.getActiveWindow(nowMs);
    return SESSION_REMINDER_WINDOWS.map((window) => ({
      window,
      isActiveNow: activeWindow?.id === window.id,
      sentToday: this.lastSentDateByWindow[window.id] === dateKey,
    }));
  }

  public buildPreviewTrigger(
    preferredId?: SessionReminderId,
    nowMs: number = Date.now()
  ): SessionReminderTrigger {
    const wib = getWibDateParts(nowMs);
    const chosen =
      (preferredId ? SESSION_REMINDER_WINDOWS.find((w) => w.id === preferredId) : null) ??
      this.getActiveWindow(nowMs) ??
      SESSION_REMINDER_WINDOWS[0];

    return {
      window: chosen,
      dateKey: wib.dateKey,
      clockWib: wib.clock,
      timestampWib: wib.fullTimestamp,
    };
  }
}
