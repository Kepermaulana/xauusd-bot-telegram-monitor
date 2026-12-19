import { describe, expect, it } from 'vitest';
import { formatSessionReminderMessage } from '../src/bot/formatters.js';
import { loadConfig } from '../src/config/env.js';
import { SessionReminderTracker } from '../src/engine/sessionReminder.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

describe('SessionReminderTracker & Telegram Formatting', () => {
  it('triggers once for London (14:30-17:00 WIB) and once for London-NY Overlap (19:30-22:30 WIB), persisted across restarts', () => {
    const store = new SqliteStateStore(':memory:');
    const tracker = new SessionReminderTracker(store);

    // Friday 2026-12-04 14:29 WIB (07:29 UTC) -> before London reminder window
    const beforeLondon = Date.parse('2026-12-04T07:29:00Z');
    expect(tracker.checkPendingReminder(beforeLondon)).toBeNull();

    // Friday 2026-12-04 14:30 WIB (07:30 UTC) -> enters London window
    const londonStart = Date.parse('2026-12-04T07:30:00Z');
    const londonTrigger = tracker.checkPendingReminder(londonStart);
    expect(londonTrigger).not.toBeNull();
    expect(londonTrigger?.window.id).toBe('LONDON_PRIME');
    expect(londonTrigger?.dateKey).toBe('2026-12-04');
    expect(londonTrigger?.clockWib).toBe('14:30 WIB');

    // Before markSent (simulates transient send failure), it remains pending
    expect(tracker.checkPendingReminder(londonStart + 10_000)?.window.id).toBe('LONDON_PRIME');

    // After markSent, same window on same day does not re-trigger, even after restart
    tracker.markSent(londonTrigger!.window.id, londonTrigger!.dateKey, londonStart);
    expect(tracker.checkPendingReminder(Date.parse('2026-12-04T09:00:00Z'))).toBeNull();

    const restartedTracker = new SessionReminderTracker(store);
    expect(restartedTracker.checkPendingReminder(Date.parse('2026-12-04T09:30:00Z'))).toBeNull();

    // Between windows: 17:01 WIB (10:01 UTC) & 19:29 WIB (12:29 UTC) -> null
    expect(restartedTracker.checkPendingReminder(Date.parse('2026-12-04T10:01:00Z'))).toBeNull();
    expect(restartedTracker.checkPendingReminder(Date.parse('2026-12-04T12:29:00Z'))).toBeNull();

    // Friday 2026-12-04 19:30 WIB (12:30 UTC) -> enters Overlap London-NY window
    const overlapStart = Date.parse('2026-12-04T12:30:00Z');
    const overlapTrigger = restartedTracker.checkPendingReminder(overlapStart);
    expect(overlapTrigger).not.toBeNull();
    expect(overlapTrigger?.window.id).toBe('LONDON_NY_OVERLAP');
    expect(overlapTrigger?.window.windowLabel).toBe('19:30 – 22:30 WIB');
    restartedTracker.markSent(overlapTrigger!.window.id, overlapTrigger!.dateKey, overlapStart);
    expect(restartedTracker.checkPendingReminder(Date.parse('2026-12-04T15:30:00Z'))).toBeNull();

    // Next trading day (Monday 2026-12-07 14:30 WIB = 07:30 UTC) -> triggers again
    const mondayLondon = Date.parse('2026-12-07T07:30:00Z');
    const mondayTrigger = restartedTracker.checkPendingReminder(mondayLondon);
    expect(mondayTrigger?.window.id).toBe('LONDON_PRIME');
    expect(mondayTrigger?.dateKey).toBe('2026-12-07');

    store.close();
  });

  it('skips reminders when disabled or during weekend market closure', () => {
    const tracker = new SessionReminderTracker();

    // Disabled flag
    const fridayLondon = Date.parse('2026-12-04T07:45:00Z'); // 14:45 WIB
    expect(tracker.checkPendingReminder(fridayLondon, { enabled: false })).toBeNull();

    // Saturday 14:30 WIB (07:30 UTC) & Sunday 19:30 WIB (12:30 UTC) -> gold market closed
    expect(tracker.checkPendingReminder(Date.parse('2026-12-05T07:30:00Z'))).toBeNull();
    expect(tracker.checkPendingReminder(Date.parse('2026-12-06T12:30:00Z'))).toBeNull();
  });

  it('formats session reminder Telegram HTML message cleanly with optional tick', () => {
    const tracker = new SessionReminderTracker();
    const trigger = tracker.buildPreviewTrigger(
      'LONDON_NY_OVERLAP',
      Date.parse('2026-12-04T12:30:00Z')
    );

    const html = formatSessionReminderMessage({
      trigger,
      tick: {
        symbol: 'XAUUSD',
        bid: 3753.51,
        ask: 3753.74,
        spreadPoints: 23,
        timestampMs: Date.parse('2026-12-04T12:30:00Z'),
      },
    });

    expect(html).toContain('OVERLAP LONDON–NEW YORK');
    expect(html).toContain('19:30 – 22:30 WIB');
    expect(html).toContain('3753.51');
    expect(html).toContain('3753.74');
    expect(html).toContain('Spread <b>23 pts</b>');
  });

  it('defaults SESSION_REMINDERS_ENABLED to true and respects false override in loadConfig', () => {
    const baseEnv = {
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: 'dummy-token',
      ALLOWED_TELEGRAM_CHAT_ID: '12345',
    };

    expect(loadConfig(baseEnv).sessionRemindersEnabled).toBe(true);
    expect(
      loadConfig({ ...baseEnv, SESSION_REMINDERS_ENABLED: 'false' }).sessionRemindersEnabled
    ).toBe(false);
  });

  it('prevents concurrent duplicate session reminder delivery and applies failure retry cooldown', () => {
    const store = new SqliteStateStore(':memory:');
    const tracker = new SessionReminderTracker(store);
    const londonTime = Date.parse('2026-12-16T07:35:00Z'); // 14:35 WIB

    // First beginDelivery acquires the single-flight slot
    const first = tracker.beginDelivery(londonTime, { retryCooldownMs: 120_000 });
    expect(first?.window.id).toBe('LONDON_PRIME');

    // Second concurrent call while first is still in-flight must return null
    expect(tracker.beginDelivery(londonTime + 5_000, { retryCooldownMs: 120_000 })).toBeNull();

    // After delivery failure, retries are suppressed for retryCooldownMs
    tracker.markDeliveryFailed(first!.window.id, first!.dateKey, londonTime + 10_000);
    expect(tracker.beginDelivery(londonTime + 30_000, { retryCooldownMs: 120_000 })).toBeNull();
    expect(tracker.beginDelivery(londonTime + 129_000, { retryCooldownMs: 120_000 })).toBeNull();

    // Once cooldown expires, retry succeeds; after markSent, no further reminders fire today
    const retry = tracker.beginDelivery(londonTime + 131_000, { retryCooldownMs: 120_000 });
    expect(retry?.window.id).toBe('LONDON_PRIME');
    tracker.markSent(retry!.window.id, retry!.dateKey, londonTime + 132_000);
    expect(tracker.beginDelivery(londonTime + 140_000, { retryCooldownMs: 120_000 })).toBeNull();

    store.close();
  });
});
