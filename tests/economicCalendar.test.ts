import { describe, expect, it } from 'vitest';
import { formatNewsMessage } from '../src/bot/formatters.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import {
  classifyUsdNewsEvent,
  EconomicCalendarService,
  EconomicEvent,
  evaluateBlackoutWindow,
  parseCalendarFeedItems,
  parseCalendarItem,
} from '../src/engine/economicCalendar.js';
import { analyzeForensicWindow } from '../src/engine/forensicAnalyzer.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import { formatDualWibMt5Clock, formatDualWibMt5Timestamp, normalizeForensicWindowInput } from '../src/utils/timeNormalizer.js';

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

    // 17:10 WIB (T-200m) -> CLEAR / AMAN
    const tMinus200 = evaluateBlackoutWindow(events, releaseMs - 200 * 60_000);
    expect(tMinus200.status).toBe('AMAN');
    expect(tMinus200.phase).toBe('CLEAR');
    expect(tMinus200.isBlackout).toBe(false);
    expect(tMinus200.isPreNewsPositioning).toBe(false);
    expect(tMinus200.isPreNewsCutoff).toBe(false);

    // 18:30 WIB (T-120m) -> Phase 0 PRE_NEWS_POSITIONING
    const tMinus120 = evaluateBlackoutWindow(events, releaseMs - 120 * 60_000);
    expect(tMinus120.status).toBe('PRE_NEWS_POSITIONING');
    expect(tMinus120.phase).toBe('PRE_NEWS_POSITIONING');
    expect(tMinus120.isPreNewsPositioning).toBe(true);
    expect(tMinus120.isBlackout).toBe(false);

    // 20:10 WIB (T-20m) -> Phase 1A PRE_NEWS_CUTOFF
    const tMinus20 = evaluateBlackoutWindow(events, releaseMs - 20 * 60_000);
    expect(tMinus20.status).toBe('PRE_NEWS_CUTOFF');
    expect(tMinus20.phase).toBe('PRE_NEWS_CUTOFF');
    expect(tMinus20.isPreNewsCutoff).toBe(true);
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

function makeTrendWave(
  count: number,
  endTimeMs: number,
  startPrice: number,
  stepPerBar: number,
  tfMs: number,
  amp = 4
): Candle[] {
  const startMs = endTimeMs - (count - 1) * tfMs;
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i / 10) * Math.PI * 2) * amp;
    const prevWave = Math.sin(((i - 1) / 10) * Math.PI * 2) * amp;
    const open = startPrice + i * stepPerBar + prevWave;
    const close = startPrice + i * stepPerBar + wave;
    return {
      timeMs: startMs + i * tfMs,
      open,
      high: Math.max(open, close) + 1.5,
      low: Math.min(open, close) - 1.5,
      close,
      volume: 500,
    };
  });
}

