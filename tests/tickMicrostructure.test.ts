import { describe, expect, it } from 'vitest';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';

describe('TickMicrostructureAnalyzer — Ring Buffer, Velocity, Pressure & Spread Anomaly', () => {
  it('caps ring buffer strictly at max 300 ticks without memory growth', () => {
    const analyzer = new TickMicrostructureAnalyzer(300);
    const baseMs = 1_760_100_000_000;

    for (let i = 0; i < 450; i++) {
      analyzer.recordTick({
        bid: 3700 + i * 0.01,
        ask: 3700.2 + i * 0.01,
        spreadPoints: 20,
        timestampMs: baseMs + i * 1000,
      });
    }

    expect(analyzer.getCapacity()).toBe(300);
    expect(analyzer.getBufferSize()).toBe(300);
  });

  it('computes tick velocityRatio and bullish/bearish Net Tick Pressure accurately', () => {
    const analyzer = new TickMicrostructureAnalyzer(300);
    const nowMs = 1_760_100_900_000;

    // 14 baseline ticks spread across previous 14 minutes (1 tick/min)
    for (let m = 14; m >= 2; m--) {
      analyzer.recordTick({
        bid: 3700.0,
        ask: 3700.2,
        spreadPoints: 20,
        timestampMs: nowMs - m * 60_000,
      });
    }

    // 10 rising ticks in the last 60 seconds -> high velocity & strong bullish pressure
    for (let s = 50; s >= 5; s -= 5) {
      const step = (55 - s) * 0.05;
      analyzer.recordTick({
        bid: 3700.0 + step,
        ask: 3700.2 + step,
        spreadPoints: 20,
        timestampMs: nowMs - s * 1000,
      });
    }

    const snap = analyzer.analyze({ maxSpreadPoints: 45, nowMs });
    expect(snap.ticksLast60s).toBe(10);
    expect(snap.velocityRatio).toBeGreaterThanOrEqual(1.2);
    expect(snap.velocityLabel).toBe('Aktif');
    expect(snap.netTickPressure).toBeGreaterThan(0.2);
    expect(snap.pressureLabel).toBe('Bullish');

    const buyCheck = analyzer.evaluateDirection('BUY', snap);
    expect(buyCheck.confirmed).toBe(true);
    expect(buyCheck.bonusPoints).toBe(5);
    expect(buyCheck.opposed).toBe(false);

    const sellCheck = analyzer.evaluateDirection('SELL', snap);
    expect(sellCheck.opposed).toBe(true);
    expect(sellCheck.bonusPoints).toBe(0);
  });

  it('blocks SPREAD_ANOMALY when current spread exceeds 1.8x 15-min median even below MAX_SPREAD_POINTS', () => {
    const analyzer = new TickMicrostructureAnalyzer(300);
    const nowMs = 1_760_100_900_000;

    // Normal broker spread around 15 pts over 10 ticks
    for (let i = 10; i >= 1; i--) {
      analyzer.recordTick({
        bid: 3710.0,
        ask: 3710.15,
        spreadPoints: 15,
        timestampMs: nowMs - i * 10_000,
      });
    }

    // Sudden broker spread spike to 32 pts (still < MAX_SPREAD_POINTS=45, but > 1.8 * 15 = 27)
    analyzer.recordTick({
      bid: 3710.0,
      ask: 3710.32,
      spreadPoints: 32,
      timestampMs: nowMs,
    });

    const snap = analyzer.analyze({ maxSpreadPoints: 45, nowMs });
    expect(snap.medianSpreadPoints).toBe(15);
    expect(snap.currentSpreadPoints).toBe(32);
    expect(snap.isSpreadAnomaly).toBe(true);
    expect(snap.spreadAnomalyReason).toMatch(/1\.8x median/);
  });
});
