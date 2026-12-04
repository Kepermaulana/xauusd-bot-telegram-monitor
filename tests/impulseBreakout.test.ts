import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatAnalisaMessage, format3StageSignalNotification } from '../src/bot/formatters.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { analyzeForensicWindow } from '../src/engine/forensicAnalyzer.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';

function makeFlatSeries(
  count: number,
  basePrice: number,
  startTimeMs: number,
  tfMs: number,
  rangeHalf = 1.1,
  driftPerBar = 0.05
): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin(i * 0.6) * 0.4;
    const open = basePrice + i * driftPerBar + wave;
    const close = open + (i % 2 === 0 ? 0.3 : -0.2);
    return {
      timeMs: startTimeMs + i * tfMs,
      open,
      high: Math.max(open, close) + rangeHalf,
      low: Math.min(open, close) - rangeHalf,
      close,
      volume: 450,
    };
  });
}

describe('Early Impulse Breakout (Tier 2B), Overextension Guard & Forensic Window (3636 -> 3700)', () => {
  it('triggers EARLY IMPULSE BUY around 3644 during London Killzone (15:25 WIB) with 0.5% risk and RRR >= 1:2', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'impulse-buy-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('NEUTRAL');

    // 2026-12-04 15:25:05 WIB = 2026-12-04T08:25:05Z (just after 15:20-15:25 M5 candle closed)
    const nowMs = Date.parse('2026-12-04T08:25:05Z');
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z'); // 06:00 WIB

    const d1 = makeFlatSeries(40, 3600, nowMs - 40 * TIMEFRAME_MS.D1, TIMEFRAME_MS.D1, 8.0, 0.8);
    const h4 = makeFlatSeries(60, 3620, nowMs - 60 * TIMEFRAME_MS.H4, TIMEFRAME_MS.H4, 4.5, 0.25);
    const h1 = makeFlatSeries(80, 3628, nowMs - 80 * TIMEFRAME_MS.H1, TIMEFRAME_MS.H1, 3.2, 0.12);

    // M15 Asian session candles (06:00 - 15:00 WIB) establishing Asian High 3642.0 & Asian Low 3636.0
    const m15: Candle[] = [];
    for (let i = 0; i < 38; i++) {
      const t = t0600Wib + i * TIMEFRAME_MS.M15;
      const isAsian = i <= 31;
      const open = isAsian ? 3638.5 : 3639.0;
      const close = isAsian ? 3639.2 : 3639.8;
      m15.push({
        timeMs: t,
        open,
        high: isAsian ? 3642.0 : 3641.2,
        low: isAsian ? 3636.0 : 3637.5,
        close,
        volume: 500,
      });
    }
    // Forming M15 candle at 15:15 WIB
    m15.push({
      timeMs: Date.parse('2026-12-04T08:15:00Z'),
      open: 3639.8,
      high: 3644.5,
      low: 3639.5,
      close: 3644.2,
      volume: 850,
    });

    // M5 candles ending with 15:20-15:25 WIB breakout candle closing at 3644.2 above Asian High 3642.0
    const m5Start = Date.parse('2026-12-04T08:20:00Z') - 29 * TIMEFRAME_MS.M5;
    const m5: Candle[] = [];
    for (let i = 0; i < 29; i++) {
      const t = m5Start + i * TIMEFRAME_MS.M5;
      // Normal M5 ATR ~ 2.4 early, then 6-bar compression (range ~ 1.2) before breakout
      const inCompression = i >= 23;
      const rangeHalf = inCompression ? 0.55 : 1.15;
      const open = 3639.2;
      const close = 3639.6;
      m5.push({
        timeMs: t,
        open,
        high: open + rangeHalf,
        low: i === 22 ? 3635.4 : open - rangeHalf, // brief liquidity sweep below Asian Low 3636.0
        close,
        volume: inCompression ? 400 : 500,
      });
    }
    // Bar 29 (15:20-15:25 WIB closed candle): range = 3.60 (~1.9x ATR), Body Efficiency = 2.90/3.60 = 0.81
    m5.push({
      timeMs: Date.parse('2026-12-04T08:20:00Z'),
      open: 3640.6,
      high: 3643.8,
      low: 3640.2,
      close: 3643.5,
      volume: 1650,
    });

    // Feed live tick velocity spike & bullish net tick pressure
    const tickAnalyzer = new TickMicrostructureAnalyzer();
    // Baseline: 1 tick per 2 minutes over last 15 mins (~7 ticks)
    for (let i = 14; i >= 2; i -= 2) {
      tickAnalyzer.recordTick({
        bid: 3640.0,
        ask: 3640.2,
        spreadPoints: 20,
        timestampMs: nowMs - i * 60_000,
      });
    }
    // Recent 60s spike: 18 upward ticks (velocityRatio > 1.5x, pressure > +0.30)
    for (let i = 0; i < 18; i++) {
      const p = roundPriceOffset(3641.2 + i * 0.17);
      tickAnalyzer.recordTick({
        bid: p,
        ask: p + 0.2,
        spreadPoints: 20,
        timestampMs: nowMs - (18 - i) * 2000,
      });
    }

    const tick: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3643.5,
      ask: 3643.7,
      spreadPoints: 20,
      timestampMs: nowMs,
    };

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      tickAnalyzer,
      cooldownMinutes: 30,
    });

    const result = await validator.validate({
      symbol: 'XAUUSD',
      tick,
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs,
    });

    expect(result.overextension.isOverextended).toBe(false);
    expect(result.earlyImpulse.triggered).toBe(true);
    expect(result.earlyImpulse.side).toBe('BUY');
    expect(result.earlyImpulse.bodyEfficiency).toBeGreaterThanOrEqual(0.68);
    expect(result.tier).toBe('TIER_2B_EARLY_IMPULSE');
    expect(result.decision).toBe('BUY');
    expect(result.decisionLabel).toBe('EARLY IMPULSE BUY');
    expect(result.effectiveRiskPercent).toBe(0.5);
    expect(result.signal).not.toBeNull();
    expect(result.signal!.rrr).toBeGreaterThanOrEqual(2.0);

    const notifHtml = format3StageSignalNotification(result, 0.01);
    expect(notifHtml).toContain('EARLY IMPULSE BUY');
    expect(notifHtml).toContain('TIER 2B: MOMENTUM EXPANSION');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('blocks BUY with OVEREXTENDED status when price surges to 3696 (> 2.5x H1 ATR from VWAP)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'overextended-3696-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');

    // 2026-12-04 15:40:05 WIB = 2026-12-04T08:40:05Z
    const nowMs = Date.parse('2026-12-04T08:40:05Z');
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z');

    // Uptrend D1/H4/H1 with H1 ATR(14) ~ 7.5
    const d1 = makeFlatSeries(40, 3550, nowMs - 40 * TIMEFRAME_MS.D1, TIMEFRAME_MS.D1, 10, 2.5);
    const h4 = makeFlatSeries(60, 3600, nowMs - 60 * TIMEFRAME_MS.H4, TIMEFRAME_MS.H4, 6, 1.2);
    const h1 = makeFlatSeries(80, 3605, nowMs - 80 * TIMEFRAME_MS.H1, TIMEFRAME_MS.H1, 3.6, 0.5);

    // M15 Asian session around 3638, then vertical 15:20-15:40 surge to 3696 (VWAP stays ~3643)
    const m15: Candle[] = [];
    for (let i = 0; i < 38; i++) {
      m15.push({
        timeMs: t0600Wib + i * TIMEFRAME_MS.M15,
        open: 3638,
        high: 3641,
        low: 3636,
        close: 3639,
        volume: 500,
      });
    }
    // 15:30 closed bar jumping to 3695
    m15.push({
      timeMs: Date.parse('2026-12-04T08:30:00Z'),
      open: 3642,
      high: 3696,
      low: 3641,
      close: 3695,
      volume: 1800,
    });
    // Forming bar at 15:45
    m15.push({
      timeMs: Date.parse('2026-12-04T08:45:00Z'),
      open: 3695,
      high: 3697,
      low: 3694,
      close: 3696,
      volume: 200,
    });

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 15; i++) {
      tickAnalyzer.recordTick({
        bid: 3694 + i * 0.14,
        ask: 3694.2 + i * 0.14,
        spreadPoints: 20,
        timestampMs: nowMs - (15 - i) * 2000,
      });
    }

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      tickAnalyzer,
      cooldownMinutes: 30,
    });

    const check = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: {
        symbol: 'XAUUSD',
        bid: 3696.0,
        ask: 3696.2,
        spreadPoints: 20,
        timestampMs: nowMs,
      },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs,
    });

    expect(check.validation.overextension.isOverextended).toBe(true);
    expect(check.validation.overextension.blockedSide).toBe('BUY');
    expect(check.validation.overextension.banner).toContain('OVEREXTENDED');
    expect(check.validation.decision).not.toBe('BUY');
    expect(check.validation.signal).toBeNull();
    expect(check.emittedSignal).toBeNull();
    expect(check.overextendedAlertMessage).toContain('OVEREXTENDED');

    const analisaHtml = formatAnalisaMessage(check.validation, 0.01);
    expect(analisaHtml).toContain('OVEREXTENDED');
    expect(analisaHtml).toContain('DILARANG KEJAR HARGA');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('dissects 15:20-15:40 WIB (3636 -> 3700) window in Forensic Analyzer', () => {
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z');
    const t1520Wib = Date.parse('2026-12-04T08:20:00Z');

    const h1 = makeFlatSeries(40, 3620, t1520Wib - 40 * TIMEFRAME_MS.H1, TIMEFRAME_MS.H1, 3.0, 0.3);
    const m15: Candle[] = [];
    for (let i = 0; i < 38; i++) {
      m15.push({
        timeMs: t0600Wib + i * TIMEFRAME_MS.M15,
        open: 3639,
        high: 3642.0,
        low: 3637.0,
        close: 3639.5,
        volume: 500,
      });
    }

    // M5 candles before & inside 15:20-15:40 WIB
    const m5: Candle[] = [];
    for (let i = 20; i >= 1; i--) {
      m5.push({
        timeMs: t1520Wib - i * TIMEFRAME_MS.M5,
        open: 3639,
        high: 3641.0,
        low: 3637.5,
        close: 3639.5,
        volume: 420,
      });
    }
    // 15:20 -> sweep 3636 then close 3644.5 (breaks Asian High 3642.0)
    m5.push({
      timeMs: t1520Wib,
      open: 3638.5,
      high: 3645.0,
      low: 3636.0,
      close: 3644.5,
      volume: 1400,
    });
    // 15:25 -> 3644.5 to 3662.0
    m5.push({
      timeMs: t1520Wib + TIMEFRAME_MS.M5,
      open: 3644.5,
      high: 3663.0,
      low: 3644.0,
      close: 3662.0,
      volume: 1900,
    });
    // 15:30 -> 3662.0 to 3688.0 (max acceleration bar)
    m5.push({
      timeMs: t1520Wib + 2 * TIMEFRAME_MS.M5,
      open: 3662.0,
      high: 3689.5,
      low: 3661.5,
      close: 3688.0,
      volume: 2600,
    });
    // 15:35 -> 3688.0 to 3700.0
    m5.push({
      timeMs: t1520Wib + 3 * TIMEFRAME_MS.M5,
      open: 3688.0,
      high: 3700.0,
      low: 3687.0,
      close: 3699.0,
      volume: 2100,
    });

    const report = analyzeForensicWindow({
      symbol: 'XAUUSD',
      windowInput: '15:20-15:40',
      m1Candles: [],
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
    });

    expect(report.available).toBe(true);
    expect(report.granularityUsed).toBe('M5');
    expect(report.anatomy.sweepLow).toBe(3636.0);
    expect(report.anatomy.windowHigh).toBe(3700.0);
    expect(report.anatomy.totalRangeUsd).toBe(64.0);
    expect(report.structure.preMidpointSweep.detected).toBe(true);
    expect(report.structure.breakoutBos.detected).toBe(true);
    expect(report.structure.breakoutBos.breakClosePrice).toBe(3644.5);
    expect(report.optimalMath.optimalEntryPrice).toBe(3644.5);
    expect(report.optimalMath.rrr).toBeGreaterThanOrEqual(2.0);
    expect(report.optimalMath.reachedOverextendedInWindow).toBe(true);
  });
});

function roundPriceOffset(val: number): number {
  return Math.round(val * 100) / 100;
}