describe('Comprehensive XAU-Sensitive USD News Promotion, Compact Guard & /news Formatting', () => {
  it('promotes Tier-1 USD Medium & High news (Core PCE, Initial Jobless Claims, CPI, PPI, Retail Sales, GDP) to TIER1_HIGH with full 4-phase protection', () => {
    const friday2030 = Date.parse('2026-12-04T13:30:00Z'); // Friday 20:30 WIB
    const thursday2030 = Date.parse('2026-12-03T13:30:00Z'); // Thursday 20:30 WIB

    const corePceItem = parseCalendarItem({
      title: 'Core PCE Price Index m/m',
      country: 'USD',
      date: '2026-12-04T13:30:00Z',
      impact: 'High',
      forecast: '0.3%',
    });
    expect(corePceItem).not.toBeNull();
    expect(corePceItem!.effectiveTier).toBe('TIER1_HIGH');

    // Verify 4 phases on Core PCE (Friday 20:30 WIB)
    expect(evaluateBlackoutWindow([corePceItem!], friday2030 - 120 * 60_000).status).toBe(
      'PRE_NEWS_POSITIONING'
    );
    expect(evaluateBlackoutWindow([corePceItem!], friday2030 - 30 * 60_000).status).toBe(
      'PRE_NEWS_CUTOFF'
    );
    expect(evaluateBlackoutWindow([corePceItem!], friday2030 - 15 * 60_000).status).toBe(
      'NEWS_BLACKOUT'
    );
    expect(evaluateBlackoutWindow([corePceItem!], friday2030 + 6 * 60_000).status).toBe(
      'POST_NEWS_MOMENTUM'
    );

    // Initial Jobless Claims (Thursday 20:30 WIB, raw impact: Medium) -> promoted to TIER1_HIGH & blocks at 20:25 WIB
    const joblessItem = parseCalendarItem({
      title: 'Initial Jobless Claims',
      country: 'USD',
      date: '2026-12-03T13:30:00Z',
      impact: 'Medium',
      forecast: '215K',
    });
    expect(joblessItem!.effectiveTier).toBe('TIER1_HIGH');
    const jobless2025 = evaluateBlackoutWindow([joblessItem!], thursday2030 - 5 * 60_000);
    expect(jobless2025.status).toBe('NEWS_BLACKOUT');
    expect(jobless2025.isBlackout).toBe(true);
    expect(jobless2025.activeBlackoutEvents[0].effectiveTier).toBe('TIER1_HIGH');

    // CPI, PPI, Retail Sales, and GDP (even with raw Medium impact) -> all TIER1_HIGH & full 4 phases
    for (const title of ['CPI m/m', 'PPI m/m', 'Retail Sales m/m', 'Advance GDP q/q']) {
      const ev = parseCalendarItem({
        title,
        country: 'USD',
        date: '2026-12-04T13:30:00Z',
        impact: 'Medium',
      });
      expect(ev!.effectiveTier).toBe('TIER1_HIGH');
      expect(evaluateBlackoutWindow([ev!], friday2030 - 90 * 60_000).status).toBe(
        'PRE_NEWS_POSITIONING'
      );
      expect(evaluateBlackoutWindow([ev!], friday2030 - 30 * 60_000).status).toBe(
        'PRE_NEWS_CUTOFF'
      );
      expect(evaluateBlackoutWindow([ev!], friday2030 - 5 * 60_000).status).toBe('NEWS_BLACKOUT');
      expect(evaluateBlackoutWindow([ev!], friday2030 + 10 * 60_000).status).toBe(
        'POST_NEWS_MOMENTUM'
      );
    }

    // ADP Non-Farm (Medium) -> TIER2_MODERATE, whereas Non-Farm Payrolls (Medium) -> TIER1_HIGH
    expect(classifyUsdNewsEvent('ADP Non-Farm Employment Change', 'USD', 'Medium')).toBe(
      'TIER2_MODERATE'
    );
    expect(classifyUsdNewsEvent('Non-Farm Payrolls', 'USD', 'Medium')).toBe('TIER1_HIGH');
  });

  it('enforces Compact News Guard for UoM Consumer Sentiment (TIER2_MODERATE) and ignores Natural Gas Storage noise (NONE)', async () => {
    // Friday 22:00 WIB = 2026-12-04T15:00:00Z
    const uomReleaseMs = Date.parse('2026-12-04T15:00:00Z');
    // Thursday 21:30 WIB = 2026-12-03T14:30:00Z
    const natGasMs = Date.parse('2026-12-03T14:30:00Z');

    const uomParsed = parseCalendarItem({
      title: 'Prelim UoM Consumer Sentiment',
      country: 'USD',
      date: '2026-12-04T15:00:00Z',
      impact: 'Medium',
      forecast: '73.2',
    });
    expect(uomParsed!.effectiveTier).toBe('TIER2_MODERATE');

    // Noise events (Medium or Low) -> effectiveTier: NONE and ignored
    const natGasParsed = parseCalendarItem({
      title: 'Natural Gas Storage',
      country: 'USD',
      date: '2026-12-03T14:30:00Z',
      impact: 'Medium',
    });
    expect(natGasParsed!.effectiveTier).toBe('NONE');
    expect(classifyUsdNewsEvent('Crude Oil Inventories', 'USD', 'Medium')).toBe('NONE');
    expect(classifyUsdNewsEvent('Wholesale Inventories m/m', 'USD', 'Medium')).toBe('NONE');
    expect(classifyUsdNewsEvent('Existing Home Sales', 'USD', 'Low')).toBe('NONE');

    const feedFiltered = parseCalendarFeedItems([
      {
        title: 'Natural Gas Storage',
        country: 'USD',
        date: '2026-12-03T14:30:00Z',
        impact: 'Medium',
      },
      {
        title: 'Prelim UoM Consumer Sentiment',
        country: 'USD',
        date: '2026-12-04T15:00:00Z',
        impact: 'Medium',
      },
    ]);
    expect(feedFiltered).toHaveLength(1);
    expect(feedFiltered[0].title).toBe('Prelim UoM Consumer Sentiment');

    // Natural Gas Storage at 21:25 WIB (T-5m) -> CLEAR / AMAN, signals NOT blocked
    const natGasCheck = evaluateBlackoutWindow([natGasParsed!], natGasMs - 5 * 60_000);
    expect(natGasCheck.status).toBe('AMAN');
    expect(natGasCheck.isBlackout).toBe(false);
    expect(natGasCheck.todaysHighImpactUsdEvents).toHaveLength(0);

    // UoM Consumer Sentiment (22:00 WIB):
    // 1. At 21:30 WIB (T-30m) -> NOT blocked (no 45m cutoff for Tier-2)
    const uom2130 = evaluateBlackoutWindow([uomParsed!], uomReleaseMs - 30 * 60_000);
    expect(uom2130.status).toBe('AMAN');
    expect(uom2130.isBlackout).toBe(false);
    expect(uom2130.isPreNewsCutoff).toBe(false);

    // 2. At 21:55 WIB (T-5m) -> BLOCKED (strict T-10m..T+5m blackout)
    const uom2155 = evaluateBlackoutWindow([uomParsed!], uomReleaseMs - 5 * 60_000);
    expect(uom2155.status).toBe('NEWS_BLACKOUT');
    expect(uom2155.phase).toBe('HARD_BLACKOUT');
    expect(uom2155.isBlackout).toBe(true);

    // 3. Verify DecisionValidator respects Tier-2 Compact Guard:
    //    - 21:30 WIB (T-30m) allows BUY
    //    - 21:55 WIB (T-5m) blocks with NEWS_BLACKOUT
    //    - 22:06 WIB (T+6m) blocks if spread > 1.5x median, allows if spread normal
    const calendarSvc = new EconomicCalendarService({ injectedEvents: [uomParsed!] });
    const macroStore = new MacroContextStore();
    macroStore.setFedStance('DOVISH');

    const t2130 = uomReleaseMs - 30 * 60_000;
    const d1 = makeTrendWave(50, t2130, 2400, 3.0, TIMEFRAME_MS.D1, 10);
    const h4 = makeTrendWave(60, t2130, 2540, 1.8, TIMEFRAME_MS.H4, 8);
    const h1 = makeTrendWave(80, t2130, 2610, 0.5, TIMEFRAME_MS.H1, 4);
    h1[70] = { timeMs: h1[70].timeMs, open: 2648, high: 2649, low: 2647, close: 2647.5, volume: 400 };
    h1[71] = { timeMs: h1[71].timeMs, open: 2647.5, high: 2648, low: 2646, close: 2646.5, volume: 400 };
    h1[72] = { timeMs: h1[72].timeMs, open: 2646.5, high: 2647, low: 2645.0, close: 2646.0, volume: 500 };
    h1[73] = { timeMs: h1[73].timeMs, open: 2646.0, high: 2649, low: 2646.0, close: 2648.5, volume: 450 };
    h1[74] = { timeMs: h1[74].timeMs, open: 2648.5, high: 2651, low: 2648.0, close: 2650.0, volume: 450 };

    const m15 = makeTrendWave(80, t2130, 2658, -0.15, TIMEFRAME_MS.M15, 1.2);
    m15[77] = { timeMs: m15[77].timeMs, open: 2648.0, high: 2648.5, low: 2645.2, close: 2645.6, volume: 600 };
    m15[78] = { timeMs: m15[78].timeMs, open: 2645.3, high: 2649.5, low: 2645.0, close: 2649.0, volume: 900 };
    m15[79] = { timeMs: m15[79].timeMs, open: 2649.0, high: 2649.5, low: 2648.5, close: 2649.1, volume: 100 };

    const micro = new TickMicrostructureAnalyzer();
    const t2206 = uomReleaseMs + 6 * 60_000;
    for (let i = 0; i < 6; i++) {
      micro.recordTick({
        bid: 2649.0,
        ask: 2649.2,
        spreadPoints: 20,
        timestampMs: t2206 - (6 - i) * 30_000,
      });
    }

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendarSvc,
      tickAnalyzer: micro,
      cooldownMinutes: 30,
    });

    const tickAt2130: MarketTick = {
      symbol: 'XAUUSD',
      bid: 2649.0,
      ask: 2649.2,
      spreadPoints: 20,
      timestampMs: t2130,
    };
    const res2130 = await validator.validate({
      symbol: 'XAUUSD',
      tick: tickAt2130,
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2130,
    });
    expect(res2130.gate1Calendar.passed).toBe(true);
    expect(res2130.decision).toBe('BUY');
    expect(res2130.signal).not.toBeNull();

    const t2155 = uomReleaseMs - 5 * 60_000;
    const res2155 = await validator.validate({
      symbol: 'XAUUSD',
      tick: { ...tickAt2130, timestampMs: t2155 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2155,
    });
    expect(res2155.isNewsBlackout).toBe(true);
    expect(res2155.gate1Calendar.detail).toContain('Compact Guard T-10m s/d T+5m');
    expect(res2155.signal).toBeNull();

    // Keep forming M15 candle anchored to current 22:00-22:15 window for t2206 evaluation
    const m15At2206 = [
      ...m15.slice(0, 79),
      { ...m15[79], timeMs: uomReleaseMs },
    ];

    // Post-release 22:06 WIB (T+6m): wide spread (33 pts > 1.5x 20 pts median) blocks; normal spread (20 pts) passes
    micro.recordTick({ bid: 2649.0, ask: 2649.33, spreadPoints: 33, timestampMs: t2206 });
    const res2206Wide = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.33, spreadPoints: 33, timestampMs: t2206 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15At2206,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2206,
    });
    expect(res2206Wide.gate1Calendar.passed).toBe(false);
    expect(res2206Wide.gate1Calendar.detail).toContain('Spread pasca-rilis');
    expect(res2206Wide.signal).toBeNull();

    micro.recordTick({ bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t2206 + 5_000 });
    const res2206Normal = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t2206 + 5_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15At2206,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2206 + 5_000,
    });
    expect(res2206Normal.gate1Calendar.passed).toBe(true);
    expect(res2206Normal.signal).not.toBeNull();
  });

  it('formats /news with TIER-1 HIGH & TIER-2 PROMOTED badges, dual WIB/MT5 timestamps, phase statuses, and weekend preview', () => {
    const friday1830Wib = Date.parse('2026-12-04T11:30:00Z'); // 18:30 WIB
    const events = parseCalendarFeedItems([
      {
        title: 'Initial Jobless Claims',
        country: 'USD',
        date: '2026-12-04T10:30:00Z', // 17:30 WIB (done by 18:30)
        impact: 'Medium',
      },
      {
        title: 'Core PCE Price Index m/m',
        country: 'USD',
        date: '2026-12-04T13:30:00Z', // 20:30 WIB (Pre-News Window at 18:30)
        impact: 'Medium',
        forecast: '0.3%',
      },
      {
        title: 'UoM Consumer Sentiment',
        country: 'USD',
        date: '2026-12-04T15:00:00Z', // 22:00 WIB
        impact: 'Medium',
        forecast: '73.5',
      },
      {
        title: 'Natural Gas Storage',
        country: 'USD',
        date: '2026-12-04T14:30:00Z', // noise, must not appear
        impact: 'Medium',
      },
    ]);

    const calFriday = evaluateBlackoutWindow(events, friday1830Wib);
    const newsHtml = formatNewsMessage(calFriday, formatDualWibMt5Timestamp(friday1830Wib));

    expect(newsHtml).toContain('🕒 17:30 WIB (12:30 Server MT5)');
    expect(newsHtml).toContain('🕒 20:30 WIB (15:30 Server MT5)');
    expect(newsHtml).toContain('🕒 22:00 WIB (17:00 Server MT5)');
    expect(newsHtml).toContain('[TIER-1 HIGH]');
    expect(newsHtml).toContain('[TIER-2 PROMOTED]');
    expect(newsHtml).toContain('✅ Selesai');
    expect(newsHtml).toContain('⏳ Pre-News Window');
    expect(newsHtml).not.toContain('Natural Gas Storage');

    // Weekend (/news on Saturday 11:00 WIB) with next week's preview event available
    const saturday1100Wib = Date.parse('2026-12-05T04:00:00Z');
    const nextWeekEvents = parseCalendarFeedItems([
      {
        title: 'CPI m/m',
        country: 'USD',
        date: '2026-12-09T13:30:00Z', // Wednesday next week 20:30 WIB
        impact: 'High',
      },
    ]);
    const calWeekend = evaluateBlackoutWindow(nextWeekEvents, saturday1100Wib);
    const weekendHtml = formatNewsMessage(calWeekend, formatDualWibMt5Timestamp(saturday1100Wib));

    expect(weekendHtml).toContain('tutup akhir pekan hingga Senin 05:00 WIB');
    expect(weekendHtml).toContain('Pratinjau Jadwal Penting Pekan Depan');
    expect(weekendHtml).toContain('CPI m/m');
    expect(weekendHtml).toContain('[TIER-1 HIGH]');
  });
});
