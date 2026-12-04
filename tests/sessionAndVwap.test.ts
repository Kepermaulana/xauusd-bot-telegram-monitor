import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import {
  evaluateTradingSession,
  getRequiredScoreForSession,
} from '../src/engine/sessionFilter.js';
import {
  computeIntradayVwapContext,
  evaluateVwapLocation,
} from '../src/indicators/vwapCalculator.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';

function makeSwingWave(
  count: number,
  startPrice: number,
  trendPerBar: number,
  tfMs: number,
  amplitude = 6,
  baseTimeMs = 1_760_000_000_000
): Candle[] {
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i / 10) * Math.PI * 2) * amplitude;
    const prevWave = Math.sin(((i - 1) / 10) * Math.PI * 2) * amplitude;
    const open = startPrice + i * trendPerBar + prevWave;
    const close = startPrice + i * trendPerBar + wave;
    return {
      timeMs: baseTimeMs + i * tfMs,
      open,
      high: Math.max(open, close) + 1.5,
      low: Math.min(open, close) - 1.5,
      close,
      volume: 500,
    };
  });
}

describe('Trading Session Classifier, Intraday VWAP & PDH/PDL Guard', () => {
  it('classifies Rollover Blackout (03:55-06:05 WIB), Asian Range (+10), Killzones, and Late NY (+5)', () => {
    // 2026-12-04 04:30 WIB = 2026-12-03T21:30:00Z
    const rollover = evaluateTradingSession(Date.parse('2026-12-03T21:30:00Z'));
    expect(rollover.session).toBe('ROLLOVER_BLACKOUT');
    expect(rollover.isBlackout).toBe(true);

    // 2026-12-04 09:30 WIB = 2026-12-04T02:30:00Z
    const asian = evaluateTradingSession(Date.parse('2026-12-04T02:30:00Z'));
    expect(asian.session).toBe('ASIAN_RANGE');
    expect(asian.isBlackout).toBe(false);
    expect(getRequiredScoreForSession(asian, 'balanced')).toBe(70);
    expect(getRequiredScoreForSession(asian, 'strict')).toBe(82);

    // 2026-12-04 15:10 WIB = 2026-12-04T08:10:00Z
    const london = evaluateTradingSession(Date.parse('2026-12-04T08:10:00Z'));
    expect(london.session).toBe('LONDON_KILLZONE');
    expect(getRequiredScoreForSession(london, 'balanced')).toBe(60);
    expect(getRequiredScoreForSession(london, 'strict')).toBe(75);

    // 2026-12-04 20:30 WIB = 2026-12-04T13:30:00Z
    const nyOverlap = evaluateTradingSession(Date.parse('2026-12-04T13:30:00Z'));
    expect(nyOverlap.session).toBe('NY_OVERLAP_KILLZONE');
    expect(getRequiredScoreForSession(nyOverlap, 'balanced')).toBe(60);

    // 2026-12-04 01:00 WIB = 2026-12-03T18:00:00Z
    const lateNy = evaluateTradingSession(Date.parse('2026-12-03T18:00:00Z'));
    expect(lateNy.session).toBe('LATE_NY');
    expect(getRequiredScoreForSession(lateNy, 'balanced')).toBe(65);
  });

  it('calculates Intraday VWAP (with zero-volume fallback=1), PDH/PDL, Asian High/Low, and blocks entry right before PDH/PDL', () => {
    // Candles on 2026-12-04 WIB (after 05:00 WIB)
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z'); // 06:00 WIB
    const m15: Candle[] = [
      // Zero volume should fallback cleanly to weight=1
      { timeMs: t0600Wib, open: 3740, high: 3744, low: 3738, close: 3742, volume: 0 }, // typical = 3741.333
      { timeMs: t0600Wib + TIMEFRAME_MS.M15, open: 3742, high: 3750, low: 3742, close: 3748, volume: 0 }, // typical = 3746.667
      // Forming candle (excluded from closed VWAP calculation)
      { timeMs: t0600Wib + 2 * TIMEFRAME_MS.M15, open: 3748, high: 3751, low: 3747, close: 3750, volume: 0 },
    ];

    const d1: Candle[] = [
      { timeMs: t0600Wib - 2 * TIMEFRAME_MS.D1, open: 3720, high: 3745, low: 3715, close: 3735, volume: 1000 },
      { timeMs: t0600Wib - TIMEFRAME_MS.D1, open: 3735, high: 3762.5, low: 3730.0, close: 3742, volume: 1200 },
      { timeMs: t0600Wib, open: 3742, high: 3751, low: 3738, close: 3750, volume: 500 },
    ];

    const vwapCtx = computeIntradayVwapContext({
      m15Candles: m15,
      d1Candles: d1,
      currentPrice: 3761.0,
    });

    expect(vwapCtx.vwap).toBeCloseTo(3744.0, 2);
    expect(vwapCtx.pricePosition).toBe('ABOVE');
    expect(vwapCtx.pdh).toBe(3762.5);
    expect(vwapCtx.pdl).toBe(3730.0);
    expect(vwapCtx.asianHigh).toBe(3750);
    expect(vwapCtx.asianLow).toBe(3738);

    // Price 3761.0 is only $1.50 below PDH 3762.5 (< 0.5 * ATR=4 -> 2.0) -> BUY blocked!
    const buyNearPdh = evaluateVwapLocation({
      side: 'BUY',
      price: 3761.0,
      atr14: 4.0,
      context: vwapCtx,
    });
    expect(buyNearPdh.blockedByOpposingDayLevel).toBe(true);
    expect(buyNearPdh.penaltyPoints).toBeGreaterThan(0);

    // Price 3731.2 is only $1.20 above PDL 3730.0 (< 0.5 * ATR=4 -> 2.0) -> SELL blocked!
    const sellNearPdl = evaluateVwapLocation({
      side: 'SELL',
      price: 3731.2,
      atr14: 4.0,
      context: vwapCtx,
    });
    expect(sellNearPdl.blockedByOpposingDayLevel).toBe(true);
  });

  it('blocks DecisionValidator auto-signal during ROLLOVER_BLACKOUT (03:55-06:05 WIB)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-rollover-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');

    const rolloverNowMs = Date.parse('2026-12-03T21:30:00Z'); // 04:30 WIB
    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 30,
    });

    const d1 = makeSwingWave(50, 2400, 3.0, TIMEFRAME_MS.D1, 10);
    const h4 = makeSwingWave(60, 2540, 1.8, TIMEFRAME_MS.H4, 8);
    const h1 = makeSwingWave(80, 2610, 0.5, TIMEFRAME_MS.H1, 4);
    h1[72] = { timeMs: h1[72].timeMs, open: 2646.5, high: 2647, low: 2645.0, close: 2646.0, volume: 500 };
    const m15 = makeSwingWave(80, 2658, -0.15, TIMEFRAME_MS.M15, 1.2);
    m15[77] = { timeMs: m15[77].timeMs, open: 2648.0, high: 2648.5, low: 2645.2, close: 2645.6, volume: 600 };
    m15[78] = { timeMs: m15[78].timeMs, open: 2645.3, high: 2649.5, low: 2645.0, close: 2649.0, volume: 900 };
    m15[79] = { timeMs: m15[79].timeMs, open: 2649.0, high: 2649.5, low: 2648.5, close: 2649.1, volume: 100 };

    const tick: MarketTick = {
      symbol: 'XAUUSD',
      bid: 2649.0,
      ask: 2649.2,
      spreadPoints: 20,
      timestampMs: rolloverNowMs,
    };

    const check = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick,
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: rolloverNowMs,
    });

    expect(check.validation.session.session).toBe('ROLLOVER_BLACKOUT');
    expect(check.validation.gate1Calendar.passed).toBe(false);
    expect(check.emittedSignal).toBeNull();
    expect(check.validation.decision).toBe('WAIT_AND_SEE');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
