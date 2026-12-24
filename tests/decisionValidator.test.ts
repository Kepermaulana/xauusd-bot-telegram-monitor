import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { validateTradeRisk } from '../src/engine/riskEngine.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

function makeSwingWave(
  count: number,
  startPrice: number,
  trendPerBar: number,
  tfMs: number,
  amplitude = 6,
  anchorNowMs?: number
): Candle[] {
  const base =
    anchorNowMs !== undefined
      ? Math.floor(anchorNowMs / tfMs) * tfMs - (count - 1) * tfMs
      : 1_760_000_000_000;
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i / 10) * Math.PI * 2) * amplitude;
    const prevWave = Math.sin(((i - 1) / 10) * Math.PI * 2) * amplitude;
    const open = startPrice + i * trendPerBar + prevWave;
    const close = startPrice + i * trendPerBar + wave;
    return {
      timeMs: base + i * tfMs,
      open,
      high: Math.max(open, close) + 1.5,
      low: Math.min(open, close) - 1.5,
      close,
      volume: 500,
    };
  });
}

describe('Stage 3 — News Blackout, Risk RRR >= 1:2 & Full DecisionValidator', () => {
  it('enforces hard rule: RRR < 2.0 MUST be rejected and RRR >= 2.0 passes', () => {
    const rejectedByRrr = validateTradeRisk({
      side: 'BUY',
      bid: 2650.0,
      ask: 2650.2,
      spreadPoints: 20,
      maxSpreadPoints: 45,
      atr14: 4.0, // buffer = 2.0
      supportLevel: 2646.0, // SL = 2644.0 -> slDist = 6.2
      resistanceLevel: 2680.0,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      customTp1Price: 2659.0, // reward 8.8 / 6.2 = 1.42 < 2.0
    });
    expect(rejectedByRrr.passed).toBe(false);
    expect(rejectedByRrr.rejectReason).toMatch(/1:2/);

    const rejectedByOpposingWall = validateTradeRisk({
      side: 'BUY',
      bid: 2650.0,
      ask: 2650.2,
      spreadPoints: 20,
      maxSpreadPoints: 45,
      atr14: 4.0,
      supportLevel: 2646.0,
      resistanceLevel: 2657.0,
      opposingSrPrice: 2657.0, // 6.8 / 6.2 = 1.10 < 2.0
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
    });
    expect(rejectedByOpposingWall.passed).toBe(false);

    const validPlan = validateTradeRisk({
      side: 'BUY',
      bid: 2650.0,
      ask: 2650.2,
      spreadPoints: 20,
      maxSpreadPoints: 45,
      atr14: 4.0, // buffer = 2.0
      supportLevel: 2646.0, // SL = 2644.0 -> slDist = 6.2
      resistanceLevel: 2680.0,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
    });
    expect(validPlan.passed).toBe(true);
    expect(validPlan.rrr).toBe(2.0);
    expect(validPlan.takeProfit1).toBeCloseTo(2650.2 + 6.2 * 2, 2);
    expect(validPlan.takeProfit2).toBeCloseTo(2650.2 + 6.2 * 3, 2);
  });

  it('activates NEWS_BLACKOUT within +-30 min of High-Impact USD event and holds signal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-blackout-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');

    const nowMs = 1_760_100_000_000;
    const calendar = new EconomicCalendarService({
      injectedEvents: [
        {
          id: 'nfp-1',
          title: 'Non-Farm Employment Change (NFP)',
          country: 'USD',
          impact: 'High',
          timeMs: nowMs + 15 * 60 * 1000, // 15 minutes from now
          timeWib: '2026-12-03 19:30:00 WIB',
        },
      ],
    });

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendar,
      cooldownMinutes: 30,
    });

    const d1 = makeSwingWave(50, 2400, 3.0, TIMEFRAME_MS.D1, 10);
    const h4 = makeSwingWave(60, 2550, 1.5, TIMEFRAME_MS.H4, 8);
    const h1 = makeSwingWave(80, 2610, 0.5, TIMEFRAME_MS.H1, 4);
    const m15 = makeSwingWave(80, 2630, 0.2, TIMEFRAME_MS.M15, 2);

    const res = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 2650, ask: 2650.2, spreadPoints: 20, timestampMs: nowMs },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs,
    });

    expect(res.validation.isNewsBlackout).toBe(true);
    expect(res.validation.gate1Calendar.passed).toBe(false);
    expect(res.emittedSignal).toBeNull();
    expect(res.blackoutAlertMessage).toMatch(/NEWS BLACKOUT/);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes all 3 stages and emits BUY signal when D1/H4 uptrend, Support, Bullish Engulfing, RSI, Fundamental, and RRR >= 1:2 align', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-pass-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');

    const nowMs = 1_760_100_000_000;
    const calendar = new EconomicCalendarService({
      injectedEvents: [],
    });

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendar,
      cooldownMinutes: 30,
    });

    const d1 = makeSwingWave(50, 2400, 3.0, TIMEFRAME_MS.D1, 10, nowMs);
    const h4 = makeSwingWave(60, 2540, 1.8, TIMEFRAME_MS.H4, 8, nowMs);
    // Construct H1 with an explicit pivot low support at 2645.0
    const h1 = makeSwingWave(80, 2610, 0.5, TIMEFRAME_MS.H1, 4, nowMs);
    h1[70] = { timeMs: h1[70].timeMs, open: 2648, high: 2649, low: 2647, close: 2647.5, volume: 400 };
    h1[71] = { timeMs: h1[71].timeMs, open: 2647.5, high: 2648, low: 2646, close: 2646.5, volume: 400 };
    h1[72] = { timeMs: h1[72].timeMs, open: 2646.5, high: 2647, low: 2645.0, close: 2646.0, volume: 500 }; // pivot low 2645
    h1[73] = { timeMs: h1[73].timeMs, open: 2646.0, high: 2649, low: 2646.0, close: 2648.5, volume: 450 };
    h1[74] = { timeMs: h1[74].timeMs, open: 2648.5, high: 2651, low: 2648.0, close: 2650.0, volume: 450 };

    // M15 with RSI in healthy pullback (35-55) and Bullish Engulfing touching 2645.0 support
    const m15 = makeSwingWave(80, 2658, -0.15, TIMEFRAME_MS.M15, 1.2, nowMs);
    // Index 77 (prev closed): bearish pullback into 2645.5
    m15[77] = { timeMs: m15[77].timeMs, open: 2648.0, high: 2648.5, low: 2645.2, close: 2645.6, volume: 600 };
    // Index 78 (latest closed): bullish engulfing touching 2645.0
    m15[78] = { timeMs: m15[78].timeMs, open: 2645.3, high: 2649.5, low: 2645.0, close: 2649.0, volume: 900 };
    // Index 79 (forming candle)
    m15[79] = { timeMs: m15[79].timeMs, open: 2649.0, high: 2649.5, low: 2648.5, close: 2649.1, volume: 100 };

    const tick: MarketTick = {
      symbol: 'XAUUSD',
      bid: 2649.0,
      ask: 2649.2,
      spreadPoints: 20,
      timestampMs: nowMs,
    };

    const res = await validator.evaluateForAutoSignal({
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
      nowMs,
    });

    expect(res.validation.decision).toBe('BUY');
    expect(res.validation.gate1Calendar.passed).toBe(true);
    expect(res.validation.gate2TrendAndMacro.passed).toBe(true);
    expect(res.validation.gate3EntryPoint.passed).toBe(true);
    expect(res.validation.gate4Risk.passed).toBe(true);
    expect(res.emittedSignal).not.toBeNull();
    expect(res.emittedSignal!.rrr).toBeGreaterThanOrEqual(2.0);

    // Deduplication on same closed candle
    const dup = await validator.evaluateForAutoSignal({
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
      nowMs: nowMs + 5000,
    });
    expect(dup.emittedSignal).toBeNull();
    expect(dup.suppressedReason).toMatch(/dedup/);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('handles 3756 -> 3749 sharp drop (D1 UPTREND conflict): STRICT returns WAIT_AND_SEE, BALANCED returns WAIT_RETEST at 3749 and Tier 2 SELL (0.5% risk) at 3754', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-3756-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    const modeStore = new StrategyModeStore(path.join(tmpDir, 'mode.json'));
    expect(modeStore.getMode()).toBe('balanced');
    modeStore.setMode('strict');
    expect(new StrategyModeStore(path.join(tmpDir, 'mode.json')).getMode()).toBe('strict');

    const nowMs = 1_760_200_000_000;
    const calendar = new EconomicCalendarService({ injectedEvents: [] });
    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendar,
      strategyModeStore: modeStore,
      cooldownMinutes: 30,
    });

    // D1 still UPTREND (HH/HL)
    const d1 = makeSwingWave(50, 3550, 3.0, TIMEFRAME_MS.D1, 10, nowMs);

    // H4 downtrend rejecting 3756 resistance with support below at 3740
    const h4 = makeSwingWave(60, 3825, -1.25, TIMEFRAME_MS.H4, 6, nowMs);
    h4[50] = { timeMs: h4[50].timeMs, open: 3746, high: 3747, low: 3744, close: 3744.5, volume: 500 };
    h4[51] = { timeMs: h4[51].timeMs, open: 3744.5, high: 3745, low: 3742, close: 3743, volume: 500 };
    h4[52] = { timeMs: h4[52].timeMs, open: 3743, high: 3744, low: 3740.0, close: 3742.0, volume: 600 }; // pivot low 3740
    h4[53] = { timeMs: h4[53].timeMs, open: 3742, high: 3748, low: 3742, close: 3747.5, volume: 550 };
    h4[54] = { timeMs: h4[54].timeMs, open: 3747.5, high: 3752, low: 3747, close: 3751.5, volume: 550 };
    h4[55] = { timeMs: h4[55].timeMs, open: 3751.5, high: 3754.5, low: 3751, close: 3754, volume: 600 };
    h4[56] = { timeMs: h4[56].timeMs, open: 3754, high: 3756.0, low: 3753, close: 3754.2, volume: 800 }; // pivot high 3756
    h4[57] = { timeMs: h4[57].timeMs, open: 3754.2, high: 3754.5, low: 3750, close: 3751, volume: 700 };
    h4[58] = { timeMs: h4[58].timeMs, open: 3751, high: 3751.5, low: 3748.5, close: 3749, volume: 700 };
    h4[59] = { timeMs: h4[59].timeMs, open: 3749, high: 3749.5, low: 3748.5, close: 3749, volume: 200 };

    // H1 downtrend with clear support at 3742.0 (so direct entry at 3749 has RRR < 1.5!) and resistance at 3756.0
    const h1 = makeSwingWave(80, 3810, -0.75, TIMEFRAME_MS.H1, 3, nowMs);
    h1[70] = { timeMs: h1[70].timeMs, open: 3746, high: 3747, low: 3744, close: 3744.5, volume: 400 };
    h1[71] = { timeMs: h1[71].timeMs, open: 3744.5, high: 3745, low: 3743, close: 3743.5, volume: 400 };
    h1[72] = { timeMs: h1[72].timeMs, open: 3743.5, high: 3744, low: 3742.0, close: 3743.0, volume: 500 }; // pivot low 3742
    h1[73] = { timeMs: h1[73].timeMs, open: 3743.0, high: 3746, low: 3743, close: 3745.5, volume: 450 };
    h1[74] = { timeMs: h1[74].timeMs, open: 3745.5, high: 3750, low: 3745, close: 3749.5, volume: 450 };
    h1[75] = { timeMs: h1[75].timeMs, open: 3749.5, high: 3753, low: 3749, close: 3752.5, volume: 500 };
    h1[76] = { timeMs: h1[76].timeMs, open: 3752.5, high: 3756.0, low: 3752, close: 3754.0, volume: 700 }; // pivot high 3756
    h1[77] = { timeMs: h1[77].timeMs, open: 3754.0, high: 3754.5, low: 3750, close: 3751.0, volume: 600 };
    h1[78] = { timeMs: h1[78].timeMs, open: 3751.0, high: 3751.5, low: 3748.5, close: 3749.0, volume: 600 };
    h1[79] = { timeMs: h1[79].timeMs, open: 3749.0, high: 3749.5, low: 3748.5, close: 3749.0, volume: 200 };

    // M15 sharp drop 3756 -> 3749 (ATR ~ 2.0, drop = $7.00 >= 1.2 * ATR)
    const m15 = makeSwingWave(80, 3760, -0.08, TIMEFRAME_MS.M15, 0.9, nowMs);
    m15[74] = { timeMs: m15[74].timeMs, open: 3752.0, high: 3753.0, low: 3751.5, close: 3752.8, volume: 500 };
    m15[75] = { timeMs: m15[75].timeMs, open: 3752.8, high: 3756.0, low: 3752.5, close: 3755.2, volume: 800 };
    m15[76] = { timeMs: m15[76].timeMs, open: 3755.2, high: 3755.5, low: 3752.0, close: 3752.3, volume: 900 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3752.3, high: 3752.5, low: 3749.8, close: 3750.2, volume: 900 };
    m15[78] = { timeMs: m15[78].timeMs, open: 3750.2, high: 3750.5, low: 3748.8, close: 3749.0, volume: 950 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3749.0, high: 3749.3, low: 3748.8, close: 3749.0, volume: 100 };

    const tickAtBottom: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3749.0,
      ask: 3749.2,
      spreadPoints: 20,
      timestampMs: nowMs,
    };

    // 1. STRICT mode -> WAIT & SEE with explicit D1 vs H4 conflict
    const strictRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: tickAtBottom,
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
    expect(strictRes.strategyMode).toBe('strict');
    expect(strictRes.decision).toBe('WAIT_AND_SEE');
    expect(strictRes.gate2TrendAndMacro.detail).toMatch(/D1.*UPTREND.*H4.*DOWNTREND/);
    expect(strictRes.signal).toBeNull();

    // 2. BALANCED mode at 3749 (overextended / RRR < 1.5) -> WAIT_RETEST with 3752-3755 zone
    modeStore.setMode('balanced');
    const retestRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: tickAtBottom,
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
    expect(retestRes.strategyMode).toBe('balanced');
    expect(retestRes.decision).toBe('WAIT_RETEST');
    expect(retestRes.retestPlan).not.toBeNull();
    expect(retestRes.retestPlan!.side).toBe('SELL');
    expect(retestRes.retestPlan!.zoneLow).toBeGreaterThanOrEqual(3751.0);
    expect(retestRes.retestPlan!.zoneHigh).toBeLessThanOrEqual(3755.5);
    expect(retestRes.signal).toBeNull();

    // 3. BALANCED mode when price pulls back into 3754 with bearish rejection candle -> Tier 2 SELL (0.5% risk)
    const m15Retest = [...m15];
    m15Retest[77] = { timeMs: m15[77].timeMs, open: 3750.2, high: 3750.5, low: 3748.8, close: 3749.0, volume: 900 };
    m15Retest[78] = { timeMs: m15[78].timeMs, open: 3749.0, high: 3754.2, low: 3749.0, close: 3754.0, volume: 600 }; // pullback
    m15Retest[79] = { timeMs: m15[79].timeMs, open: 3754.0, high: 3754.8, low: 3753.6, close: 3753.8, volume: 700 };
    // Make last closed candle a Bearish Engulfing at 3754
    m15Retest[77] = { timeMs: m15[77].timeMs, open: 3751.5, high: 3754.4, low: 3751.0, close: 3754.2, volume: 600 };
    m15Retest[78] = { timeMs: m15[78].timeMs, open: 3754.3, high: 3754.6, low: 3751.2, close: 3751.4, volume: 850 };
    m15Retest[79] = { timeMs: m15[79].timeMs, open: 3754.0, high: 3754.3, low: 3753.8, close: 3754.0, volume: 120 };

    const tickAtRetest: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3754.0,
      ask: 3754.2,
      spreadPoints: 20,
      timestampMs: nowMs + 60_000,
    };

    const sellCheck = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: tickAtRetest,
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15Retest,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: nowMs + 60_000,
    });

    expect(sellCheck.validation.decision).toBe('SELL');
    expect(sellCheck.validation.tier).toBe('TIER_2_INTRADAY');
    expect(sellCheck.validation.isCounterTrendD1).toBe(true);
    expect(sellCheck.validation.effectiveRiskPercent).toBe(0.5);
    expect(sellCheck.validation.confluenceScore.total).toBeGreaterThanOrEqual(60);
    expect(sellCheck.emittedSignal).not.toBeNull();
    expect(sellCheck.emittedSignal!.rrr).toBeGreaterThanOrEqual(1.5);
    expect(sellCheck.emittedSignal!.reasons.join(' ')).toMatch(/TIER 2: INTRADAY MOMENTUM/);
    expect(sellCheck.emittedSignal!.reasons.join(' ')).toMatch(/COUNTER-TREND D1/);

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('deduplicates WAIT_RETEST Telegram alerts across tick changes and respects cooldown', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-retest-dedup-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    const modeStore = new StrategyModeStore(path.join(tmpDir, 'mode.json'));
    modeStore.setMode('balanced');

    const nowMs = 1_760_200_000_000;
    const calendar = new EconomicCalendarService({ injectedEvents: [] });
    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendar,
      strategyModeStore: modeStore,
      cooldownMinutes: 30,
    });

    const d1 = makeSwingWave(50, 3550, 3.0, TIMEFRAME_MS.D1, 10);
    const h4 = makeSwingWave(60, 3825, -1.25, TIMEFRAME_MS.H4, 6);
    h4[50] = { timeMs: h4[50].timeMs, open: 3746, high: 3747, low: 3744, close: 3744.5, volume: 500 };
    h4[51] = { timeMs: h4[51].timeMs, open: 3744.5, high: 3745, low: 3742, close: 3743, volume: 500 };
    h4[52] = { timeMs: h4[52].timeMs, open: 3743, high: 3744, low: 3740.0, close: 3742.0, volume: 600 };
    h4[53] = { timeMs: h4[53].timeMs, open: 3742, high: 3748, low: 3742, close: 3747.5, volume: 550 };
    h4[54] = { timeMs: h4[54].timeMs, open: 3747.5, high: 3752, low: 3747, close: 3751.5, volume: 550 };
    h4[55] = { timeMs: h4[55].timeMs, open: 3751.5, high: 3754.5, low: 3751, close: 3754, volume: 600 };
    h4[56] = { timeMs: h4[56].timeMs, open: 3754, high: 3756.0, low: 3753, close: 3754.2, volume: 800 };
    h4[57] = { timeMs: h4[57].timeMs, open: 3754.2, high: 3754.5, low: 3750, close: 3751, volume: 700 };
    h4[58] = { timeMs: h4[58].timeMs, open: 3751, high: 3751.5, low: 3748.5, close: 3749, volume: 700 };
    h4[59] = { timeMs: h4[59].timeMs, open: 3749, high: 3749.5, low: 3748.5, close: 3749, volume: 200 };

    const h1 = makeSwingWave(80, 3810, -0.75, TIMEFRAME_MS.H1, 3);
    h1[70] = { timeMs: h1[70].timeMs, open: 3746, high: 3747, low: 3744, close: 3744.5, volume: 400 };
    h1[71] = { timeMs: h1[71].timeMs, open: 3744.5, high: 3745, low: 3743, close: 3743.5, volume: 400 };
    h1[72] = { timeMs: h1[72].timeMs, open: 3743.5, high: 3744, low: 3742.0, close: 3743.0, volume: 500 };
    h1[73] = { timeMs: h1[73].timeMs, open: 3743.0, high: 3746, low: 3743, close: 3745.5, volume: 450 };
    h1[74] = { timeMs: h1[74].timeMs, open: 3745.5, high: 3750, low: 3745, close: 3749.5, volume: 450 };
    h1[75] = { timeMs: h1[75].timeMs, open: 3749.5, high: 3753, low: 3749, close: 3752.5, volume: 500 };
    h1[76] = { timeMs: h1[76].timeMs, open: 3752.5, high: 3756.0, low: 3752, close: 3754.0, volume: 700 };
    h1[77] = { timeMs: h1[77].timeMs, open: 3754.0, high: 3754.5, low: 3750, close: 3751.0, volume: 600 };
    h1[78] = { timeMs: h1[78].timeMs, open: 3751.0, high: 3751.5, low: 3748.5, close: 3749.0, volume: 600 };
    h1[79] = { timeMs: h1[79].timeMs, open: 3749.0, high: 3749.5, low: 3748.5, close: 3749.0, volume: 200 };

    const m15 = makeSwingWave(80, 3760, -0.08, TIMEFRAME_MS.M15, 0.9);
    m15[74] = { timeMs: m15[74].timeMs, open: 3752.0, high: 3753.0, low: 3751.5, close: 3752.8, volume: 500 };
    m15[75] = { timeMs: m15[75].timeMs, open: 3752.8, high: 3756.0, low: 3752.5, close: 3755.2, volume: 800 };
    m15[76] = { timeMs: m15[76].timeMs, open: 3755.2, high: 3755.5, low: 3752.0, close: 3752.3, volume: 900 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3752.3, high: 3752.5, low: 3749.8, close: 3750.2, volume: 900 };
    m15[78] = { timeMs: m15[78].timeMs, open: 3750.2, high: 3750.5, low: 3748.8, close: 3749.0, volume: 950 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3749.0, high: 3749.3, low: 3748.8, close: 3749.0, volume: 100 };

    const firstCheck = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3748.5, ask: 3748.7, spreadPoints: 20, timestampMs: nowMs },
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
    expect(firstCheck.validation.decision).toBe('WAIT_RETEST');
    expect(firstCheck.retestAlertMessage).not.toBeNull();

    // 5 seconds later, live bid drops lower (changing Fib zoneLow/zoneHigh) -> must NOT re-alert
    const secondCheck = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3747.9, ask: 3748.1, spreadPoints: 20, timestampMs: nowMs + 5_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: nowMs + 5_000,
    });
    expect(secondCheck.validation.decision).toBe('WAIT_RETEST');
    expect(secondCheck.retestAlertMessage).toBeNull();

    // 15 minutes later (new closed M15 candle) still within 30m cooldown -> must NOT re-alert
    const m15NextCandle = [...m15.slice(1), {
      timeMs: m15[79].timeMs + TIMEFRAME_MS.M15,
      open: 3748.5,
      high: 3748.8,
      low: 3747.8,
      close: 3748.0,
      volume: 400,
    }];
    const withinCooldownCheck = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3748.0, ask: 3748.2, spreadPoints: 20, timestampMs: nowMs + 15 * 60_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15NextCandle,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: nowMs + 15 * 60_000,
    });
    expect(withinCooldownCheck.validation.decision).toBe('WAIT_RETEST');
    expect(withinCooldownCheck.retestAlertMessage).toBeNull();

    // After 30m cooldown on a newer closed M15 candle -> allowed again
    const m15AfterCooldown = [...m15NextCandle.slice(1), {
      timeMs: m15NextCandle[79].timeMs + TIMEFRAME_MS.M15,
      open: 3748.0,
      high: 3748.4,
      low: 3747.2,
      close: 3747.5,
      volume: 420,
    }];
    const afterCooldownCheck = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3747.5, ask: 3747.7, spreadPoints: 20, timestampMs: nowMs + 31 * 60_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15AfterCooldown,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: nowMs + 31 * 60_000,
    });
    expect(afterCooldownCheck.validation.decision).toBe('WAIT_RETEST');
    expect(afterCooldownCheck.retestAlertMessage).not.toBeNull();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('prevents inverted S/R and blocks overextended sharp-drop SELL without candle/sweep confirmation (routes to WAIT_RETEST)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-antichase-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    const modeStore = new StrategyModeStore(path.join(tmpDir, 'mode.json'));
    modeStore.setMode('balanced');

    const nowMs = Date.parse('2026-12-04T08:50:00Z'); // 15:50 WIB London Killzone
    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      strategyModeStore: modeStore,
      cooldownMinutes: 30,
    });

    const d1 = makeSwingWave(50, 3850, -3.0, TIMEFRAME_MS.D1, 10);
    // Sideways H4 & H1 with a broken pivot high around 3636.39 and pivot low around 3637.62
    const h4 = makeSwingWave(60, 3640, 0.0, TIMEFRAME_MS.H4, 15);
    const h1 = makeSwingWave(80, 3640, 0.0, TIMEFRAME_MS.H1, 10);
    h1[72] = { timeMs: h1[72].timeMs, open: 3639, high: 3640, low: 3637.62, close: 3638.5, volume: 400 };
    h1[75] = { timeMs: h1[75].timeMs, open: 3635, high: 3636.39, low: 3634.0, close: 3635.2, volume: 400 };

    // M15 sharp drop from 3691.68 down to 3630.62, bouncing slightly to 3637.12 with NO bearish pattern
    const m15 = makeSwingWave(80, 3690, 0.0, TIMEFRAME_MS.M15, 2.0);
    m15[74] = { timeMs: m15[74].timeMs, open: 3685, high: 3691.68, low: 3680, close: 3682, volume: 600 };
    m15[75] = { timeMs: m15[75].timeMs, open: 3682, high: 3683, low: 3660, close: 3662, volume: 900 };
    m15[76] = { timeMs: m15[76].timeMs, open: 3662, high: 3663, low: 3640, close: 3642, volume: 900 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3642, high: 3643, low: 3630.62, close: 3632, volume: 950 };
    // Last closed candle is small bullish bounce (no bearish pattern)
    m15[78] = { timeMs: m15[78].timeMs, open: 3632, high: 3638.0, low: 3631.5, close: 3637.1, volume: 500 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3637.1, high: 3637.5, low: 3636.8, close: 3637.12, volume: 100 };

    const res = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3637.12, ask: 3637.35, spreadPoints: 23, timestampMs: nowMs },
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

    // S/R must never be inverted
    if (res.technical.sr.nearestSupport !== null) {
      expect(res.technical.sr.nearestSupport).toBeLessThanOrEqual(3637.12);
    }
    if (res.technical.sr.nearestResistance !== null) {
      expect(res.technical.sr.nearestResistance).toBeGreaterThanOrEqual(3637.12);
    }

    // Must NOT fire direct SELL / STRONG SELL without trigger after -61 USD drop
    expect(res.decision).toBe('WAIT_RETEST');
    expect(res.signal).toBeNull();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces Asymmetric 2-Phase News Guard around 20:30 WIB USD release (20:25/20:32 blackout, 20:36 POST-NEWS MOMENTUM 0.5% risk, blocks wide spread & overextended)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'validator-asymmetric-news-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');

    // 2026-12-04 20:30:00 WIB = 2026-12-04T13:30:00Z
    const releaseMs = Date.parse('2026-12-04T13:30:00Z');
    const calendar = new EconomicCalendarService({
      injectedEvents: [
        {
          id: 'nfp-2030',
          title: 'Non-Farm Employment Change (NFP)',
          country: 'USD',
          impact: 'High',
          timeMs: releaseMs,
          timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
        },
      ],
    });

    const d1 = makeSwingWave(50, 3550, 1.5, TIMEFRAME_MS.D1, 8);
    const h4 = makeSwingWave(60, 3600, 0.7, TIMEFRAME_MS.H4, 5);
    // H1 ATR ~ 8.0
    const h1 = makeSwingWave(80, 3610, 0.35, TIMEFRAME_MS.H1, 3.8);
    const m15Base = Date.parse('2026-12-04T06:00:00Z'); // 13:00 WIB
    const m15: Candle[] = Array.from({ length: 32 }, (_, i) => ({
      timeMs: m15Base + i * TIMEFRAME_MS.M15,
      open: 3638,
      high: 3641.5,
      low: 3635.5,
      close: 3639.0,
      volume: 500,
    }));

    // M5 pre-news consolidation (3636..3641) followed by 20:30-20:35 M5 post-news breakout bar closing 3647.5 (Body Efficiency ~ 0.85)
    const m5Start = releaseMs - 16 * TIMEFRAME_MS.M5;
    const m5: Candle[] = Array.from({ length: 16 }, (_, i) => ({
      timeMs: m5Start + i * TIMEFRAME_MS.M5,
      open: 3638.5,
      high: 3641.0,
      low: 3636.5,
      close: 3639.0,
      volume: 450,
    }));
    m5.push({
      timeMs: releaseMs, // 20:30-20:35 WIB closed by 20:36 WIB
      open: 3639.2,
      high: 3648.0,
      low: 3638.8,
      close: 3647.5,
      volume: 1800,
    });

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    const t2036 = releaseMs + 6 * 60_000; // 20:36 WIB
    for (let i = 0; i < 10; i++) {
      tickAnalyzer.recordTick({
        bid: 3647.0 + i * 0.05,
        ask: 3647.2 + i * 0.05,
        spreadPoints: 20,
        timestampMs: t2036 - (10 - i) * 30_000,
      });
    }

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: calendar,
      tickAnalyzer,
      cooldownMinutes: 30,
    });

    // 1. T-5m (20:25 WIB) -> Hard Blackout
    const at2025 = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3639.5, ask: 3639.7, spreadPoints: 20, timestampMs: releaseMs - 5 * 60_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5.slice(0, 16),
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: releaseMs - 5 * 60_000,
    });
    expect(at2025.isNewsBlackout).toBe(true);
    expect(at2025.calendar.status).toBe('NEWS_BLACKOUT');
    expect(at2025.signal).toBeNull();

    // 2. T+2m (20:32 WIB) -> Hard Blackout
    const at2032 = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3645.0, ask: 3645.5, spreadPoints: 50, timestampMs: releaseMs + 2 * 60_000 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: releaseMs + 2 * 60_000,
    });
    expect(at2032.isNewsBlackout).toBe(true);
    expect(at2032.calendar.status).toBe('NEWS_BLACKOUT');
    expect(at2032.signal).toBeNull();

    // 3. T+6m (20:36 WIB) with normal spread (20 <= 45), closed M5 breakout & safe extension -> POST-NEWS MOMENTUM BUY (0.5% risk)
    const at2036Pass = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3647.5, ask: 3647.7, spreadPoints: 20, timestampMs: t2036 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2036,
    });
    expect(at2036Pass.isNewsBlackout).toBe(false);
    expect(at2036Pass.calendar.status).toBe('POST_NEWS_MOMENTUM');
    expect(at2036Pass.tier).toBe('TIER_2C_POST_NEWS');
    expect(at2036Pass.decision).toBe('BUY');
    expect(at2036Pass.decisionLabel).toBe('POST-NEWS MOMENTUM BUY');
    expect(at2036Pass.effectiveRiskPercent).toBe(0.5);
    expect(at2036Pass.signal).not.toBeNull();
    expect(at2036Pass.timestampWib).toContain('20:36:00 WIB (15:36 MT5)');

    // 4. T+6m (20:36 WIB) with wide spread (55 > 45 pts) -> blocked
    const at2036WideSpread = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3647.5, ask: 3648.05, spreadPoints: 55, timestampMs: t2036 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2036,
    });
    expect(at2036WideSpread.signal).toBeNull();
    expect(at2036WideSpread.gate1Calendar.passed).toBe(false);

    // 5. T+6m (20:36 WIB) when already overextended (3696, > 2.2x H1 ATR from VWAP / pre-news) -> blocked as OVEREXTENDED
    const m5Overext = [...m5.slice(0, 16), { timeMs: releaseMs, open: 3640, high: 3697, low: 3639, close: 3696, volume: 2500 }];
    const at2036Overext = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3696.0, ask: 3696.2, spreadPoints: 20, timestampMs: t2036 },
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      m5Candles: m5Overext,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2036,
    });
    expect(at2036Overext.signal).toBeNull();
    expect(at2036Overext.overextension.isOverextended).toBe(true);
    expect(at2036Overext.overextension.banner).toContain('OVEREXTENDED');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('auto mode requires 2 consecutive closed M15 bars to switch between STRICT and BALANCED with persistence', async () => {
    const store = new SqliteStateStore(':memory:');
    const modeStore = new StrategyModeStore(undefined, store);
    modeStore.setMode('auto');
    const macroStore = new MacroContextStore(undefined, store);
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });

    const validator = new DecisionValidator({
      dxyProvider,
      macroStore,
      calendarService,
      strategyModeStore: modeStore,
      stateStore: store,
      cooldownMinutes: 30,
    });

    const t1 = Date.parse('2026-12-24T04:00:01Z'); // 11:00:01 WIB
    const t2 = t1 + TIMEFRAME_MS.M15; // 11:15:01 WIB
    const t3 = t2 + TIMEFRAME_MS.M15; // 11:30:01 WIB
    const t4 = t3 + TIMEFRAME_MS.M15; // 11:45:01 WIB

    const makeFlat = (count: number, price: number, tfMs: number, anchorMs: number): Candle[] => {
      const base = Math.floor(anchorMs / tfMs) * tfMs - (count - 1) * tfMs;
      return Array.from({ length: count }, (_, i) => ({
        timeMs: base + i * tfMs,
        open: price,
        high: price + 2,
        low: price - 2,
        close: price + (i % 2 === 0 ? 0.5 : -0.5),
        volume: 500,
      }));
    };

    const d1Sideways = makeFlat(60, 3600, TIMEFRAME_MS.D1, t1);
    const h4Sideways = makeFlat(60, 3600, TIMEFRAME_MS.H4, t1);
    const h1Up = makeSwingWave(80, 3540, 1.2, TIMEFRAME_MS.H1, 4, t1);
    const m15Up = makeSwingWave(220, 3560, 0.35, TIMEFRAME_MS.M15, 2, t1);
    const lastPrice = m15Up[m15Up.length - 1].close;
    const h1Sideways = makeFlat(80, lastPrice, TIMEFRAME_MS.H1, t1);
    const m15Sideways = makeFlat(220, lastPrice, TIMEFRAME_MS.M15, t1);

    // Initially effective STRICT while H1 is SIDEWAYS
    const r0 = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: lastPrice, ask: lastPrice + 0.3, spreadPoints: 30, timestampMs: t1 - TIMEFRAME_MS.M15 },
      d1Candles: d1Sideways,
      h4Candles: h4Sideways,
      h1Candles: h1Sideways,
      m15Candles: m15Sideways,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: t1 - TIMEFRAME_MS.M15,
    });
    expect(r0.validation.strategyMode).toBe('auto');
    expect(r0.validation.effectiveStrategyMode).toBe('strict');
    expect(r0.modeTransitionMessage).toBeNull();

    // Bar 1 of H1 UPTREND + M15 aligned + above VWAP -> stays STRICT (1/2)
    const r1 = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: lastPrice + 15, ask: lastPrice + 15.3, spreadPoints: 30, timestampMs: t1 },
      d1Candles: d1Sideways,
      h4Candles: h4Sideways,
      h1Candles: h1Up,
      m15Candles: m15Up,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: t1,
    });
    expect(r1.validation.effectiveStrategyMode).toBe('strict');
    expect(r1.modeTransitionMessage).toBeNull();
    expect(validator.getAutoModeStatus().pendingCandidateMode).toBe('balanced');
    expect(validator.getAutoModeStatus().pendingCandidateCount).toBe(1);

    // Bar 2 (consecutive M15) -> switches to BALANCED & emits 1 transition alert
    const m15Up2 = makeSwingWave(220, 3560, 0.35, TIMEFRAME_MS.M15, 2, t2);
    const r2 = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: lastPrice + 16, ask: lastPrice + 16.3, spreadPoints: 30, timestampMs: t2 },
      d1Candles: d1Sideways,
      h4Candles: h4Sideways,
      h1Candles: h1Up,
      m15Candles: m15Up2,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: t2,
    });
    expect(r2.validation.effectiveStrategyMode).toBe('balanced');
    expect(r2.modeTransitionMessage).toContain('STRICT → BALANCED');

    // Persists across DecisionValidator restart
    const restarted = new DecisionValidator({
      dxyProvider,
      macroStore,
      calendarService,
      strategyModeStore: modeStore,
      stateStore: store,
      cooldownMinutes: 30,
    });
    expect(restarted.getAutoModeStatus().effectiveMode).toBe('balanced');

    // Return to SIDEWAYS for 2 bars -> transitions back BALANCED -> STRICT
    const r3 = await restarted.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: lastPrice, ask: lastPrice + 0.3, spreadPoints: 30, timestampMs: t3 },
      d1Candles: d1Sideways,
      h4Candles: h4Sideways,
      h1Candles: h1Sideways,
      m15Candles: makeFlat(220, lastPrice, TIMEFRAME_MS.M15, t3),
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: t3,
    });
    expect(r3.validation.effectiveStrategyMode).toBe('balanced');
    expect(r3.modeTransitionMessage).toBeNull();

    const r4 = await restarted.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: lastPrice, ask: lastPrice + 0.3, spreadPoints: 30, timestampMs: t4 },
      d1Candles: d1Sideways,
      h4Candles: h4Sideways,
      h1Candles: h1Sideways,
      m15Candles: makeFlat(220, lastPrice, TIMEFRAME_MS.M15, t4),
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: t4,
    });
    expect(r4.validation.effectiveStrategyMode).toBe('strict');
    expect(r4.modeTransitionMessage).toContain('BALANCED → STRICT');

    store.close();
  });
});
