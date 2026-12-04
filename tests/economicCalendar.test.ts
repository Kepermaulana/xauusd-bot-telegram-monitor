import { describe, expect, it } from 'vitest';
import { evaluateBlackoutWindow, EconomicEvent } from '../src/engine/economicCalendar.js';
import { analyzeForensicWindow } from '../src/engine/forensicAnalyzer.js';
import { Candle, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import {
  formatDualWibMt5Clock,
  formatDualWibMt5Timestamp,
  normalizeForensicWindowInput,
} from '../src/utils/timeNormalizer.js';

describe('Asymmetric 2-Phase News Guard & TimeNormalizer (WIB / MT5 GMT+2)', () => {
  it('normalizes default forensic window to 20:20-20:40 WIB (15:20-15:40 MT5) and converts mt5 suffix', () => {
    const def = normalizeForensicWindowInput();
    expect(def.wibWindow).toBe('20:20-20:40');
    expect(def.mt5Window).toBe('15:20-15:40');
    expect(def.dualWindowLabel).toBe('20:20–20:40 WIB (15:20–15:40 Server MT5 FBS)');

    const fromMt5 = normalizeForensicWindowInput('15:20-15:40 mt5');
    expect(fromMt5.wibWindow).toBe('20:20-20:40');
    expect(fromMt5.mt5Window).toBe('15:20-15:40');
    expect(fromMt5.inputSource).toBe('MT5_SERVER');

    const fromFlag = normalizeForensicWindowInput('15:20-15:40', true);
    expect(fromFlag.wibWindow).toBe('20:20-20:40');
    expect(fromFlag.inputSource).toBe('MT5_SERVER');

    // 2026-12-04 20:35:00 WIB = 2026-12-04T13:35:00Z
    const t = Date.parse('2026-12-04T13:35:00Z');
    expect(formatDualWibMt5Clock(t)).toBe('20:35 WIB (15:35 MT5)');
    expect(formatDualWibMt5Timestamp(t)).toBe('2026-12-04 20:35:00 WIB (15:35 MT5)');
  });

  it('enforces Phase 1 Hard Blackout (T-15m to T+5m) and Phase 2 Post-News Window (T+5m to T+30m) around 20:30 WIB', () => {
    // 2026-12-04 20:30:00 WIB = 2026-12-04T13:30:00Z
    const releaseMs = Date.parse('2026-12-04T13:30:00Z');
    const events: EconomicEvent[] = [
      {
        id: 'nfp-2030',
        title: 'Non-Farm Employment Change',
        country: 'USD',
        impact: 'High',
        timeMs: releaseMs,
        timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
      },
    ];

    // 20:10 WIB (T-20m) -> CLEAR / AMAN
    const tMinus20 = evaluateBlackoutWindow(events, releaseMs - 20 * 60_000);
    expect(tMinus20.status).toBe('AMAN');
    expect(tMinus20.phase).toBe('CLEAR');
    expect(tMinus20.isBlackout).toBe(false);

    // 20:25 WIB (T-5m) -> HARD_BLACKOUT
    const tMinus5 = evaluateBlackoutWindow(events, releaseMs - 5 * 60_000);
    expect(tMinus5.status).toBe('NEWS_BLACKOUT');
    expect(tMinus5.phase).toBe('HARD_BLACKOUT');
    expect(tMinus5.isBlackout).toBe(true);

    // 20:32 WIB (T+2m) -> HARD_BLACKOUT
    const tPlus2 = evaluateBlackoutWindow(events, releaseMs + 2 * 60_000);
    expect(tPlus2.status).toBe('NEWS_BLACKOUT');
    expect(tPlus2.phase).toBe('HARD_BLACKOUT');
    expect(tPlus2.isBlackout).toBe(true);

    // 20:36 WIB (T+6m) -> POST_NEWS_WINDOW
    const tPlus6 = evaluateBlackoutWindow(events, releaseMs + 6 * 60_000);
    expect(tPlus6.status).toBe('POST_NEWS_MOMENTUM');
    expect(tPlus6.phase).toBe('POST_NEWS_WINDOW');
    expect(tPlus6.isBlackout).toBe(false);
    expect(tPlus6.isPostNewsWindow).toBe(true);
    expect(tPlus6.activePostNewsEvents).toHaveLength(1);

    // 21:05 WIB (T+35m) -> CLEAR / AMAN
    const tPlus35 = evaluateBlackoutWindow(events, releaseMs + 35 * 60_000);
    expect(tPlus35.status).toBe('AMAN');
    expect(tPlus35.phase).toBe('CLEAR');
    expect(tPlus35.isPostNewsWindow).toBe(false);
  });

  it('uses 20:20-20:40 WIB as default window in analyzeForensicWindow and supports "15:20-15:40 mt5"', () => {
    const t2020Wib = Date.parse('2026-12-04T13:20:00Z'); // 20:20 WIB = 15:20 MT5
    const h1: Candle[] = Array.from({ length: 24 }, (_, i) => ({
      timeMs: t2020Wib - (24 - i) * TIMEFRAME_MS.H1,
      open: 3630,
      high: 3636,
      low: 3628,
      close: 3634,
      volume: 500,
    }));
    const m15: Candle[] = Array.from({ length: 20 }, (_, i) => ({
      timeMs: t2020Wib - (20 - i) * TIMEFRAME_MS.M15,
      open: 3634,
      high: 3638,
      low: 3632,
      close: 3636,
      volume: 400,
    }));
    const m5: Candle[] = [
      ...Array.from({ length: 16 }, (_, i) => ({
        timeMs: t2020Wib - (16 - i) * TIMEFRAME_MS.M5,
        open: 3635,
        high: 3638,
        low: 3633,
        close: 3636,
        volume: 350,
      })),
      { timeMs: t2020Wib, open: 3636, high: 3648, low: 3635, close: 3646, volume: 1200 },
      {
        timeMs: t2020Wib + TIMEFRAME_MS.M5,
        open: 3646,
        high: 3678,
        low: 3645,
        close: 3675,
        volume: 2100,
      },
      {
        timeMs: t2020Wib + 2 * TIMEFRAME_MS.M5,
        open: 3675,
        high: 3700,
        low: 3674,
        close: 3698,
        volume: 2400,
      },
    ];

    const defaultReport = analyzeForensicWindow({
      symbol: 'XAUUSD',
      m1Candles: [],
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
    });
    expect(defaultReport.available).toBe(true);
    expect(defaultReport.windowLabel).toBe('20:20–20:40 WIB (15:20–15:40 Server MT5 FBS)');
    expect(defaultReport.anatomy.windowHigh).toBe(3700);

    const mt5Report = analyzeForensicWindow({
      symbol: 'XAUUSD',
      windowInput: '15:20-15:40 mt5',
      m1Candles: [],
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
    });
    expect(mt5Report.available).toBe(true);
    expect(mt5Report.windowLabel).toBe('20:20–20:40 WIB (15:20–15:40 Server MT5 FBS)');
    expect(mt5Report.anatomy.sweepLow).toBe(3635);
  });
});
