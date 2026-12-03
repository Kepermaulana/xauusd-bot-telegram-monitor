import { describe, expect, it } from 'vitest';
import {
  FeedHealthMonitor,
  isGoldMarketClosedWib,
} from '../src/providers/feedHealthMonitor.js';

describe('FeedHealthMonitor — Stale Price Guard & Weekend Market Hours', () => {
  it('detects weekend gold market closure (Saturday 04:00 WIB to Monday 05:00 WIB)', () => {
    // 2026-12-05 is Saturday; 03:59 WIB = 2026-12-04T20:59:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-04T20:59:00Z'))).toBe(false);
    // Saturday 04:00 WIB = 2026-12-04T21:00:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-04T21:00:00Z'))).toBe(true);
    // Sunday 12:00 WIB = 2026-12-06T05:00:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-06T05:00:00Z'))).toBe(true);
    // Monday 04:59 WIB = 2026-12-06T21:59:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-06T21:59:00Z'))).toBe(true);
    // Monday 05:00 WIB = 2026-12-06T22:00:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-06T22:00:00Z'))).toBe(false);
    // Thursday 18:50 WIB = 2026-12-03T11:50:00Z
    expect(isGoldMarketClosedWib(Date.parse('2026-12-03T11:50:00Z'))).toBe(false);
  });

  it('blocks signals when price is stale (> 60s), throttles stale alert to 15 min, and emits recovery alert', () => {
    const t0 = Date.parse('2026-12-03T11:00:00Z'); // Thursday 18:00 WIB (market open)
    const monitor = new FeedHealthMonitor({
      providerName: 'metaapi',
      symbol: 'XAUUSD',
      staleSeconds: 60,
      alertCooldownMinutes: 15,
      startedAtMs: t0,
    });

    monitor.recordTick({ timestampMs: t0, symbol: 'XAUUSD' });
    const freshEval = monitor.evaluate(t0 + 10_000);
    expect(freshEval.status).toBe('HEALTHY');
    expect(freshEval.signalBlocked).toBe(false);
    expect(freshEval.shouldSendStaleAlert).toBe(false);

    // 65 seconds without new tick -> STALE_DISCONNECTED, signal blocked, 1st stale alert
    const staleEval1 = monitor.evaluate(t0 + 65_000);
    expect(staleEval1.status).toBe('STALE_DISCONNECTED');
    expect(staleEval1.signalBlocked).toBe(true);
    expect(staleEval1.shouldSendStaleAlert).toBe(true);

    // 5 minutes later -> still stale, blocked, alert suppressed by 15-min cooldown
    const staleEval2 = monitor.evaluate(t0 + 5 * 60_000);
    expect(staleEval2.status).toBe('STALE_DISCONNECTED');
    expect(staleEval2.signalBlocked).toBe(true);
    expect(staleEval2.shouldSendStaleAlert).toBe(false);

    // 16 minutes after 1st alert -> stale alert allowed again
    const staleEval3 = monitor.evaluate(t0 + 65_000 + 15 * 60_000);
    expect(staleEval3.shouldSendStaleAlert).toBe(true);

    // New tick arrives -> HEALTHY, signal unblocked, recovery alert emitted
    const recoverTime = t0 + 17 * 60_000;
    monitor.recordTick({ timestampMs: recoverTime, symbol: 'XAUUSD' });
    const recoverEval = monitor.evaluate(recoverTime);
    expect(recoverEval.status).toBe('HEALTHY');
    expect(recoverEval.signalBlocked).toBe(false);
    expect(recoverEval.shouldSendRecoveredAlert).toBe(true);
  });

  it('does not trigger stale disconnect alert spam during weekend market closure', () => {
    const fridayNight = Date.parse('2026-12-04T20:30:00Z'); // Saturday 03:30 WIB
    const monitor = new FeedHealthMonitor({
      providerName: 'mt5_bridge',
      symbol: 'XAUUSDm',
      staleSeconds: 60,
      startedAtMs: fridayNight,
    });
    monitor.recordTick({ timestampMs: fridayNight, symbol: 'XAUUSDm' });

    // Saturday 05:00 WIB -> market closed (not stale alert!)
    const weekendEval = monitor.evaluate(Date.parse('2026-12-04T22:00:00Z'));
    expect(weekendEval.status).toBe('MARKET_CLOSED');
    expect(weekendEval.marketClosed).toBe(true);
    expect(weekendEval.signalBlocked).toBe(true);
    expect(weekendEval.shouldSendStaleAlert).toBe(false);
  });
});
