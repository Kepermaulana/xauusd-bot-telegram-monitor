import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatScalpingAnalysisMessage,
  formatScalpingSignalNotification,
} from '../src/bot/formatters.js';
import { TELEGRAM_BOT_COMMANDS, TelegramTradingBot } from '../src/bot/TelegramBot.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import {
  classifyMarketStructure,
  detectBreakOfStructure,
} from '../src/engine/technicalAnalyzer.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { ScalpingConfigStore } from '../src/engine/scalpingConfigStore.js';
import {
  createSimulatedScalpDecision,
  ScalpingValidator,
} from '../src/engine/scalpingEngine.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { SignalDispatcher, TradeSignal } from '../src/engine/TradeSignal.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

function makeRealisticBars(params: {
  count: number;
  startPrice: number;
  stepPerBar: number;
  amplitude: number;
  tfMs: number;
  nowMs: number;
  wickSize?: number;
}): Candle[] {
  const { count, startPrice, stepPerBar, amplitude, tfMs, nowMs, wickSize = 1.2 } = params;
  const base = Math.floor(nowMs / tfMs) * tfMs - (count - 1) * tfMs;
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i / 6) * Math.PI * 2) * amplitude;
    const prevWave = Math.sin(((i - 1) / 6) * Math.PI * 2) * amplitude;
    const open = startPrice + i * stepPerBar + prevWave;
    const close = startPrice + i * stepPerBar + wave;
    return {
      timeMs: base + i * tfMs,
      open,
      high: Math.max(open, close) + wickSize,
      low: Math.min(open, close) - wickSize,
      close,
      volume: 500,
    };
  });
}

function buildBullishScalpFixture(nowMs: number): {
  tick: MarketTick;
  m1: Candle[];
  m5: Candle[];
  m15: Candle[];
  h1: Candle[];
  h4: Candle[];
  d1: Candle[];
} {
  // London Killzone Wednesday (2026-12-09 08:32:00Z = 15:32:00 WIB)
  // H4 & H1 uptrend with major resistance well above 3704 (clear room for +$10 TP at 3700)
  const h4 = makeRealisticBars({
    count: 80,
    startPrice: 3565,
    stepPerBar: 1.5,
    amplitude: 4.5,
    tfMs: TIMEFRAME_MS.H4,
    nowMs,
    wickSize: 3.0,
  });
  const h1 = makeRealisticBars({
    count: 80,
    startPrice: 3650,
    stepPerBar: 0.44,
    amplitude: 3.2,
    tfMs: TIMEFRAME_MS.H1,
    nowMs,
    wickSize: 2.0,
  });
  // Keep recent H1 pivot highs below 3687 (already broken) and place next swing resistance at 3706
  for (let i = 65; i < 80; i++) {
    h1[i] = {
      timeMs: h1[i].timeMs,
      open: 3678 + (i - 65) * 0.75,
      high: 3679 + (i - 65) * 0.75,
      low: 3676 + (i - 65) * 0.75,
      close: 3678.8 + (i - 65) * 0.75,
      volume: 600,
    };
  }
  const m15 = makeRealisticBars({
    count: 80,
    startPrice: 3674,
    stepPerBar: 0.16,
    amplitude: 1.4,
    tfMs: TIMEFRAME_MS.M15,
    nowMs,
    wickSize: 1.0,
  });
  m15[77] = {
    timeMs: m15[77].timeMs,
    open: 3687.2,
    high: 3689.0,
    low: 3687.0,
    close: 3688.8,
    volume: 650,
  };
  // Ensure closed M15 candle (78) closes slightly bullish above M15 EMA20 > EMA50
  m15[78] = {
    timeMs: m15[78].timeMs,
    open: 3688.8,
    high: 3690.2,
    low: 3687.8,
    close: 3689.8,
    volume: 700,
  };
  m15[79] = {
    timeMs: m15[79].timeMs,
    open: 3689.8,
    high: 3690.2,
    low: 3689.5,
    close: 3690.0,
    volume: 200,
  };

  const m5 = makeRealisticBars({
    count: 80,
    startPrice: 3681,
    stepPerBar: 0.1,
    amplitude: 1.4,
    tfMs: TIMEFRAME_MS.M5,
    nowMs,
    wickSize: 0.8,
  });

  // 2-bar pullback followed by clean Bullish Engulfing breakout at 3690
  m5[76] = { timeMs: m5[76].timeMs, open: 3689.0, high: 3689.3, low: 3687.2, close: 3687.5, volume: 520 };
  m5[77] = { timeMs: m5[77].timeMs, open: 3687.5, high: 3687.9, low: 3686.0, close: 3686.3, volume: 550 };
  m5[78] = { timeMs: m5[78].timeMs, open: 3686.1, high: 3690.3, low: 3685.9, close: 3689.9, volume: 1100 };
  // Forming unclosed M5 bar (index 79)
  m5[79] = { timeMs: m5[79].timeMs, open: 3689.9, high: 3690.2, low: 3689.6, close: 3690.0, volume: 120 };

  const m1 = makeRealisticBars({
    count: 40,
    startPrice: 3686.0,
    stepPerBar: 0.09,
    amplitude: 0.4,
    tfMs: TIMEFRAME_MS.M1,
    nowMs,
    wickSize: 0.25,
  });
  m1[38] = { timeMs: m1[38].timeMs, open: 3689.2, high: 3690.1, low: 3689.0, close: 3689.9, volume: 220 };
  m1[39] = { timeMs: m1[39].timeMs, open: 3689.9, high: 3690.1, low: 3689.7, close: 3690.0, volume: 60 };

  // Yesterday's D1 high (PDH) at 3684 already broken upward, today's candle expanding toward 3700
  const d1 = makeRealisticBars({
    count: 20,
    startPrice: 3600,
    stepPerBar: 4.0,
    amplitude: 5.0,
    tfMs: TIMEFRAME_MS.D1,
    nowMs,
    wickSize: 5.0,
  });
  d1[18] = {
    timeMs: d1[18].timeMs,
    open: 3672,
    high: 3684.5,
    low: 3668,
    close: 3682,
    volume: 1400,
  };
  d1[19] = {
    timeMs: d1[19].timeMs,
    open: 3682,
    high: 3691,
    low: 3680,
    close: 3690,
    volume: 500,
  };

  const tick: MarketTick = {
    symbol: 'XAUUSD',
    bid: 3689.8,
    ask: 3690.0,
    spreadPoints: 20,
    timestampMs: nowMs,
  };

  return { tick, m1, m5, m15, h1, h4, d1 };
}

function buildBearishScalpFixture(nowMs: number): {
  tick: MarketTick;
  m1: Candle[];
  m5: Candle[];
  m15: Candle[];
  h1: Candle[];
  h4: Candle[];
  d1: Candle[];
} {
  const h4 = makeRealisticBars({
    count: 80,
    startPrice: 3810,
    stepPerBar: -1.5,
    amplitude: 4.5,
    tfMs: TIMEFRAME_MS.H4,
    nowMs,
    wickSize: 3.0,
  });
  const h1 = makeRealisticBars({
    count: 80,
    startPrice: 3725,
    stepPerBar: -0.44,
    amplitude: 3.5,
    tfMs: TIMEFRAME_MS.H1,
    nowMs,
    wickSize: 2.5,
  });
  // Keep recent H1 pivot lows above 3691 (already broken downward) and clear room below 3680 for -$10 TP
  for (let i = 65; i < 80; i++) {
    h1[i] = {
      timeMs: h1[i].timeMs,
      open: 3702 - (i - 65) * 0.75,
      high: 3704 - (i - 65) * 0.75,
      low: 3701 - (i - 65) * 0.75,
      close: 3701.2 - (i - 65) * 0.75,
      volume: 600,
    };
  }
  const m15 = makeRealisticBars({
    count: 80,
    startPrice: 3706,
    stepPerBar: -0.16,
    amplitude: 1.4,
    tfMs: TIMEFRAME_MS.M15,
    nowMs,
    wickSize: 1.0,
  });
  m15[77] = {
    timeMs: m15[77].timeMs,
    open: 3692.8,
    high: 3693.1,
    low: 3691.0,
    close: 3691.2,
    volume: 650,
  };
  m15[78] = {
    timeMs: m15[78].timeMs,
    open: 3691.2,
    high: 3692.2,
    low: 3689.8,
    close: 3690.2,
    volume: 700,
  };
  m15[79] = {
    timeMs: m15[79].timeMs,
    open: 3690.2,
    high: 3690.5,
    low: 3689.8,
    close: 3690.0,
    volume: 200,
  };

  const m5 = makeRealisticBars({
    count: 80,
    startPrice: 3699,
    stepPerBar: -0.1,
    amplitude: 1.4,
    tfMs: TIMEFRAME_MS.M5,
    nowMs,
    wickSize: 0.8,
  });

  // Gentle 2-bar bounce then Bearish Engulfing breakdown at 3690
  m5[76] = { timeMs: m5[76].timeMs, open: 3690.8, high: 3692.8, low: 3690.5, close: 3692.5, volume: 520 };
  m5[77] = { timeMs: m5[77].timeMs, open: 3692.5, high: 3694.0, low: 3692.1, close: 3693.7, volume: 550 };
  m5[78] = { timeMs: m5[78].timeMs, open: 3693.9, high: 3694.1, low: 3689.7, close: 3690.1, volume: 1100 };
  m5[79] = { timeMs: m5[79].timeMs, open: 3690.1, high: 3690.4, low: 3689.8, close: 3690.0, volume: 120 };

  const m1 = makeRealisticBars({
    count: 40,
    startPrice: 3694.0,
    stepPerBar: -0.09,
    amplitude: 0.4,
    tfMs: TIMEFRAME_MS.M1,
    nowMs,
    wickSize: 0.25,
  });
  m1[38] = { timeMs: m1[38].timeMs, open: 3690.8, high: 3691.0, low: 3689.9, close: 3690.1, volume: 220 };
  m1[39] = { timeMs: m1[39].timeMs, open: 3690.1, high: 3690.3, low: 3689.9, close: 3690.0, volume: 60 };

  const d1 = makeRealisticBars({
    count: 20,
    startPrice: 3770,
    stepPerBar: -4.0,
    amplitude: 6.0,
    tfMs: TIMEFRAME_MS.D1,
    nowMs,
    wickSize: 8.0,
  });
  d1[18] = {
    timeMs: d1[18].timeMs,
    open: 3708,
    high: 3712.0,
    low: 3672.0,
    close: 3695.0,
    volume: 1400,
  };
  d1[19] = {
    timeMs: d1[19].timeMs,
    open: 3695.0,
    high: 3697.0,
    low: 3688.0,
    close: 3690.0,
    volume: 500,
  };

  const tick: MarketTick = {
    symbol: 'XAUUSD',
    bid: 3690.0,
    ask: 3690.2,
    spreadPoints: 20,
    timestampMs: nowMs,
  };

  return { tick, m1, m5, m15, h1, h4, d1 };
}

describe('Scalping Feature ($12 TP / $12 SL Advisory & Telegram Integration)', () => {
  // Wednesday 2026-12-09 08:32:00 UTC = 15:32:00 WIB (London Killzone)
  const londonNowMs = Date.parse('2026-12-09T08:32:00Z');

  it('emits SCALPING BUY at 3690 with TP 3700 (+$10) and SL 3680 (-$10) on bullish chart setup', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('DOVISH');

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3689.2 + i * 0.12,
        ask: 3689.4 + i * 0.12,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 15_000,
      });
    }

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });

    const fixture = buildBullishScalpFixture(londonNowMs);
    const res = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      tpUsd: 10,
      slUsd: 10,
      nowMs: londonNowMs,
    });

    expect(res.validation.decision).toBe('BUY');
    expect(res.validation.decisionLabel).toBe('SCALPING BUY');
    expect(res.validation.potentialDirection).toBe('UP');
    expect(res.validation.entry).toBe(3690.0);
    expect(res.validation.takeProfit).toBe(3700.0);
    expect(res.validation.stopLoss).toBe(3680.0);
    expect(res.validation.rrr).toBe(1.0);
    expect(res.validation.recommendedLot).toBe(0.01);
    expect(res.validation.projectedProfitUsd).toBe(10);
    expect(res.validation.projectedLossUsd).toBe(10);
    expect(res.emittedSignal).not.toBeNull();
    expect(res.emittedSignal!.takeProfit1).toBe(3700.0);
    expect(res.emittedSignal!.stopLoss).toBe(3680.0);

    const html = formatScalpingSignalNotification(res.validation);
    expect(html).toContain('SCALPING BUY');
    expect(html).toContain('3690.00');
    expect(html).toContain('3700.00');
    expect(html).toContain('3680.00');
    expect(html).toContain('+$10.00');
    expect(html).toContain('-$10.00');
    expect(html).toContain('NAIK');

    store.close();
  });

  it('emits SCALPING SELL at 3690 with TP 3680 (-$10) and SL 3700 (+$10) on bearish chart setup', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('HAWKISH');

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3690.6 - i * 0.12,
        ask: 3690.8 - i * 0.12,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 15_000,
      });
    }

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });

    const fixture = buildBearishScalpFixture(londonNowMs);
    const res = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      tpUsd: 10,
      slUsd: 10,
      nowMs: londonNowMs,
    });

    expect(res.validation.decision).toBe('SELL');
    expect(res.validation.decisionLabel).toBe('SCALPING SELL');
    expect(res.validation.potentialDirection).toBe('DOWN');
    expect(res.validation.entry).toBe(3690.0);
    expect(res.validation.takeProfit).toBe(3680.0);
    expect(res.validation.stopLoss).toBe(3700.0);
    expect(res.validation.rrr).toBe(1.0);
    expect(res.emittedSignal).not.toBeNull();
    expect(res.emittedSignal!.takeProfit1).toBe(3680.0);
    expect(res.emittedSignal!.stopLoss).toBe(3700.0);

    const html = formatScalpingSignalNotification(res.validation);
    expect(html).toContain('SCALPING SELL');
    expect(html).toContain('TURUN');
    expect(html).toContain('3680.00');
    expect(html).toContain('3700.00');

    store.close();
  });

  it('protects against losses: blocks wide spread, news blackout, overbought RSI, opposing tick flow, and choppy sideways', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const fixture = buildBullishScalpFixture(londonNowMs);

    // 1. Wide spread guard
    const wideSpreadValidator = new ScalpingValidator({
      dxyProvider,
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
    });
    const wideSpread = await wideSpreadValidator.validate({
      symbol: 'XAUUSD',
      tick: { ...fixture.tick, bid: 3689.0, ask: 3690.0, spreadPoints: 100 },
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(wideSpread.decision).toBe('WAIT');
    expect(wideSpread.protections.spreadOk).toBe(false);

    // 2. News Blackout guard
    const blackoutValidator = new ScalpingValidator({
      dxyProvider,
      macroStore,
      calendarService: new EconomicCalendarService({
        injectedEvents: [
          {
            id: 'cpi-1',
            title: 'CPI m/m',
            country: 'USD',
            impact: 'High',
            timeMs: londonNowMs + 8 * 60_000,
            timeWib: '2026-12-09 15:40:00 WIB',
          },
        ],
      }),
    });
    const newsBlocked = await blackoutValidator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(newsBlocked.decision).toBe('WAIT');
    expect(newsBlocked.protections.newsOk).toBe(false);

    // 3. Opposing tick pressure guard
    const opposedTickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      opposedTickAnalyzer.recordTick({
        bid: 3691.5 - i * 0.3,
        ask: 3691.7 - i * 0.3,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 10_000,
      });
    }
    const opposedValidator = new ScalpingValidator({
      dxyProvider,
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      tickAnalyzer: opposedTickAnalyzer,
    });
    const opposedRes = await opposedValidator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(opposedRes.decision).toBe('WAIT');
    expect(opposedRes.protections.tickFlowOk).toBe(false);

    // 4. Overbought RSI guard (parabolic M5 surge pushing RSI > 75)
    const overboughtM5 = makeRealisticBars({
      count: 80,
      startPrice: 3620,
      stepPerBar: 0.9,
      amplitude: 0.05,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: londonNowMs,
      wickSize: 0.3,
    });
    const rsiBlocked = await wideSpreadValidator.validate({
      symbol: 'XAUUSD',
      tick: { ...fixture.tick, bid: 3691.0, ask: 3691.2 },
      m1Candles: fixture.m1,
      m5Candles: overboughtM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(rsiBlocked.decision).toBe('WAIT');
    expect(rsiBlocked.protections.rsiOk).toBe(false);

    // 5. Choppy flat sideways market without chart trigger
    const flatM5: Candle[] = Array.from({ length: 80 }, (_, i) => {
      const base = 3690 + (i % 2 === 0 ? 0.2 : -0.2);
      return {
        timeMs: fixture.m5[i].timeMs,
        open: base,
        high: base + 0.3,
        low: base - 0.3,
        close: base + (i % 2 === 0 ? -0.1 : 0.1),
        volume: 400,
      };
    });
    const choppyRes = await wideSpreadValidator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: flatM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(choppyRes.decision).toBe('WAIT');
    expect(formatScalpingAnalysisMessage(choppyRes, true)).toContain('WAIT &amp; SEE');

    // 6. Opposing H1 Resistance wall right ahead of entry (e.g. Resistance 3690.80 blocking BUY -> 3700)
    const wallH1 = fixture.h1.map((c) => ({ ...c }));
    wallH1[72] = { timeMs: wallH1[72].timeMs, open: 3688.0, high: 3690.8, low: 3687.5, close: 3689.0, volume: 650 };
    wallH1[73] = { timeMs: wallH1[73].timeMs, open: 3689.0, high: 3689.5, low: 3686.0, close: 3687.0, volume: 500 };
    wallH1[74] = { timeMs: wallH1[74].timeMs, open: 3687.0, high: 3688.0, low: 3685.5, close: 3686.5, volume: 500 };
    const wallRes = await wideSpreadValidator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: wallH1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(wallRes.decision).toBe('WAIT');
    expect(wallRes.protections.headroomOk).toBe(false);

    store.close();
  });

  it('maintains anti-repainting stability when forming M5 candle mutates and deduplicates across restarts', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scalp-dedup-'));
    const dbPath = path.join(tmpDir, 'state.db');
    const store1 = new SqliteStateStore(dbPath);
    const macroStore1 = new MacroContextStore(undefined, store1);
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
    const fixture = buildBullishScalpFixture(londonNowMs);

    // Mutate unclosed forming M5 bar wildly bearish — closed M5 history must keep decision intact
    const mutatedM5 = fixture.m5.map((c) => ({ ...c }));
    mutatedM5[79] = {
      ...mutatedM5[79],
      open: 3690,
      high: 3691,
      low: 3678,
      close: 3679,
      volume: 2000,
    };

    const validator1 = new ScalpingValidator({
      dxyProvider,
      macroStore: macroStore1,
      calendarService,
      stateStore: store1,
      cooldownMinutes: 10,
    });

    const first = await validator1.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: mutatedM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(first.validation.decision).toBe('BUY');
    expect(first.emittedSignal).not.toBeNull();
    store1.close();

    // Restart validator backed by same SQLite DB — same M5 candle must be deduplicated
    const store2 = new SqliteStateStore(dbPath);
    const validator2 = new ScalpingValidator({
      dxyProvider,
      macroStore: new MacroContextStore(undefined, store2),
      calendarService,
      stateStore: store2,
      cooldownMinutes: 10,
    });
    const second = await validator2.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: mutatedM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs + 20_000,
    });
    expect(second.emittedSignal).toBeNull();
    expect(second.suppressedReason).toMatch(/dedup/);

    // New closed M5 candle within 10-min cooldown is suppressed; after 10+ min cooldown it emits again
    const nextNowMs = londonNowMs + 5 * 60_000;
    const nextFixture = buildBullishScalpFixture(nextNowMs);
    const duringCooldown = await validator2.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: nextFixture.tick,
      m1Candles: nextFixture.m1,
      m5Candles: nextFixture.m5,
      m15Candles: nextFixture.m15,
      h1Candles: nextFixture.h1,
      h4Candles: nextFixture.h4,
      d1Candles: nextFixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: nextNowMs,
    });
    expect(duringCooldown.emittedSignal).toBeNull();
    expect(duringCooldown.suppressedReason).toMatch(/cooldown/);

    const afterCooldownMs = londonNowMs + 11 * 60_000;
    const afterFixture = buildBullishScalpFixture(afterCooldownMs);
    const afterCooldown = await validator2.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: afterFixture.tick,
      m1Candles: afterFixture.m1,
      m5Candles: afterFixture.m5,
      m15Candles: afterFixture.m15,
      h1Candles: afterFixture.h1,
      h4Candles: afterFixture.h4,
      d1Candles: afterFixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: afterCooldownMs,
    });
    expect(afterCooldown.emittedSignal).not.toBeNull();

    store2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists ScalpingConfigStore TP/SL targets and loads scalping env defaults cleanly', () => {
    const store = new SqliteStateStore(':memory:');
    const cfgStore = new ScalpingConfigStore({
      stateStore: store,
      defaultTpUsd: 10,
      defaultSlUsd: 10,
    });
    expect(cfgStore.getConfig().tpUsd).toBe(10);
    expect(cfgStore.getConfig().slUsd).toBe(10);

    const updated = cfgStore.updateTargets({ tpUsd: 15, slUsd: 8 });
    expect(updated.tpUsd).toBe(15);
    expect(updated.slUsd).toBe(8);

    const reloaded = new ScalpingConfigStore({
      stateStore: store,
      defaultTpUsd: 10,
      defaultSlUsd: 10,
    });
    expect(reloaded.getConfig().tpUsd).toBe(15);
    expect(reloaded.getConfig().slUsd).toBe(8);

    const reset = reloaded.resetToDefaults();
    expect(reset.tpUsd).toBe(10);
    expect(reset.slUsd).toBe(10);
    store.close();

    const envCfg = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '123:abc',
      ALLOWED_TELEGRAM_CHAT_ID: '999',
    });
    expect(envCfg.scalpEnabled).toBe(true);
    expect(envCfg.scalpTpUsd).toBe(15);
    expect(envCfg.scalpSlUsd).toBe(10);
    expect(envCfg.scalpCooldownMinutes).toBe(10);

    const defaultStore = new SqliteStateStore(':memory:');
    const defaultCfgStore = new ScalpingConfigStore({
      stateStore: defaultStore,
      migrateFromDisk: false,
    });
    expect(defaultCfgStore.getConfig().tpUsd).toBe(15);
    expect(defaultCfgStore.getConfig().slUsd).toBe(10);
    defaultCfgStore.updateTargets({ tpUsd: 18, slUsd: 14 });
    const resetDefault = defaultCfgStore.resetToDefaults();
    expect(resetDefault.tpUsd).toBe(15);
    expect(resetDefault.slUsd).toBe(10);
    defaultStore.close();
  });

  it('handles /scalp commands, custom TP/SL, toggle, and /scalp test in TelegramTradingBot', async () => {
    const store = new SqliteStateStore(':memory:');
    const config = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
      ALLOWED_TELEGRAM_CHAT_ID: '999999',
    });
    const provider = new MockMarketDataProvider({
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      initialPrice: 3690.0,
    });
    const macroStore = new MacroContextStore(undefined, store);
    const modeStore = new StrategyModeStore(undefined, store);
    const scalpingConfigStore = new ScalpingConfigStore({
      stateStore: store,
      defaultTpUsd: config.scalpTpUsd,
      defaultSlUsd: config.scalpSlUsd,
    });
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
    const scalpingValidator = new ScalpingValidator({
      dxyProvider,
      macroStore,
      calendarService,
      scalpingConfigStore,
      stateStore: store,
      cooldownMinutes: config.scalpCooldownMinutes,
    });
    const dispatcher = new SignalDispatcher();
    const emittedSignals: TradeSignal[] = [];
    dispatcher.onSignal((sig) => {
      emittedSignals.push(sig);
    });

    const bot = new TelegramTradingBot({
      config,
      provider,
      chartService: new QuickChartService(),
      alertManager: new AlertManager(store),
      dispatcher,
      decisionValidator: new DecisionValidator({
        dxyProvider,
        macroStore,
        calendarService,
        strategyModeStore: modeStore,
        stateStore: store,
        cooldownMinutes: 30,
      }),
      dxyProvider,
      macroStore,
      calendarService,
      feedMonitor: new FeedHealthMonitor({
        providerName: 'mock',
        symbol: 'XAUUSD',
        stateStore: store,
      }),
      strategyModeStore: modeStore,
      scalpingConfigStore,
      scalpingValidator,
      stateStore: store,
    });

    const grammy = bot.getGrammyBot();
    grammy.botInfo = {
      id: 123456,
      is_bot: true,
      first_name: 'TestBot',
      username: 'test_xau_bot',
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    };

    const sentMessages: Array<{ method: string; text?: string }> = [];
    grammy.api.config.use(async (_prev, method, payload) => {
      const p = payload as { text?: string } | undefined;
      sentMessages.push({ method, text: p?.text });
      return { ok: true, result: { message_id: sentMessages.length } } as never;
    });

    const makeCmdUpdate = (updateId: number, text: string) => ({
      update_id: updateId,
      message: {
        message_id: updateId,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999999, type: 'private' as const },
        from: { id: 999999, is_bot: false, first_name: 'Tester' },
        text,
        entities: [{ offset: 0, length: text.split(' ')[0].length, type: 'bot_command' as const }],
      },
    });

    // 1. /scalp set 12 8
    await grammy.handleUpdate(makeCmdUpdate(8801, '/scalp set 12 8'));
    expect(scalpingConfigStore.getConfig().tpUsd).toBe(12);
    expect(scalpingConfigStore.getConfig().slUsd).toBe(8);
    expect(sentMessages[sentMessages.length - 1].text).toContain('$12.00');
    expect(sentMessages[sentMessages.length - 1].text).toContain('$8.00');

    // 2. /scalp reset -> back to $15 / $10 (RRR 1:1.5)
    await grammy.handleUpdate(makeCmdUpdate(8802, '/scalp reset'));
    expect(scalpingConfigStore.getConfig().tpUsd).toBe(15);
    expect(scalpingConfigStore.getConfig().slUsd).toBe(10);

    // 3. /scalp off & /scalp on
    await grammy.handleUpdate(makeCmdUpdate(8803, '/scalp off'));
    expect(bot.isScalpingEnabled()).toBe(false);
    await grammy.handleUpdate(makeCmdUpdate(8804, '/scalp on'));
    expect(bot.isScalpingEnabled()).toBe(true);

    // 4. /scalp test sell
    await grammy.handleUpdate(makeCmdUpdate(8805, '/scalp test sell'));
    const lastTestMsg = sentMessages[sentMessages.length - 1].text ?? '';
    expect(lastTestMsg).toContain('SCALPING SELL');
    expect(lastTestMsg).toContain('TURUN');
    expect(lastTestMsg).toContain('SIMULASI TEST SCALPING');
    expect(emittedSignals.length).toBeGreaterThanOrEqual(1);
    const lastSig = emittedSignals[emittedSignals.length - 1];
    expect(lastSig.side).toBe('SELL');
    expect(lastSig.entry - lastSig.takeProfit1).toBeCloseTo(15, 2);
    expect(lastSig.stopLoss - lastSig.entry).toBeCloseTo(10, 2);

    // 5. /scalp (live analysis on mock provider)
    await grammy.handleUpdate(makeCmdUpdate(8806, '/scalp'));
    const analysisMsg = sentMessages[sentMessages.length - 1].text ?? '';
    expect(analysisMsg).toContain('SCALPING');

    // 6. Verify createSimulatedScalpDecision directly at 3690
    const simBuy = await createSimulatedScalpDecision({
      symbol: 'XAUUSD',
      side: 'BUY',
      tick: { symbol: 'XAUUSD', bid: 3689.8, ask: 3690.0, spreadPoints: 20, timestampMs: londonNowMs },
      m5Atr14: 1.5,
      m15Atr14: 2.5,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      tpUsd: 10,
      slUsd: 10,
      dxyProvider,
      macroStore,
    });
    expect(simBuy.entry).toBe(3690.0);
    expect(simBuy.takeProfit).toBe(3700.0);
    expect(simBuy.stopLoss).toBe(3680.0);

    await bot.stop();
    store.close();
  });

  it('rejects 2026-12-17 09:30 WIB-style overextended Counter-H1 Asian BUY into nearby H1 resistance & 78pt spread', async () => {
    // 2026-12-17 09:30:01 WIB = 02:30:01 UTC (ASIAN_RANGE)
    const asianNowMs = Date.parse('2026-12-17T02:30:01Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3680.9 + i * 0.12,
        ask: 3681.68 + i * 0.12,
        spreadPoints: 78,
        timestampMs: asianNowMs - (6 - i) * 10_000,
      });
    }

    const scalpValidator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });

    // H4 & H1 in DOWNTREND with H1 swing resistance wall at 3685.26 (only +$2.98 headroom from 3682.28)
    const h4 = makeRealisticBars({
      count: 80,
      startPrice: 3740,
      stepPerBar: -0.7,
      amplitude: 6.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs: asianNowMs,
      wickSize: 3.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3745,
      stepPerBar: -0.8,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs: asianNowMs,
      wickSize: 2.0,
    });
    // Stamp explicit H1 swing high wall at 3685.26 around bar 73 (strictly higher than 71,72 and 74,75)
    h1[70] = { timeMs: h1[70].timeMs, open: 3684.0, high: 3684.5, low: 3679.0, close: 3680.5, volume: 610 };
    h1[71] = { timeMs: h1[71].timeMs, open: 3680.5, high: 3682.8, low: 3678.5, close: 3681.0, volume: 620 };
    h1[72] = { timeMs: h1[72].timeMs, open: 3681.0, high: 3684.0, low: 3679.5, close: 3683.2, volume: 650 };
    h1[73] = { timeMs: h1[73].timeMs, open: 3683.2, high: 3685.26, low: 3680.5, close: 3682.0, volume: 700 };
    h1[74] = { timeMs: h1[74].timeMs, open: 3682.0, high: 3683.8, low: 3675.0, close: 3676.0, volume: 620 };
    h1[75] = { timeMs: h1[75].timeMs, open: 3676.0, high: 3678.0, low: 3672.0, close: 3674.0, volume: 580 };
    h1[76] = { timeMs: h1[76].timeMs, open: 3674.0, high: 3679.0, low: 3673.0, close: 3678.0, volume: 590 };
    h1[77] = { timeMs: h1[77].timeMs, open: 3678.0, high: 3681.5, low: 3676.0, close: 3680.0, volume: 600 };
    h1[78] = { timeMs: h1[78].timeMs, open: 3680.0, high: 3682.5, low: 3678.5, close: 3681.0, volume: 610 };

    // M15 consolidated around ~3665 all morning before spiking to 3681.5 at 09:00-09:30 -> Intraday VWAP ~3667
    const m15 = makeRealisticBars({
      count: 80,
      startPrice: 3664,
      stepPerBar: 0.02,
      amplitude: 1.2,
      tfMs: TIMEFRAME_MS.M15,
      nowMs: asianNowMs,
      wickSize: 0.8,
    });
    for (let i = 55; i < 76; i++) {
      m15[i] = {
        timeMs: m15[i].timeMs,
        open: 3664.5,
        high: 3666.5,
        low: 3663.5,
        close: 3665.5,
        volume: 850,
      };
    }
    m15[76] = { timeMs: m15[76].timeMs, open: 3665.5, high: 3672.5, low: 3665.0, close: 3672.0, volume: 700 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3672.0, high: 3679.8, low: 3671.5, close: 3679.0, volume: 750 };
    m15[78] = { timeMs: m15[78].timeMs, open: 3679.0, high: 3682.0, low: 3678.5, close: 3681.5, volume: 700 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3681.5, high: 3682.2, low: 3681.0, close: 3681.6, volume: 250 };

    // M5 rally overextended above VWAP (+$14+) with ATR ~$4
    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3664,
      stepPerBar: 0.05,
      amplitude: 1.2,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: asianNowMs,
      wickSize: 1.2,
    });
    m5[74] = { timeMs: m5[74].timeMs, open: 3671.5, high: 3674.83, low: 3671.0, close: 3674.5, volume: 700 };
    m5[75] = { timeMs: m5[75].timeMs, open: 3674.5, high: 3675.2, low: 3672.0, close: 3673.0, volume: 650 };
    m5[76] = { timeMs: m5[76].timeMs, open: 3673.0, high: 3677.5, low: 3672.5, close: 3677.0, volume: 850 };
    m5[77] = { timeMs: m5[77].timeMs, open: 3677.0, high: 3680.8, low: 3676.5, close: 3680.2, volume: 900 };
    m5[78] = { timeMs: m5[78].timeMs, open: 3680.2, high: 3682.4, low: 3679.8, close: 3681.8, volume: 950 };
    m5[79] = { timeMs: m5[79].timeMs, open: 3681.8, high: 3682.3, low: 3681.2, close: 3681.5, volume: 200 };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3678.0,
      stepPerBar: 0.09,
      amplitude: 0.3,
      tfMs: TIMEFRAME_MS.M1,
      nowMs: asianNowMs,
      wickSize: 0.2,
    });
    m1[38] = { timeMs: m1[38].timeMs, open: 3681.2, high: 3681.9, low: 3681.0, close: 3681.7, volume: 200 };
    m1[39] = { timeMs: m1[39].timeMs, open: 3681.7, high: 3682.0, low: 3681.4, close: 3681.6, volume: 60 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3695,
      stepPerBar: -1.5,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs: asianNowMs,
      wickSize: 4.0,
    });

    const tick: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3681.5,
      ask: 3682.28,
      spreadPoints: 78,
      timestampMs: asianNowMs,
    };

    expect(classifyMarketStructure(h1.slice(0, -1)).trend).toBe('DOWNTREND');

    const res = await scalpValidator.validate({
      symbol: 'XAUUSD',
      tick,
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 100,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 10,
      slUsd: 10,
      nowMs: asianNowMs,
    });

    expect(res.decision).toBe('WAIT');
    expect(res.protections.spreadOk).toBe(false);
    expect(res.protections.headroomOk).toBe(false);
    expect(res.protections.overextensionOk).toBe(false);
    expect(res.protections.blockers.some((b) => b.includes('Spread terlalu lebar'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('terhalang Resistance'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('Sesi Asia berlawanan arah tren utama H1'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('VWAP'))).toBe(true);

    store.close();
  });

  it('requires fresh cross for M5 BoS and blocks insufficient H1 headroom (< 60% of TP) even with tight spread and fresh BoS', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3689.1 + i * 0.12,
        ask: 3689.3 + i * 0.12,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 10_000,
      });
    }

    // 1. Fresh cross BoS returns BUY only on the crossing candle, NOT on subsequent bars above swing high
    const bosBars = makeRealisticBars({
      count: 25,
      startPrice: 3675,
      stepPerBar: 0.05,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: londonNowMs,
      wickSize: 0.5,
    });
    // Explicitly form swing high around 3678.0 at index 18 (between lower shoulders 16,17 and 19,20)
    bosBars[16] = { ...bosBars[16], high: 3676.0, low: 3674.0, close: 3675.2 };
    bosBars[17] = { ...bosBars[17], high: 3676.8, low: 3674.5, close: 3676.1 };
    bosBars[18] = { ...bosBars[18], high: 3678.0, low: 3675.0, close: 3677.2 };
    bosBars[19] = { ...bosBars[19], high: 3677.0, low: 3674.8, close: 3675.5 };
    bosBars[20] = { ...bosBars[20], high: 3676.5, low: 3674.2, close: 3675.0 };
    // Candle 21 crosses ABOVE 3678.0 -> fresh cross
    bosBars[21] = { ...bosBars[21], open: 3675.0, high: 3679.2, low: 3674.9, close: 3678.8 };
    const freshBos = detectBreakOfStructure(bosBars.slice(0, 22), 'M5', { requireFreshCross: true });
    expect(freshBos.direction).toBe('BUY');
    expect(freshBos.brokenLevel).toBe(3678.0);

    // Candle 22 continues closing above 3678.0 while prevClosed (21) was ALREADY above 3678.0 -> stale!
    bosBars[22] = { ...bosBars[22], open: 3678.8, high: 3681.5, low: 3678.5, close: 3681.0 };
    const staleBos = detectBreakOfStructure(bosBars.slice(0, 23), 'M5', { requireFreshCross: true });
    expect(staleBos.direction).toBeNull();
    // Legacy default without requireFreshCross remains backward-compatible for M15 validator
    expect(detectBreakOfStructure(bosBars.slice(0, 23), 'M15').direction).toBe('BUY');

    // 2. H1 Resistance wall at 3693.0 (+$3.00 room from 3690.0 < 60% of $10 TP) blocks BUY even during London with 20pt spread and M5 BoS
    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });
    const fixture = buildBullishScalpFixture(londonNowMs);
    const partialResH1 = fixture.h1.map((c) => ({ ...c }));
    partialResH1[72] = { timeMs: partialResH1[72].timeMs, open: 3688.0, high: 3691.5, low: 3687.5, close: 3690.5, volume: 650 };
    partialResH1[73] = { timeMs: partialResH1[73].timeMs, open: 3690.5, high: 3693.0, low: 3688.0, close: 3689.0, volume: 700 };
    partialResH1[74] = { timeMs: partialResH1[74].timeMs, open: 3689.0, high: 3691.0, low: 3686.5, close: 3687.5, volume: 580 };

    const wallBlocked = await validator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: partialResH1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(wallBlocked.decision).toBe('WAIT');
    expect(wallBlocked.protections.headroomOk).toBe(false);

    // 3. Spread 78 pts ($0.78 = 7.8% of $10 TP > 7.5% maxSpreadShareOfTp) is blocked even when maxSpreadPoints = 80;
    //    while 64 pts ($0.64 = 5.3% of default $12 TP) is allowed and 92 pts ($0.92 = 7.7% of $12 TP) is blocked
    const spreadBlocked = await validator.validate({
      symbol: 'XAUUSD',
      tick: { ...fixture.tick, ask: 3690.58, bid: 3689.8, spreadPoints: 78 },
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 10,
      slUsd: 10,
      nowMs: londonNowMs,
    });
    expect(spreadBlocked.decision).toBe('WAIT');
    expect(spreadBlocked.protections.spreadOk).toBe(false);

    const spread64DefaultRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { ...fixture.tick, ask: 3690.44, bid: 3689.8, spreadPoints: 64 },
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: londonNowMs,
    });
    expect(spread64DefaultRes.protections.spreadOk).toBe(true);

    const spread92DefaultRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { ...fixture.tick, ask: 3690.72, bid: 3689.8, spreadPoints: 92 },
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: londonNowMs,
    });
    expect(spread92DefaultRes.decision).toBe('WAIT');
    expect(spread92DefaultRes.protections.spreadOk).toBe(false);

    // 4. Anti-pucuk M5 RSI > 70 (new tighter rsiBuyMax = 70 vs old 74) is blocked as overbought
    const highRsiM5 = fixture.m5.map((c) => ({ ...c }));
    const rsiStart = highRsiM5[63].close;
    for (let idx = 64; idx <= 78; idx++) {
      const open = rsiStart + (idx - 64) * 0.45;
      const close = open + 0.45;
      highRsiM5[idx] = {
        ...highRsiM5[idx],
        open,
        high: close + 0.15,
        low: open - 0.1,
        close,
      };
    }
    const lastClosedClose = highRsiM5[78].close;
    highRsiM5[79] = {
      ...highRsiM5[79],
      open: lastClosedClose,
      high: lastClosedClose + 0.3,
      low: lastClosedClose - 0.2,
      close: lastClosedClose + 0.1,
    };
    const overboughtRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: {
        ...fixture.tick,
        bid: lastClosedClose - 0.1,
        ask: lastClosedClose + 0.1,
        spreadPoints: 20,
      },
      m1Candles: fixture.m1,
      m5Candles: highRsiM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(overboughtRes.decision).toBe('WAIT');
    expect(overboughtRes.protections.rsiOk).toBe(false);

    // 5. Distant M15 Liquidity Sweep (> 1.25x M5 ATR from entry) must NOT credit sweepAligned or waive Counter-H1 penalty
    const distantSweepM15 = fixture.m15.map((c) => ({ ...c }));
    const distantSweepM5 = fixture.m5.map((c) => ({ ...c }));
    const distantSweepD1 = fixture.d1.map((c) => ({ ...c }));
    // Put D1 PDL at 3683.5 (distance $6.50 > 1.25 * $2.32 = $2.90), and make m15[78] sweep below 3683.5 and close back above
    distantSweepD1[18] = { ...distantSweepD1[18], high: 3684.5, low: 3683.5 };
    distantSweepM15[78] = {
      ...distantSweepM15[78],
      open: 3684.2,
      high: 3690.2,
      low: 3682.1,
      close: 3689.8,
      volume: 700,
    };
    // Keep M5 free of any recent sweep near 3686-3690
    distantSweepM5[76] = { ...distantSweepM5[76], low: 3687.2 };
    distantSweepM5[77] = { ...distantSweepM5[77], low: 3686.9 };
    distantSweepM5[78] = { ...distantSweepM5[78], low: 3686.9 };
    const counterH1 = makeRealisticBars({
      count: 80,
      startPrice: 3745,
      stepPerBar: -0.5,
      amplitude: 3.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs: londonNowMs,
      wickSize: 1.5,
    });
    // Ensure H1 resistance is above 3705 so headroom isn't what drops structureAndFlowScore
    counterH1[72] = { ...counterH1[72], high: 3708.0, low: 3691.0, close: 3694.0 };
    counterH1[73] = { ...counterH1[73], high: 3709.5, low: 3692.0, close: 3693.0 };
    counterH1[74] = { ...counterH1[74], high: 3706.0, low: 3691.0, close: 3692.0 };
    const distantSweepRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: distantSweepM5,
      m15Candles: distantSweepM15,
      h1Candles: counterH1,
      h4Candles: fixture.h4,
      d1Candles: distantSweepD1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });
    expect(distantSweepRes.reasons.some((r) => r.includes('Liquidity Sweep'))).toBe(false);
    // Counter-H1 penalty (-8) applies even though distant M15 sweep exists at 3683.5 -> score drops vs aligned 80
    expect(distantSweepRes.confidenceScore.structureAndFlowScore).toBeLessThanOrEqual(17);

    store.close();
  });

  it('rejects 2026-12-17 22:00 WIB-style chasing Counter-H1 SELL with trapped SL, unconfirmed H1 support, M15 SIDEWAYS ribbon, and double-counted impulse', async () => {
    // 2026-12-17 22:00:37 WIB = 15:00:37 UTC (NY Overlap Killzone)
    const nyNowMs = Date.parse('2026-12-17T15:00:37Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    macroStore.setSafeHavenRisk('NORMAL');
    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });

    const h4 = makeRealisticBars({
      count: 80,
      startPrice: 3655,
      stepPerBar: 0.12,
      amplitude: 10.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs: nyNowMs,
      wickSize: 5.0,
    });
    for (let i = 65; i < 80; i++) {
      h4[i] = {
        timeMs: h4[i].timeMs,
        open: 3672,
        high: 3678.62,
        low: 3653.81,
        close: 3670,
        volume: 0,
      };
    }

    // H1 UPTREND with confirmed HH/HL, plus unconfirmed fresh H1 bar [78] low at 3662.19
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3640,
      stepPerBar: 0.45,
      amplitude: 6.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs: nyNowMs,
      wickSize: 4.5,
    });
    for (let i = 55; i < 70; i++) {
      h1[i] = {
        timeMs: h1[i].timeMs,
        open: 3675,
        high: 3681,
        low: 3668,
        close: 3677,
        volume: 0,
      };
    }
    h1[70] = { timeMs: h1[70].timeMs, open: 3675, high: 3684.85, low: 3670, close: 3680, volume: 0 };
    h1[71] = { timeMs: h1[71].timeMs, open: 3680, high: 3682, low: 3653.34, close: 3665, volume: 0 };
    h1[72] = { timeMs: h1[72].timeMs, open: 3673, high: 3683, low: 3672, close: 3681, volume: 0 };
    h1[73] = { timeMs: h1[73].timeMs, open: 3681, high: 3686.88, low: 3676, close: 3680, volume: 0 };
    h1[74] = { timeMs: h1[74].timeMs, open: 3680, high: 3683.03, low: 3670.36, close: 3678.6, volume: 0 };
    h1[75] = { timeMs: h1[75].timeMs, open: 3678.6, high: 3685.68, low: 3674.47, close: 3678.27, volume: 0 };
    h1[76] = { timeMs: h1[76].timeMs, open: 3678.27, high: 3682.95, low: 3672.17, close: 3677.98, volume: 0 };
    h1[77] = { timeMs: h1[77].timeMs, open: 3678.0, high: 3698.75, low: 3672.11, close: 3676.33, volume: 0 };
    h1[78] = { timeMs: h1[78].timeMs, open: 3676.26, high: 3676.34, low: 3662.19, close: 3668.57, volume: 0 };
    h1[79] = { timeMs: h1[79].timeMs, open: 3668.57, high: 3669.09, low: 3666.0, close: 3666.31, volume: 0 };

    // M15 with bullish EMA20 > EMA50 ribbon, high ATR (~$8.5), VWAP ~3676.5, and last close 3668.57
    const m15 = makeRealisticBars({
      count: 80,
      startPrice: 3668,
      stepPerBar: 0.14,
      amplitude: 5.5,
      tfMs: TIMEFRAME_MS.M15,
      nowMs: nyNowMs,
      wickSize: 2.2,
    });
    for (let i = 10; i < 66; i++) {
      const up = i % 2 === 0;
      m15[i] = {
        timeMs: m15[i].timeMs,
        open: up ? 3674.5 : 3676.5,
        high: 3680.0,
        low: 3671.5,
        close: up ? 3676.5 : 3674.5,
        volume: 0,
      };
    }
    for (let i = 66; i < 76; i++) {
      const up = i % 2 === 0;
      m15[i] = {
        timeMs: m15[i].timeMs,
        open: up ? 3677.5 : 3682.5,
        high: 3688.0,
        low: 3674.5,
        close: up ? 3682.5 : 3677.5,
        volume: 0,
      };
    }
    m15[76] = { timeMs: m15[76].timeMs, open: 3675.0, high: 3679.0, low: 3670.5, close: 3674.0, volume: 0 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3674.0, high: 3677.0, low: 3668.0, close: 3674.07, volume: 0 };
    m15[78] = { timeMs: m15[78].timeMs, open: 3674.02, high: 3676.25, low: 3668.21, close: 3668.57, volume: 0 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3668.62, high: 3669.09, low: 3665.53, close: 3666.31, volume: 0 };

    // M5 descending ribbon (9 < 21 < 50 ~ 3672 / 3674.5 / 3677.3), ATR ~$5.8, swing high 3676.25, and 21:55 bar opening ABOVE EMA9
    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3685,
      stepPerBar: -0.15,
      amplitude: 3.8,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: nyNowMs,
      wickSize: 1.8,
    });
    m5[69] = { timeMs: m5[69].timeMs, open: 3665.24, high: 3670.55, low: 3662.19, close: 3669.47, volume: 0 };
    m5[70] = { timeMs: m5[70].timeMs, open: 3669.49, high: 3672.47, low: 3669.37, close: 3671.59, volume: 0 };
    m5[71] = { timeMs: m5[71].timeMs, open: 3671.52, high: 3674.81, low: 3668.35, close: 3668.63, volume: 0 };
    m5[72] = { timeMs: m5[72].timeMs, open: 3668.63, high: 3670.21, low: 3666.13, close: 3666.91, volume: 0 };
    m5[73] = { timeMs: m5[73].timeMs, open: 3666.89, high: 3675.18, low: 3664.91, close: 3667.77, volume: 0 };
    m5[74] = { timeMs: m5[74].timeMs, open: 3674.33, high: 3675.79, low: 3672.20, close: 3674.07, volume: 0 };
    m5[75] = { timeMs: m5[75].timeMs, open: 3674.02, high: 3676.25, low: 3670.05, close: 3675.44, volume: 0 };
    m5[76] = { timeMs: m5[76].timeMs, open: 3675.67, high: 3676.15, low: 3672.51, close: 3674.01, volume: 0 };
    m5[77] = { timeMs: m5[77].timeMs, open: 3675.2, high: 3675.9, low: 3672.8, close: 3674.01, volume: 0 };
    m5[78] = { timeMs: m5[78].timeMs, open: 3674.06, high: 3675.13, low: 3668.21, close: 3668.57, volume: 0 };
    m5[79] = { timeMs: m5[79].timeMs, open: 3668.62, high: 3669.09, low: 3665.53, close: 3666.31, volume: 0 };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3682,
      stepPerBar: -0.35,
      amplitude: 0.4,
      tfMs: TIMEFRAME_MS.M1,
      nowMs: nyNowMs,
      wickSize: 0.3,
    });
    m1[38] = { timeMs: m1[38].timeMs, open: 3669.25, high: 3670.74, low: 3668.57, close: 3668.57, volume: 0 };
    m1[39] = { timeMs: m1[39].timeMs, open: 3668.62, high: 3669.09, low: 3665.53, close: 3666.31, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3640,
      stepPerBar: 2.0,
      amplitude: 6.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs: nyNowMs,
      wickSize: 6.0,
    });
    d1[18] = { timeMs: d1[18].timeMs, open: 3660, high: 3704.06, low: 3613.7, close: 3675, volume: 0 };

    const res = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: {
        symbol: 'frxXAUUSD',
        bid: 3666.31,
        ask: 3666.91,
        spreadPoints: 60,
        timestampMs: nyNowMs,
      },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 10,
      slUsd: 10,
      nowMs: nyNowMs,
    });

    expect(res.decision).toBe('WAIT');
    expect(res.metrics.h1Trend).toBe('UPTREND');
    expect(res.metrics.m15Trend).toBe('SIDEWAYS');
    expect(res.confidenceScore.trendScore).toBeLessThanOrEqual(18);
    expect(res.reasons.some((r) => r.includes('Pantulan M5'))).toBe(false);
    expect(res.confidenceScore.structureAndFlowScore).toBeLessThan(12);
    expect(res.confidenceScore.total).toBeLessThan(65);
    expect(res.protections.volatilityOk).toBe(false);
    expect(res.protections.headroomOk).toBe(false);
    expect(res.protections.overextensionOk).toBe(false);
    expect(res.protections.blockers.some((b) => b.includes('Jarak SL efektif'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('zona retest'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('3662.19'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('VWAP'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('EMA9 M5'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('close candle M5'))).toBe(true);
    expect(res.protections.blockers.some((b) => b.includes('Counter-trend terhadap H1'))).toBe(true);

    store.close();
  });

  it('awards M5 EMA pullback bounce when prev bar was on trend side and allows wider SL in high ATR', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('HAWKISH');

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3692.2 - i * 0.12,
        ask: 3692.4 - i * 0.12,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 10_000,
      });
    }

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });

    const fixture = buildBearishScalpFixture(londonNowMs);
    // Genuine pullback bounce: prev bar [77] closed below EMA9 (~3693), [78] wicked up to touch EMA9 and closed bearish below EMA9
    const pullbackM5 = fixture.m5.map((c) => ({ ...c }));
    pullbackM5[77] = {
      timeMs: pullbackM5[77].timeMs,
      open: 3693.0,
      high: 3693.2,
      low: 3691.5,
      close: 3691.8,
      volume: 600,
    };
    pullbackM5[78] = {
      timeMs: pullbackM5[78].timeMs,
      open: 3692.6,
      high: 3693.6,
      low: 3691.0,
      close: 3691.1,
      volume: 900,
    };
    pullbackM5[79] = {
      timeMs: pullbackM5[79].timeMs,
      open: 3691.2,
      high: 3691.4,
      low: 3691.0,
      close: 3691.1,
      volume: 100,
    };

    const bounceRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3691.1, ask: 3691.3, spreadPoints: 20, timestampMs: londonNowMs },
      m1Candles: fixture.m1,
      m5Candles: pullbackM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: londonNowMs,
    });

    expect(bounceRes.decision).toBe('SELL');
    expect(bounceRes.reasons.some((r) => r.includes('Pantulan M5 dari EMA 9/21 menuju bawah'))).toBe(true);

    // High ATR (~$5 M5 / ~$8 M15) with wider SL ($18) passes SL volatility safety
    const wideAtrM5 = pullbackM5.map((c, idx) =>
      idx >= 60 && idx <= 76
        ? { ...c, high: c.high + 2.2, low: c.low - 2.2 }
        : c
    );
    const wideAtrRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3691.1, ask: 3691.3, spreadPoints: 20, timestampMs: londonNowMs },
      m1Candles: fixture.m1,
      m5Candles: wideAtrM5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      tpUsd: 18,
      slUsd: 18,
      nowMs: londonNowMs,
    });
    expect(wideAtrRes.protections.volatilityOk).toBe(true);

    store.close();
  });

  it('captures 2026-12-18 08:45 WIB S/R Sweep Reversal SELL at 3707.66 with default TP $12 / SL $12 and 62pt Deriv spread', async () => {
    // 2026-12-18 08:50:02 WIB = 01:50:02 UTC (close of 08:45 WIB M5 bar, ASIAN_RANGE)
    const nowMs = Date.parse('2026-12-18T01:50:02Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    macroStore.setSafeHavenRisk('NORMAL');
    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });

    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3650,
      stepPerBar: 0.35,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs,
      wickSize: 2.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3675,
      stepPerBar: 0.25,
      amplitude: 5.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs,
      wickSize: 2.0,
    });
    for (let i = 50; i < 71; i++) {
      h1[i] = { ...h1[i], open: 3678, high: 3687, low: 3672, close: 3679, volume: 0 };
    }
    // Real 2026-12-17..18 H1 swings: low 3661.15 -> high 3719.16 -> LH 3716.01 -> HL 3685.43 (SIDEWAYS)
    h1[71] = { ...h1[71], open: 3668.62, high: 3677.89, low: 3661.15, close: 3672.17, volume: 0 };
    h1[72] = { ...h1[72], open: 3672.26, high: 3680.94, low: 3669.97, close: 3680.83, volume: 0 };
    h1[73] = { ...h1[73], open: 3680.78, high: 3710.54, low: 3680.43, close: 3708.39, volume: 0 };
    h1[74] = { ...h1[74], open: 3708.49, high: 3719.16, low: 3702.78, close: 3709.06, volume: 0 };
    h1[75] = { ...h1[75], open: 3709.14, high: 3714.46, low: 3704.62, close: 3714.35, volume: 0 };
    h1[76] = { ...h1[76], open: 3714.17, high: 3716.01, low: 3703.64, close: 3705.11, volume: 0 };
    h1[77] = { ...h1[77], open: 3697.06, high: 3698.39, low: 3687.49, close: 3690.48, volume: 0 };
    h1[78] = { ...h1[78], open: 3690.5, high: 3700.26, low: 3685.43, close: 3700.09, volume: 0 };
    h1[79] = { ...h1[79], open: 3700.1, high: 3712.44, low: 3693.56, close: 3707.66, volume: 0 };

    // Intraday M15 establishing Asian High 3709.60 & Intraday VWAP ~3694.61 before 08:45 M5 sweep
    const m15 = makeRealisticBars({
      count: 60,
      startPrice: 3686,
      stepPerBar: 0.08,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M15,
      nowMs,
      wickSize: 1.0,
    });
    const m15BaseIdx = m15.length - 12;
    const asianM15Sequence: Array<[number, number, number, number]> = [
      [3697.06, 3698.39, 3689.5, 3690.48],
      [3690.5, 3694.75, 3687.69, 3687.93],
      [3687.87, 3689.94, 3685.43, 3687.36],
      [3687.37, 3691.61, 3686.6, 3689.7],
      [3689.69, 3700.26, 3686.97, 3700.09],
      [3700.1, 3703.91, 3693.56, 3697.96],
      [3697.95, 3706.84, 3697.15, 3706.72],
      [3706.86, 3709.6, 3701.38, 3709.19],
    ];
    for (let k = 0; k < asianM15Sequence.length; k++) {
      const idx = m15BaseIdx + 3 + k;
      if (idx < m15.length - 1) {
        const [o, h, l, c] = asianM15Sequence[k];
        m15[idx] = { ...m15[idx], open: o, high: h, low: l, close: c, volume: 0 };
      }
    }
    m15[m15.length - 1] = {
      ...m15[m15.length - 1],
      open: 3709.22,
      high: 3712.44,
      low: 3707.33,
      close: 3707.66,
      volume: 0,
    };

    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3688,
      stepPerBar: 0.14,
      amplitude: 2.2,
      tfMs: TIMEFRAME_MS.M5,
      nowMs,
      wickSize: 1.5,
    });
    m5[74] = { ...m5[74], open: 3705.46, high: 3706.84, low: 3704.12, close: 3706.72, volume: 0 };
    m5[75] = { ...m5[75], open: 3706.86, high: 3707.57, low: 3701.38, close: 3702.71, volume: 0 };
    m5[76] = { ...m5[76], open: 3702.74, high: 3706.03, low: 3701.69, close: 3705.35, volume: 0 };
    m5[77] = { ...m5[77], open: 3705.35, high: 3709.6, low: 3703.43, close: 3709.19, volume: 0 };
    // Closed 08:45 M5 bar (m5[78] = 08:45..08:50 WIB): sweeps above Asian High 3709.60 to 3712.44, rejects & closes as Shooting Star at 3707.66
    m5[78] = {
      ...m5[78],
      open: 3709.22,
      high: 3712.44,
      low: 3707.33,
      close: 3707.66,
      volume: 0,
    };
    m5[79] = {
      ...m5[79],
      open: 3707.52,
      high: 3707.66,
      low: 3707.4,
      close: 3707.66,
      volume: 0,
    };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3704.5,
      stepPerBar: 0.14,
      amplitude: 0.3,
      tfMs: TIMEFRAME_MS.M1,
      nowMs,
      wickSize: 0.2,
    });
    m1[36] = { ...m1[36], open: 3709.24, high: 3710.63, low: 3708.38, close: 3710.12, volume: 0 };
    m1[37] = { ...m1[37], open: 3710.13, high: 3710.56, low: 3709.24, close: 3709.24, volume: 0 };
    m1[38] = { ...m1[38], open: 3709.72, high: 3709.72, low: 3707.33, close: 3707.66, volume: 0 };
    m1[39] = { ...m1[39], open: 3707.52, high: 3707.66, low: 3707.4, close: 3707.66, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3650,
      stepPerBar: 1.5,
      amplitude: 5.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs,
      wickSize: 4.0,
    });

    const res = await validator.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: {
        symbol: 'frxXAUUSD',
        bid: 3707.66,
        ask: 3708.28,
        spreadPoints: 62,
        timestampMs: nowMs,
      },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });

    expect(res.validation.protections.spreadOk).toBe(true);
    expect(res.validation.tpUsd).toBe(12);
    expect(res.validation.slUsd).toBe(12);
    // With raised Asian minimum score (80), this score-72 Sweep Reversal is honestly filtered to WAIT
    expect(res.validation.confidenceScore.total).toBe(72);
    expect(res.validation.confidenceScore.minRequiredScore).toBe(80);
    expect(res.validation.decision).toBe('WAIT');
    expect(res.emittedSignal).toBeNull();
    expect(
      res.validation.protections.blockers.some((b) =>
        b.includes('72/100 belum mencapai ambang minimal 80/100')
      )
    ).toBe(true);

    store.close();
  });

  it('blocks 2026-12-18 19:05 WIB dead-cat Sweep Reversal BUY & 19:04 WIB rapid M1 surge against HTF EMA resistance, while rejecting invalidated M15 sweeps', async () => {
    // 2026-12-18 19:05:02 WIB = 12:05:02 UTC (NY Overlap Killzone)
    const now1905Ms = Date.parse('2026-12-18T12:05:02Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    macroStore.setSafeHavenRisk('NORMAL');

    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3655,
      stepPerBar: 0.4,
      amplitude: 5.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs: now1905Ms,
      wickSize: 2.5,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3685,
      stepPerBar: -0.35,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs: now1905Ms,
      wickSize: 2.0,
    });
    // Establish H1 Support pivot at 3648.47 and next resistance well above 3677
    for (let i = 65; i < 74; i++) {
      h1[i] = { ...h1[i], open: 3680, high: 3685, low: 3672, close: 3678, volume: 0 };
    }
    h1[74] = { ...h1[74], open: 3678, high: 3680.25, low: 3668.0, close: 3670.0, volume: 0 };
    h1[75] = { ...h1[75], open: 3670, high: 3677.42, low: 3655.0, close: 3665.85, volume: 0 };
    h1[76] = { ...h1[76], open: 3665.8, high: 3665.8, low: 3648.47, close: 3653.25, volume: 0 };
    h1[77] = { ...h1[77], open: 3653.22, high: 3655.02, low: 3649.1, close: 3654.35, volume: 0 };
    h1[78] = { ...h1[78], open: 3654.37, high: 3655.03, low: 3649.2, close: 3649.5, volume: 0 };
    h1[79] = { ...h1[79], open: 3649.17, high: 3654.22, low: 3648.94, close: 3653.67, volume: 0 };

    // Intraday M15 establishing VWAP ~3674.68 and 18:45 M15 sweeping below 3648.47
    const m15 = makeRealisticBars({
      count: 60,
      startPrice: 3695,
      stepPerBar: -0.45,
      amplitude: 2.0,
      tfMs: TIMEFRAME_MS.M15,
      nowMs: now1905Ms,
      wickSize: 1.5,
    });
    for (let i = 36; i < 56; i++) {
      m15[i] = { ...m15[i], open: 3675, high: 3679, low: 3671, close: 3674.5, volume: 0 };
    }
    m15[56] = { ...m15[56], open: 3654.37, high: 3655.03, low: 3650.44, close: 3650.44, volume: 0 };
    m15[57] = { ...m15[57], open: 3650.33, high: 3653.54, low: 3649.15, close: 3650.0, volume: 0 };
    m15[58] = { ...m15[58], open: 3650.0, high: 3651.76, low: 3647.22, close: 3649.15, volume: 0 };
    m15[59] = { ...m15[59], open: 3649.17, high: 3654.22, low: 3648.94, close: 3653.67, volume: 0 };

    // M5: 18:50 swept below 3648.47, 18:55 held above 3648.47, 19:00 printed Bullish Marubozu + BoS above 3653.54
    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3668,
      stepPerBar: -0.25,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: now1905Ms,
      wickSize: 0.9,
    });
    m5[72] = { ...m5[72], open: 3651.01, high: 3652.63, low: 3650.57, close: 3650.57, volume: 0 };
    m5[73] = { ...m5[73], open: 3650.43, high: 3653.54, low: 3650.25, close: 3652.06, volume: 0 };
    m5[74] = { ...m5[74], open: 3652.06, high: 3652.73, low: 3649.95, close: 3651.75, volume: 0 };
    m5[75] = { ...m5[75], open: 3650.0, high: 3650.57, low: 3649.0, close: 3649.1, volume: 0 };
    m5[76] = { ...m5[76], open: 3648.17, high: 3649.45, low: 3647.81, close: 3648.85, volume: 0 };
    m5[77] = { ...m5[77], open: 3648.88, high: 3651.76, low: 3648.77, close: 3649.15, volume: 0 };
    m5[78] = { ...m5[78], open: 3649.17, high: 3654.22, low: 3648.94, close: 3653.67, volume: 0 };
    m5[79] = { ...m5[79], open: 3653.69, high: 3654.22, low: 3653.49, close: 3653.67, volume: 0 };

    // M1 at 19:05 has 4 green bars 19:00..19:03 and a tiny -$0.14 micro-pause at 19:04 still well above M1 EMA9
    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3649.0,
      stepPerBar: 0.0,
      amplitude: 0.35,
      tfMs: TIMEFRAME_MS.M1,
      nowMs: now1905Ms,
      wickSize: 0.2,
    });
    m1[34] = { ...m1[34], open: 3649.17, high: 3651.04, low: 3648.94, close: 3651.04, volume: 0 };
    m1[35] = { ...m1[35], open: 3650.89, high: 3652.31, low: 3649.99, close: 3651.52, volume: 0 };
    m1[36] = { ...m1[36], open: 3651.49, high: 3652.63, low: 3651.19, close: 3652.63, volume: 0 };
    m1[37] = { ...m1[37], open: 3652.6, high: 3653.69, low: 3652.5, close: 3653.66, volume: 0 };
    m1[38] = { ...m1[38], open: 3653.81, high: 3654.22, low: 3653.33, close: 3653.67, volume: 0 };
    m1[39] = { ...m1[39], open: 3653.69, high: 3654.0, low: 3653.56, close: 3653.67, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3680,
      stepPerBar: 0.5,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs: now1905Ms,
      wickSize: 4.0,
    });
    d1[18] = { ...d1[18], open: 3675, high: 3719.16, low: 3653.34, close: 3680, volume: 0 };

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });

    const res1905 = await validator.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: {
        symbol: 'frxXAUUSD',
        bid: 3653.67,
        ask: 3654.27,
        spreadPoints: 60,
        timestampMs: now1905Ms,
      },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: now1905Ms,
    });

    expect(res1905.validation.decision).toBe('WAIT');
    expect(res1905.emittedSignal).toBeNull();
    expect(
      res1905.validation.protections.blockers.some(
        (b) => b.includes('EMA 50 M5') || b.includes('Counter-trend terhadap H1')
      )
    ).toBe(true);

    // 2. Intra-M5 rapid M1 surge at 19:04:02 WIB (before 19:00 M5 closes) triggers BUY immediately
    const now1904Ms = Date.parse('2026-12-18T12:04:02Z');
    const validatorM1 = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });
    const m5Until1904 = m5.slice(0, 78).concat([{ ...m5[78], high: 3653.69, close: 3653.66 }]);
    const m15Until1904 = m15.slice(0, 59).concat([{ ...m15[59], high: 3653.69, close: 3653.66 }]);
    const m1Until1904 = m1.slice(0, 38).map((c, idx) =>
      idx >= 34 && idx <= 37 ? c : { ...c, high: Math.min(c.high, 3651.76) }
    );
    m1Until1904.push({
      timeMs: m1[38].timeMs,
      open: 3653.66,
      high: 3653.8,
      low: 3653.5,
      close: 3653.66,
      volume: 0,
    });

    const res1904 = await validatorM1.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: {
        symbol: 'frxXAUUSD',
        bid: 3653.66,
        ask: 3654.26,
        spreadPoints: 60,
        timestampMs: now1904Ms,
      },
      m1Candles: m1Until1904,
      m5Candles: m5Until1904,
      m15Candles: m15Until1904,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: now1904Ms,
    });

    expect(res1904.validation.decision).toBe('WAIT');
    expect(res1904.emittedSignal).toBeNull();

    // 3. Invalidated M15 sweep (e.g. M15 18:45 swept 3653.14, then newer M5 19:00 closed down at 3648.47, and 19:05 bounced) must NOT trigger Sweep Reversal
    const now1910Ms = Date.parse('2026-12-18T12:10:02Z');
    const brokenH1 = h1.map((c) => ({ ...c, timeMs: c.timeMs }));
    const brokenM15 = makeRealisticBars({
      count: 60,
      startPrice: 3695,
      stepPerBar: -0.45,
      amplitude: 2.0,
      tfMs: TIMEFRAME_MS.M15,
      nowMs: now1910Ms,
      wickSize: 1.5,
    });
    for (let i = 36; i < 57; i++) {
      brokenM15[i] = { ...brokenM15[i], open: 3675, high: 3679, low: 3671, close: 3674.5, volume: 0 };
    }
    brokenM15[57] = { ...brokenM15[57], open: 3668, high: 3669, low: 3664, close: 3665.85, volume: 0 };
    // 18:45..19:00 M15 swept 3653.14 (low 3651.68) and closed 3656.65
    brokenM15[58] = { ...brokenM15[58], open: 3665.8, high: 3665.8, low: 3651.68, close: 3656.65, volume: 0 };
    brokenM15[59] = { ...brokenM15[59], open: 3656.77, high: 3656.97, low: 3648.16, close: 3653.98, volume: 0 };

    const brokenM5 = makeRealisticBars({
      count: 80,
      startPrice: 3672,
      stepPerBar: -0.25,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: now1910Ms,
      wickSize: 0.9,
    });
    brokenM5[75] = { ...brokenM5[75], open: 3655.22, high: 3657.85, low: 3651.68, close: 3654.87, volume: 0 };
    brokenM5[76] = { ...brokenM5[76], open: 3655.03, high: 3657.44, low: 3654.4, close: 3656.65, volume: 0 };
    // 19:00..19:05 M5 (after 18:45..19:00 M15) smashed below 3653.14 & 3648.47, closing at 3646.50
    brokenM5[77] = { ...brokenM5[77], open: 3656.77, high: 3656.97, low: 3646.16, close: 3646.5, volume: 0 };
    // 19:05..19:10 M5 bounced inside waterfall to 3653.98 without clearing EMA9
    brokenM5[78] = { ...brokenM5[78], open: 3646.44, high: 3653.98, low: 3646.17, close: 3653.98, volume: 0 };
    brokenM5[79] = { ...brokenM5[79], open: 3653.98, high: 3654.1, low: 3653.7, close: 3653.98, volume: 0 };
    const brokenM1 = m1.map((c) => ({ ...c, timeMs: c.timeMs + 5 * 60_000 }));
    const brokenTick: MarketTick = {
      symbol: 'frxXAUUSD',
      bid: 3653.98,
      ask: 3654.58,
      spreadPoints: 60,
      timestampMs: now1910Ms,
    };
    const validatorBroken = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });
    const brokenRes = await validatorBroken.validate({
      symbol: 'frxXAUUSD',
      tick: brokenTick,
      m1Candles: brokenM1.slice(0, 38),
      m5Candles: brokenM5,
      m15Candles: brokenM15,
      h1Candles: brokenH1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: now1910Ms,
    });
    expect(brokenRes.decision).toBe('WAIT');

    store.close();
  });

  it('captures sharp downward price drop surge (SCALPING SELL) via M5 surge and rapid closed-M1 drop', async () => {
    const nowMs = Date.parse('2026-12-18T12:05:02Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('HAWKISH');

    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3740,
      stepPerBar: -0.6,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs,
      wickSize: 2.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3720,
      stepPerBar: -0.2,
      amplitude: 3.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs,
      wickSize: 1.5,
    });
    for (let i = 65; i < 80; i++) {
      h1[i] = { ...h1[i], open: 3695, high: 3698, low: 3670, close: 3694, volume: 0 };
    }
    const m15 = makeRealisticBars({
      count: 60,
      startPrice: 3696,
      stepPerBar: 0.0,
      amplitude: 1.0,
      tfMs: TIMEFRAME_MS.M15,
      nowMs,
      wickSize: 0.8,
    });
    for (let i = 45; i < 59; i++) {
      m15[i] = { ...m15[i], open: 3695.5, high: 3698.0, low: 3694.5, close: 3696.0, volume: 0 };
    }
    m15[59] = { ...m15[59], open: 3696.0, high: 3696.2, low: 3691.2, close: 3691.5, volume: 0 };

    // Range around 3695-3697 with swing low 3693.2, followed by sudden Bearish Marubozu breaking BoS down to 3691.50
    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3695.5,
      stepPerBar: 0.0,
      amplitude: 0.7,
      tfMs: TIMEFRAME_MS.M5,
      nowMs,
      wickSize: 0.4,
    });
    for (let i = 55; i < 78; i++) {
      m5[i] = {
        ...m5[i],
        open: i % 2 === 0 ? 3695.0 : 3696.2,
        high: 3697.0,
        low: i === 74 ? 3693.2 : 3694.2,
        close: i % 2 === 0 ? 3696.2 : 3695.0,
        volume: 0,
      };
    }
    m5[77] = { ...m5[77], open: 3695.2, high: 3696.5, low: 3694.5, close: 3696.0, volume: 0 };
    m5[78] = {
      ...m5[78],
      open: 3696.0,
      high: 3696.2,
      low: 3691.2,
      close: 3691.5,
      volume: 0,
    };
    m5[79] = {
      ...m5[79],
      open: 3691.5,
      high: 3691.8,
      low: 3691.2,
      close: 3691.5,
      volume: 0,
    };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3695.5,
      stepPerBar: 0.0,
      amplitude: 0.25,
      tfMs: TIMEFRAME_MS.M1,
      nowMs,
      wickSize: 0.15,
    });
    for (let i = 0; i < 35; i++) {
      m1[i] = { ...m1[i], open: 3695.2, high: 3696.1, low: 3694.5, close: 3695.5, volume: 0 };
    }
    m1[35] = { ...m1[35], open: 3695.8, high: 3695.9, low: 3694.0, close: 3694.2, volume: 0 };
    m1[36] = { ...m1[36], open: 3694.2, high: 3694.3, low: 3692.8, close: 3692.9, volume: 0 };
    m1[37] = { ...m1[37], open: 3692.9, high: 3693.1, low: 3691.8, close: 3692.0, volume: 0 };
    m1[38] = { ...m1[38], open: 3692.0, high: 3692.2, low: 3691.2, close: 3691.5, volume: 0 };
    m1[39] = { ...m1[39], open: 3691.5, high: 3691.7, low: 3691.3, close: 3691.5, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3730,
      stepPerBar: -1.5,
      amplitude: 3.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs,
      wickSize: 3.0,
    });
    d1[18] = { ...d1[18], open: 3705, high: 3715, low: 3670, close: 3695, volume: 0 };

    const validatorM5 = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });

    const m5DropRes = await validatorM5.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3691.5, ask: 3691.9, spreadPoints: 40, timestampMs: nowMs },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs,
    });

    expect(m5DropRes.validation.decision).toBe('SELL');
    expect(m5DropRes.validation.decisionLabel).toBe('SCALPING SELL');
    expect(m5DropRes.emittedSignal).not.toBeNull();

    // Also verify intra-M5 rapid M1 drop emits SELL when M5 ribbon is aligned in downtrend
    const now1904Ms = Date.parse('2026-12-18T12:04:02Z');
    const validatorM1Drop = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });
    const m5DowntrendRibbon = makeRealisticBars({
      count: 78,
      startPrice: 3711,
      stepPerBar: -0.2,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: Date.parse('2026-12-18T11:55:02Z'),
      wickSize: 0.5,
    });
    m5DowntrendRibbon[74] = {
      ...m5DowntrendRibbon[74],
      open: 3697.8,
      high: 3698.6,
      low: 3696.2,
      close: 3696.5,
      volume: 0,
    };
    m5DowntrendRibbon[75] = {
      ...m5DowntrendRibbon[75],
      open: 3696.5,
      high: 3696.8,
      low: 3694.4,
      close: 3694.7,
      volume: 0,
    };
    m5DowntrendRibbon[76] = {
      ...m5DowntrendRibbon[76],
      open: 3695.8,
      high: 3695.9,
      low: 3694.7,
      close: 3694.9,
      volume: 0,
    };
    m5DowntrendRibbon[77] = {
      ...m5DowntrendRibbon[77],
      open: 3695.0,
      high: 3695.3,
      low: 3694.7,
      close: 3694.9,
      volume: 0,
    };
    m5DowntrendRibbon.push({ ...m5[78], low: 3691.8, close: 3692.0 });
    const m1DropRes = await validatorM1Drop.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3692.0, ask: 3692.4, spreadPoints: 40, timestampMs: now1904Ms },
      m1Candles: m1.slice(0, 39),
      m5Candles: m5DowntrendRibbon,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs: now1904Ms,
    });

    expect(m1DropRes.validation.decision).toBe('SELL');
    expect(m1DropRes.emittedSignal).not.toBeNull();
    expect(m1DropRes.validation.reasons.some((r) => r.includes('Lonjakan cepat M1'))).toBe(true);

    store.close();
  });

  it('blocks overextended NY breakdown far below Intraday VWAP (>2x TP) instead of bypassing with recent 4h VWAP', async () => {
    // 2026-12-18 20:31:02 WIB = 13:31:02 UTC (NY Overlap Killzone)
    const nowMs = Date.parse('2026-12-18T13:31:02Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');

    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3740,
      stepPerBar: -1.4,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H4,
      nowMs,
      wickSize: 2.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3715,
      stepPerBar: -0.75,
      amplitude: 4.5,
      tfMs: TIMEFRAME_MS.H1,
      nowMs,
      wickSize: 4.5,
    });
    for (let i = 70; i < 80; i++) {
      h1[i] = { ...h1[i], open: 3655, high: 3662, low: 3649, close: 3653, volume: 0 };
    }

    // Earlier morning M15 bars descended gradually from 3692 -> 3654 (pulling full-day VWAP up to ~3672),
    // while the last 4 hours (16 M15 bars) consolidated at 3651-3657 (recent 4h VWAP ~3654)
    const m15 = makeRealisticBars({
      count: 64,
      startPrice: 3692,
      stepPerBar: -0.8,
      amplitude: 1.0,
      tfMs: TIMEFRAME_MS.M15,
      nowMs,
      wickSize: 0.8,
    });
    for (let i = 47; i < 63; i++) {
      const up = i % 2 === 0;
      m15[i] = {
        ...m15[i],
        open: up ? 3652.0 : 3655.5,
        high: 3656.5,
        low: 3651.2,
        close: up ? 3655.5 : 3652.0,
        volume: 0,
      };
    }
    m15[63] = { ...m15[63], open: 3652.0, high: 3652.5, low: 3646.0, close: 3646.2, volume: 0 };

    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3654,
      stepPerBar: 0.0,
      amplitude: 0.8,
      tfMs: TIMEFRAME_MS.M5,
      nowMs,
      wickSize: 0.4,
    });
    for (let i = 55; i < 78; i++) {
      m5[i] = {
        ...m5[i],
        open: i % 2 === 0 ? 3653.0 : 3654.8,
        high: 3656.0,
        low: 3651.5,
        close: i % 2 === 0 ? 3654.8 : 3653.0,
        volume: 0,
      };
    }
    m5[77] = { ...m5[77], open: 3654.5, high: 3655.0, low: 3651.5, close: 3652.2, volume: 0 };
    m5[78] = { ...m5[78], open: 3652.2, high: 3652.5, low: 3646.0, close: 3646.2, volume: 0 };

    // 2-bar M1 drop starting at 3652.0 (within EMA9) down to 3646.2 (-$5.80)
    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3653.5,
      stepPerBar: 0.0,
      amplitude: 0.3,
      tfMs: TIMEFRAME_MS.M1,
      nowMs,
      wickSize: 0.2,
    });
    for (let i = 0; i < 36; i++) {
      m1[i] = { ...m1[i], open: 3653.0, high: 3654.2, low: 3651.5, close: 3652.8, volume: 0 };
    }
    m1[36] = { ...m1[36], open: 3652.4, high: 3652.6, low: 3650.8, close: 3651.0, volume: 0 };
    m1[37] = { ...m1[37], open: 3651.0, high: 3651.2, low: 3646.0, close: 3646.2, volume: 0 };
    m1[38] = { ...m1[38], open: 3646.2, high: 3646.5, low: 3646.0, close: 3646.2, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3730,
      stepPerBar: -1.5,
      amplitude: 3.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs,
      wickSize: 3.0,
    });
    d1[18] = { ...d1[18], open: 3710, high: 3718, low: 3640, close: 3660, volume: 0 };

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });

    const res = await validator.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3646.2, ask: 3646.84, spreadPoints: 64, timestampMs: nowMs },
      m1Candles: m1.slice(0, 38),
      m5Candles: m5.slice(0, 78).concat([{ ...m5[78], high: 3652.5, low: 3646.0, close: 3646.2 }]),
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs,
    });

    expect(res.validation.decision).toBe('WAIT');
    expect(res.emittedSignal).toBeNull();
    expect(res.validation.protections.overextensionOk).toBe(false);
    expect(res.validation.protections.blockers.some((b) => b.includes('VWAP'))).toBe(true);

    store.close();
  });

  it('blocks 2026-12-18 20:47 WIB-style dead-cat bounce BUY against triple downtrend, stale post-crash sweep, and fading M1 surge', async () => {
    // 2026-12-18 20:47:22 WIB = 13:47:22 UTC
    const nowMs = Date.parse('2026-12-18T13:47:22Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    const configStore = new ScalpingConfigStore({
      stateStore: store,
      defaultTpUsd: 10,
      defaultSlUsd: 10,
    });

    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3735,
      stepPerBar: -1.3,
      amplitude: 4.5,
      tfMs: TIMEFRAME_MS.H4,
      nowMs,
      wickSize: 2.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3715,
      stepPerBar: -0.8,
      amplitude: 3.5,
      tfMs: TIMEFRAME_MS.H1,
      nowMs,
      wickSize: 2.0,
    });
    // H1 DOWNTREND: LH 3712.44 < 3719.16 and LL 3643.85 < 3670.17, support 3642.82
    for (let i = 66; i < 74; i++) {
      h1[i] = { ...h1[i], open: 3695, high: 3705, low: 3675, close: 3690, volume: 0 };
    }
    h1[74] = { ...h1[74], open: 3700, high: 3719.16, low: 3688, close: 3710, volume: 0 };
    h1[75] = { ...h1[75], open: 3710, high: 3711, low: 3670.17, close: 3675, volume: 0 };
    h1[76] = { ...h1[76], open: 3675, high: 3712.44, low: 3672, close: 3678, volume: 0 };
    h1[77] = { ...h1[77], open: 3678, high: 3680, low: 3642.82, close: 3654, volume: 0 };
    h1[78] = { ...h1[78], open: 3654, high: 3655, low: 3647.22, close: 3649.15, volume: 0 };
    h1[79] = { ...h1[79], open: 3649.17, high: 3660.01, low: 3648.94, close: 3655.97, volume: 0 };

    const m15 = makeRealisticBars({
      count: 60,
      startPrice: 3695,
      stepPerBar: -0.75,
      amplitude: 1.5,
      tfMs: TIMEFRAME_MS.M15,
      nowMs,
      wickSize: 1.0,
    });
    for (let i = 45; i < 58; i++) {
      m15[i] = { ...m15[i], open: 3658, high: 3660, low: 3653, close: 3655, volume: 0 };
    }
    m15[58] = { ...m15[58], open: 3656.99, high: 3658.28, low: 3650.42, close: 3651.01, volume: 0 };
    m15[59] = { ...m15[59], open: 3650.98, high: 3651.46, low: 3634.57, close: 3644.55, volume: 0 };

    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3672,
      stepPerBar: -0.25,
      amplitude: 1.2,
      tfMs: TIMEFRAME_MS.M5,
      nowMs,
      wickSize: 0.8,
    });
    for (let i = 55; i < 76; i++) {
      m5[i] = { ...m5[i], open: 3656.5, high: 3658.5, low: 3652.0, close: 3654.0, volume: 0 };
    }
    // 20:30 crash -> 20:35 deep low 3634.57 -> 20:40 recovery above 3642.82 (false sweep)
    m5[76] = { ...m5[76], open: 3650.98, high: 3651.46, low: 3636.83, close: 3638.33, volume: 0 };
    m5[77] = { ...m5[77], open: 3638.42, high: 3641.99, low: 3634.57, close: 3641.56, volume: 0 };
    m5[78] = { ...m5[78], open: 3641.71, high: 3645.69, low: 3641.11, close: 3644.55, volume: 0 };
    m5[79] = { ...m5[79], open: 3644.47, high: 3648.81, low: 3643.7, close: 3647.38, volume: 0 };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3642.0,
      stepPerBar: 0.0,
      amplitude: 0.3,
      tfMs: TIMEFRAME_MS.M1,
      nowMs,
      wickSize: 0.2,
    });
    for (let i = 0; i < 35; i++) {
      m1[i] = { ...m1[i], open: 3642.5, high: 3644.2, low: 3640.5, close: 3642.0, volume: 0 };
    }
    m1[35] = { ...m1[35], open: 3641.97, high: 3643.83, low: 3641.85, close: 3643.78, volume: 0 };
    m1[36] = { ...m1[36], open: 3644.01, high: 3645.69, low: 3643.36, close: 3644.55, volume: 0 };
    m1[37] = { ...m1[37], open: 3644.47, high: 3646.99, low: 3643.7, close: 3646.99, volume: 0 };
    m1[38] = { ...m1[38], open: 3646.88, high: 3648.62, low: 3646.88, close: 3648.36, volume: 0 };
    // Live forming M1 bar (20:47) reversing down from 3648.81 high to 3647.38
    m1[39] = { ...m1[39], open: 3648.6, high: 3648.81, low: 3647.2, close: 3647.38, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3730,
      stepPerBar: -1.5,
      amplitude: 3.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs,
      wickSize: 3.0,
    });
    d1[18] = { ...d1[18], open: 3710, high: 3719.16, low: 3653.34, close: 3660, volume: 0 };

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      scalpingConfigStore: configStore,
      stateStore: store,
      cooldownMinutes: 10,
    });

    const res = await validator.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3647.38, ask: 3648.04, spreadPoints: 66, timestampMs: nowMs },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      nowMs,
    });

    expect(res.validation.decision).not.toBe('BUY');
    expect(res.emittedSignal).toBeNull();
    expect(res.validation.reasons.some((r) => r.includes('Bullish Liquidity Sweep'))).toBe(false);

    store.close();
  });

  it('blocks LATE_NY scalping and defers dedup/cooldown until commitEmittedSignal is called', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('DOVISH');

    const tickAnalyzer = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3689.2 + i * 0.12,
        ask: 3689.4 + i * 0.12,
        spreadPoints: 20,
        timestampMs: londonNowMs - (6 - i) * 15_000,
      });
    }

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      tickAnalyzer,
      cooldownMinutes: 10,
    });

    const fixture = buildBullishScalpFixture(londonNowMs);
    const baseInput = {
      symbol: 'XAUUSD',
      tick: fixture.tick,
      m1Candles: fixture.m1,
      m5Candles: fixture.m5,
      m15Candles: fixture.m15,
      h1Candles: fixture.h1,
      h4Candles: fixture.h4,
      d1Candles: fixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      tpUsd: 10,
      slUsd: 10,
      nowMs: londonNowMs,
    };

    // Without commitOnMatch, a failed Telegram send must not consume cooldown/dedup
    const uncommitted = await validator.evaluateForAutoSignal(baseInput, { commitOnMatch: false });
    expect(uncommitted.emittedSignal).not.toBeNull();

    const retryBeforeCommit = await validator.evaluateForAutoSignal(baseInput, {
      commitOnMatch: false,
    });
    expect(retryBeforeCommit.emittedSignal).not.toBeNull();

    validator.commitEmittedSignal(uncommitted.validation, londonNowMs);
    const afterCommit = await validator.evaluateForAutoSignal(baseInput);
    expect(afterCommit.emittedSignal).toBeNull();
    expect(afterCommit.suppressedReason).toContain('dedup');

    // Late NY (01:05 WIB = 18:05 UTC) must be blocked by sessionOk
    const lateNyMs = Date.parse('2026-12-16T18:05:02Z');
    const lateNyFixture = buildBullishScalpFixture(lateNyMs);
    const lateNyRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { ...lateNyFixture.tick, timestampMs: lateNyMs },
      m1Candles: lateNyFixture.m1,
      m5Candles: lateNyFixture.m5,
      m15Candles: lateNyFixture.m15,
      h1Candles: lateNyFixture.h1,
      h4Candles: lateNyFixture.h4,
      d1Candles: lateNyFixture.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      tpUsd: 10,
      slUsd: 10,
      nowMs: lateNyMs,
    });
    expect(lateNyRes.decision).toBe('WAIT');
    expect(lateNyRes.protections.sessionOk).toBe(false);
    expect(lateNyRes.protections.blockers.some((b) => b.includes('Late NY'))).toBe(true);

    store.close();
  });

  it('captures 2026-12-21 08:05–08:45 WIB morning Asian breakdown SELL despite lagging M15 EMA20/50, VWAP cross, and stale broken H1 pivots', async () => {
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    macroStore.setSafeHavenRisk('NORMAL');

    // Scenario A: 2026-12-21 08:05:02 WIB = 01:05:02 UTC (ASIAN_RANGE)
    // Bearish Engulfing sweeps Asian High 3688.04 (3689.70) & slams through Intraday VWAP (~3681.5) to close at 3678.48
    const now0805Ms = Date.parse('2026-12-21T01:05:02Z');
    const h4 = makeRealisticBars({
      count: 60,
      startPrice: 3710,
      stepPerBar: -0.7,
      amplitude: 4.5,
      tfMs: TIMEFRAME_MS.H4,
      nowMs: now0805Ms,
      wickSize: 2.0,
    });
    const h1 = makeRealisticBars({
      count: 80,
      startPrice: 3685,
      stepPerBar: -0.1,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.H1,
      nowMs: now0805Ms,
      wickSize: 2.0,
    });
    for (let i = 55; i < 71; i++) {
      h1[i] = { ...h1[i], open: 3676, high: 3681, low: 3672, close: 3677, volume: 0 };
    }
    // Stale historical H1 low at 3675.59 & 3670.57 already sliced through by Friday crash to 3628.07
    h1[71] = { ...h1[71], open: 3679, high: 3681, low: 3675.59, close: 3678, volume: 0 };
    h1[72] = { ...h1[72], open: 3678, high: 3682, low: 3676.2, close: 3677, volume: 0 };
    h1[73] = { ...h1[73], open: 3677, high: 3678, low: 3670.57, close: 3674, volume: 0 };
    h1[74] = { ...h1[74], open: 3674, high: 3675, low: 3628.07, close: 3638.29, volume: 0 };
    h1[75] = { ...h1[75], open: 3638.31, high: 3655, low: 3635.88, close: 3651.16, volume: 0 };
    h1[76] = { ...h1[76], open: 3651.2, high: 3662, low: 3648, close: 3655, volume: 0 };
    h1[77] = { ...h1[77], open: 3655, high: 3660, low: 3650, close: 3654, volume: 0 };
    h1[78] = { ...h1[78], open: 3674.27, high: 3688.04, low: 3667.26, close: 3685.81, volume: 0 };
    h1[79] = { ...h1[79], open: 3685.81, high: 3689.7, low: 3677.15, close: 3678.48, volume: 0 };

    const m15 = makeRealisticBars({
      count: 60,
      startPrice: 3652,
      stepPerBar: 0.05,
      amplitude: 1.4,
      tfMs: TIMEFRAME_MS.M15,
      nowMs: now0805Ms,
      wickSize: 0.8,
    });
    // Pre-open Friday bars (prior trading day, before Monday 07:00 WIB open) keep M15 EMA20 ~3662
    for (let i = 0; i < 55; i++) {
      m15[i] = {
        ...m15[i],
        timeMs: m15[i].timeMs - 48 * 60 * 60 * 1000,
        open: 3653,
        high: 3657,
        low: 3649,
        close: 3654,
        volume: 0,
      };
    }
    // Morning Asian open (07:00..08:00 WIB) creates VWAP ~3680.9 & Asian High 3688.04
    m15[55] = { ...m15[55], open: 3674.27, high: 3674.9, low: 3667.26, close: 3673.84, volume: 0 };
    m15[56] = { ...m15[56], open: 3673.89, high: 3686.83, low: 3671.8, close: 3685.99, volume: 0 };
    m15[57] = { ...m15[57], open: 3685.97, high: 3688.04, low: 3683.23, close: 3685.37, volume: 0 };
    m15[58] = { ...m15[58], open: 3685.51, high: 3686.81, low: 3680.9, close: 3685.81, volume: 0 };
    m15[59] = { ...m15[59], open: 3685.81, high: 3689.7, low: 3677.15, close: 3678.48, volume: 0 };

    const m5 = makeRealisticBars({
      count: 80,
      startPrice: 3654,
      stepPerBar: 0.15,
      amplitude: 1.0,
      tfMs: TIMEFRAME_MS.M5,
      nowMs: now0805Ms,
      wickSize: 0.7,
    });
    for (let i = 0; i < 66; i++) {
      m5[i] = { ...m5[i], open: 3653, high: 3656, low: 3650, close: 3654, volume: 0 };
    }
    for (let i = 66; i < 73; i++) {
      const baseP = 3671 + (i - 66) * 2.1;
      m5[i] = { ...m5[i], open: baseP, high: baseP + 2.2, low: baseP - 0.5, close: baseP + 1.9, volume: 0 };
    }
    m5[73] = { ...m5[73], open: 3685.97, high: 3686.04, low: 3683.23, close: 3684.64, volume: 0 };
    m5[74] = { ...m5[74], open: 3684.64, high: 3688.04, low: 3683.68, close: 3688.04, volume: 0 };
    m5[75] = { ...m5[75], open: 3687.85, high: 3688.04, low: 3684.82, close: 3685.37, volume: 0 };
    m5[76] = { ...m5[76], open: 3685.51, high: 3686.81, low: 3683.09, close: 3685.88, volume: 0 };
    m5[77] = { ...m5[77], open: 3683.14, high: 3685.81, low: 3680.9, close: 3685.81, volume: 0 };
    // 08:00..08:05 closed bar sweeps 3688.04 -> 3689.70 and reverses cleanly through VWAP to 3678.48
    m5[78] = { ...m5[78], open: 3685.81, high: 3689.7, low: 3677.15, close: 3678.48, volume: 0 };
    m5[79] = { ...m5[79], open: 3678.5, high: 3679.0, low: 3678.1, close: 3678.48, volume: 0 };

    const m1 = makeRealisticBars({
      count: 40,
      startPrice: 3686,
      stepPerBar: -0.2,
      amplitude: 0.3,
      tfMs: TIMEFRAME_MS.M1,
      nowMs: now0805Ms,
      wickSize: 0.2,
    });
    m1[37] = { ...m1[37], open: 3682.48, high: 3682.59, low: 3678.3, close: 3678.75, volume: 0 };
    m1[38] = { ...m1[38], open: 3678.73, high: 3680.54, low: 3677.15, close: 3678.48, volume: 0 };
    m1[39] = { ...m1[39], open: 3678.5, high: 3678.7, low: 3678.3, close: 3678.48, volume: 0 };

    const d1 = makeRealisticBars({
      count: 20,
      startPrice: 3710,
      stepPerBar: -1.5,
      amplitude: 4.0,
      tfMs: TIMEFRAME_MS.D1,
      nowMs: now0805Ms,
      wickSize: 4.0,
    });
    d1[18] = { ...d1[18], open: 3690.5, high: 3712.44, low: 3628.07, close: 3651.16, volume: 0 };

    const validator0805 = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });

    const res0805 = await validator0805.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3678.48, ask: 3679.21, spreadPoints: 73, timestampMs: now0805Ms },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs: now0805Ms,
    });

    expect(res0805.validation.decision).toBe('SELL');
    expect(res0805.validation.decisionLabel).toBe('SCALPING SELL');
    expect(res0805.emittedSignal).not.toBeNull();
    expect(res0805.validation.reasons.some((r) => r.includes('menembus VWAP'))).toBe(true);

    // Scenario B: 2026-12-21 08:45:02 WIB = 01:45:02 UTC (ASIAN_RANGE)
    // Bearish Marubozu pullback rejection at 3670.33 while M15 EMA20 is still > EMA50 (lagging),
    // but M15 close turned below sloping M15 EMA9 and stale broken H1 pivots (3670.57/3661.15) are ignored
    const now0845Ms = Date.parse('2026-12-21T01:45:02Z');
    const m150845 = m15.slice(0, 59).concat([
      { timeMs: m15[59].timeMs, open: 3685.81, high: 3689.7, low: 3672.22, close: 3672.4, volume: 0 },
      { timeMs: m15[59].timeMs + TIMEFRAME_MS.M15, open: 3672.5, high: 3674.09, low: 3668.39, close: 3671.09, volume: 0 },
      { timeMs: m15[59].timeMs + 2 * TIMEFRAME_MS.M15, open: 3671.18, high: 3677.82, low: 3669.68, close: 3670.33, volume: 0 },
      { timeMs: m15[59].timeMs + 3 * TIMEFRAME_MS.M15, open: 3670.33, high: 3670.8, low: 3670.0, close: 3670.33, volume: 0 },
    ]);
    const m50845 = m5.slice(0, 79).concat([
      { timeMs: m5[78].timeMs + TIMEFRAME_MS.M5, open: 3678.5, high: 3679.91, low: 3673.62, close: 3675.99, volume: 0 },
      { timeMs: m5[78].timeMs + 2 * TIMEFRAME_MS.M5, open: 3676.22, high: 3676.69, low: 3672.22, close: 3672.4, volume: 0 },
      { timeMs: m5[78].timeMs + 3 * TIMEFRAME_MS.M5, open: 3672.5, high: 3674.09, low: 3669.81, close: 3670.45, volume: 0 },
      { timeMs: m5[78].timeMs + 4 * TIMEFRAME_MS.M5, open: 3670.59, high: 3672.8, low: 3670.01, close: 3672.47, volume: 0 },
      { timeMs: m5[78].timeMs + 5 * TIMEFRAME_MS.M5, open: 3672.36, high: 3672.47, low: 3668.39, close: 3671.09, volume: 0 },
      { timeMs: m5[78].timeMs + 6 * TIMEFRAME_MS.M5, open: 3671.18, high: 3677.82, low: 3670.85, close: 3675.76, volume: 0 },
      { timeMs: m5[78].timeMs + 7 * TIMEFRAME_MS.M5, open: 3675.72, high: 3677.73, low: 3674.95, close: 3675.93, volume: 0 },
      { timeMs: m5[78].timeMs + 8 * TIMEFRAME_MS.M5, open: 3675.51, high: 3675.79, low: 3669.68, close: 3670.33, volume: 0 },
      { timeMs: m5[78].timeMs + 9 * TIMEFRAME_MS.M5, open: 3670.33, high: 3670.6, low: 3670.0, close: 3670.33, volume: 0 },
    ]);
    const m10845 = m1.map((c) => ({ ...c, timeMs: c.timeMs + 40 * TIMEFRAME_MS.M1 }));
    m10845[37] = { ...m10845[37], open: 3674.8, high: 3675.0, low: 3671.8, close: 3672.0, volume: 0 };
    m10845[38] = { ...m10845[38], open: 3672.0, high: 3672.2, low: 3669.7, close: 3670.33, volume: 0 };
    m10845[39] = { ...m10845[39], open: 3670.33, high: 3670.5, low: 3670.1, close: 3670.33, volume: 0 };

    const validator0845 = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });
    const res0845 = await validator0845.evaluateForAutoSignal({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3670.33, ask: 3671.06, spreadPoints: 73, timestampMs: now0845Ms },
      m1Candles: m10845,
      m5Candles: m50845,
      m15Candles: m150845,
      h1Candles: h1,
      h4Candles: h4,
      d1Candles: d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 10,
      slUsd: 10,
      nowMs: now0845Ms,
    });

    // With raised Asian minimum score (80), res0805 (81) still passes, while res0845 (79) is honestly filtered to WAIT
    expect(res0845.validation.confidenceScore.total).toBe(79);
    expect(res0845.validation.confidenceScore.minRequiredScore).toBe(80);
    expect(res0845.validation.decision).toBe('WAIT');
    expect(res0845.emittedSignal).toBeNull();
    expect(
      res0845.validation.protections.blockers.some((b) =>
        b.includes('79/100 belum mencapai ambang minimal 80/100')
      )
    ).toBe(true);
    expect(res0845.validation.metrics.nearestSupport).toBe(3628.07);

    store.close();
  });

  it('treats unconfirmed recent H1 extreme as soft wall (40% TP) only when HTF+M15+M5+VWAP align, and captures solid 4-TF breakout continuation', async () => {
    const nowMs = Date.parse('2026-12-24T04:15:02Z'); // 11:15:02 WIB (ASIAN_RANGE, >= 08:00 WIB)
    const base = buildBullishScalpFixture(nowMs);

    // Prepare M5 ribbon uptrend (EMA9 > EMA21 > EMA50) and a solid Bullish Marubozu freshly breaking H1 high 3690.50
    const m5 = base.m5.map((c) => ({ ...c }));
    const lastClosedIdx = m5.length - 2;
    const prevClosedIdx = m5.length - 3;
    const h1 = base.h1.map((c) => ({ ...c }));
    // Make last closed H1 bar a fresh unconfirmed local high at 3690.50 (higher than previous 2 H1 bars)
    h1[h1.length - 4] = { ...h1[h1.length - 4], high: 3687.5, low: 3683.0, open: 3684.0, close: 3686.5 };
    h1[h1.length - 3] = { ...h1[h1.length - 3], high: 3689.0, low: 3684.5, open: 3686.5, close: 3688.0 };
    h1[h1.length - 2] = { ...h1[h1.length - 2], high: 3690.5, low: 3686.0, open: 3688.0, close: 3689.5 };
    // Shift M5 bars so prevClosed is below 3690.50 and lastClosed is a clean breakout Marubozu closing at 3691.50 (no pullback touch of EMA21)
    m5[prevClosedIdx] = {
      ...m5[prevClosedIdx],
      open: 3688.0,
      high: 3689.4,
      low: 3687.8,
      close: 3689.0,
    };
    m5[lastClosedIdx] = {
      ...m5[lastClosedIdx],
      open: 3689.0,
      high: 3691.55,
      low: 3688.95,
      close: 3691.5,
      volume: 800,
    };
    m5[m5.length - 1] = {
      ...m5[m5.length - 1],
      open: 3691.5,
      high: 3691.7,
      low: 3691.3,
      close: 3691.5,
    };
    const m1 = base.m1.map((c) => ({ ...c }));
    m1[m1.length - 2] = {
      ...m1[m1.length - 2],
      open: 3690.0,
      high: 3691.55,
      low: 3689.9,
      close: 3691.5,
    };
    const m15 = base.m15.map((c) => ({ ...c }));
    m15[m15.length - 2] = {
      ...m15[m15.length - 2],
      open: 3687.5,
      high: 3691.6,
      low: 3687.2,
      close: 3691.5,
    };

    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore: new MacroContextStore(path.join(os.tmpdir(), `macro-bo-${Date.now()}.json`)),
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });

    // 1. Solid breakout continuation through 3690.50 with 4-TF alignment & open headroom >= $12 -> BUY
    const boPass = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3691.5, ask: 3692.1, spreadPoints: 60, timestampMs: nowMs },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: base.h4,
      d1Candles: base.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });
    expect(boPass.decision).toBe('BUY');
    expect(boPass.reasons.some((r) => r.includes('Breakout continuation'))).toBe(true);

    // 2. Same breakout but M1 opposing (3 bearish bars closing below EMA9) -> rejected
    const m1Opposed = m1.map((c, idx) =>
      idx >= m1.length - 4 && idx < m1.length - 1
        ? { ...c, open: 3691.5 - (idx - (m1.length - 4)), high: 3691.6, low: 3686.0, close: 3686.5 }
        : c
    );
    const boOpposedM1 = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3691.5, ask: 3692.1, spreadPoints: 60, timestampMs: nowMs },
      m1Candles: m1Opposed,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      h4Candles: base.h4,
      d1Candles: base.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });
    expect(boOpposedM1.reasons.some((r) => r.includes('Breakout continuation'))).toBe(false);

    // 3. Soft wall behavior: unconfirmed recent H1 high $5.20 above ask (between 40%=$4.80 and 55%=$6.60)
    // stays labeled soft wall when blocked (< $4.80) and does NOT trigger H4/H1 blocker at $5.20
    const h1SoftBlock = h1.map((c) => ({ ...c }));
    h1SoftBlock[h1SoftBlock.length - 2] = {
      ...h1SoftBlock[h1SoftBlock.length - 2],
      high: 3694.0, // ask 3692.1 -> $1.90 < $4.80 soft wall min
    };
    const softBlocked = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3691.5, ask: 3692.1, spreadPoints: 60, timestampMs: nowMs },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1SoftBlock,
      h4Candles: base.h4,
      d1Candles: base.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });
    expect(softBlocked.protections.headroomOk).toBe(false);
    expect(softBlocked.protections.blockers.some((b) => b.includes('[soft wall]'))).toBe(true);

    const h1SoftPass = h1.map((c) => ({ ...c }));
    h1SoftPass[h1SoftPass.length - 2] = {
      ...h1SoftPass[h1SoftPass.length - 2],
      high: 3697.3, // ask 3692.1 -> $5.20 (>= $4.80 soft wall min, < $6.60 hard wall min)
    };
    const softPassed = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3691.5, ask: 3692.1, spreadPoints: 60, timestampMs: nowMs },
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1SoftPass,
      h4Candles: base.h4,
      d1Candles: base.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });
    expect(softPassed.protections.blockers.some((b) => b.includes('3697.30'))).toBe(false);
    // And breakout continuation itself requires full 100% TP headroom ($12), so it does NOT fire into 3697.30
    expect(softPassed.reasons.some((r) => r.includes('Breakout continuation'))).toBe(false);
  });

  it('supports /scalp mode [strict|balanced|auto] and cb:scalp:mode:cycle without adding a new slash command', async () => {
    // Ensure no new top-level slash command was added
    const cmdNames = TELEGRAM_BOT_COMMANDS.map((c) => c.command);
    expect(cmdNames).not.toContain('automode');
    expect(cmdNames).not.toContain('auto');
    expect(cmdNames).toContain('scalp');

    const store = new SqliteStateStore(':memory:');
    const config = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
      ALLOWED_TELEGRAM_CHAT_ID: '999999',
    });
    const provider = new MockMarketDataProvider({
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
      initialPrice: 3690.0,
    });
    const macroStore = new MacroContextStore(undefined, store);
    const modeStore = new StrategyModeStore(undefined, store);
    modeStore.setMode('strict');
    const scalpingConfigStore = new ScalpingConfigStore({
      stateStore: store,
      defaultTpUsd: 12,
      defaultSlUsd: 12,
    });
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
    const scalpingValidator = new ScalpingValidator({
      dxyProvider,
      macroStore,
      calendarService,
      scalpingConfigStore,
      stateStore: store,
      cooldownMinutes: 10,
    });
    const bot = new TelegramTradingBot({
      config,
      provider,
      chartService: new QuickChartService(),
      alertManager: new AlertManager(store),
      dispatcher: new SignalDispatcher(),
      decisionValidator: new DecisionValidator({
        dxyProvider,
        macroStore,
        calendarService,
        strategyModeStore: modeStore,
        stateStore: store,
        cooldownMinutes: 30,
      }),
      dxyProvider,
      macroStore,
      calendarService,
      feedMonitor: new FeedHealthMonitor({
        providerName: 'mock',
        symbol: 'XAUUSD',
        stateStore: store,
      }),
      strategyModeStore: modeStore,
      scalpingConfigStore,
      scalpingValidator,
      stateStore: store,
    });

    const grammy = bot.getGrammyBot();
    grammy.botInfo = {
      id: 123456,
      is_bot: true,
      first_name: 'TestBot',
      username: 'test_xau_bot',
      can_join_groups: false,
      can_read_all_group_messages: false,
      supports_inline_queries: false,
      can_connect_to_business: false,
      has_main_web_app: false,
    };
    const sentMessages: Array<{ method: string; text?: string }> = [];
    grammy.api.config.use(async (_prev, method, payload) => {
      const p = payload as { text?: string } | undefined;
      sentMessages.push({ method, text: p?.text });
      return { ok: true, result: { message_id: sentMessages.length } } as never;
    });

    const sendCmd = async (updateId: number, text: string) => {
      await grammy.handleUpdate({
        update_id: updateId,
        message: {
          message_id: updateId,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 999999, type: 'private' },
          from: { id: 999999, is_bot: false, first_name: 'User' },
          text,
          entities: [{ offset: 0, length: text.split(' ')[0].length, type: 'bot_command' as const }],
        },
      } as never);
    };

    await sendCmd(1, '/scalp mode auto');
    expect(modeStore.getMode()).toBe('auto');
    expect(sentMessages[sentMessages.length - 1]?.text).toContain('AUTO');

    await sendCmd(2, '/scalp mode');
    expect(sentMessages[sentMessages.length - 1]?.text).toContain('efektif STRICT');

    // Cycle callback: auto -> strict -> balanced -> auto
    const triggerCycle = async (updateId: number) => {
      await grammy.handleUpdate({
        update_id: updateId,
        callback_query: {
          id: `cb-${updateId}`,
          from: { id: 999999, is_bot: false, first_name: 'User' },
          chat_instance: 'ci',
          data: 'cb:scalp:mode:cycle',
          message: {
            message_id: 1,
            date: Math.floor(Date.now() / 1000),
            chat: { id: 999999, type: 'private' },
            text: 'menu',
          },
        },
      } as never);
    };

    await triggerCycle(3);
    expect(modeStore.getMode()).toBe('strict');
    await triggerCycle(4);
    expect(modeStore.getMode()).toBe('balanced');
    await triggerCycle(5);
    expect(modeStore.getMode()).toBe('auto');

    store.close();
  });

  it('computes ordered Buy/Sell zones and renders them inside /scalp analysis output', async () => {
    const nowMs = Date.parse('2026-12-24T05:05:00Z'); // 12:05 WIB
    const base = buildBullishScalpFixture(nowMs);
    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore: new MacroContextStore(path.join(os.tmpdir(), `macro-zone-${Date.now()}.json`)),
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      cooldownMinutes: 10,
    });

    const result = await validator.validate({
      symbol: 'frxXAUUSD',
      tick: { symbol: 'frxXAUUSD', bid: 3695.0, ask: 3695.6, spreadPoints: 60, timestampMs: nowMs },
      m1Candles: base.m1,
      m5Candles: base.m5,
      m15Candles: base.m15,
      h1Candles: base.h1,
      h4Candles: base.h4,
      d1Candles: base.d1,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      maxSpreadPoints: 80,
      tpUsd: 12,
      slUsd: 12,
      nowMs,
    });

    expect(result.zones).toBeDefined();
    if (result.zones?.buyNearZone) {
      expect(result.zones.buyNearZone.high).toBeLessThanOrEqual(3695.0);
      expect(result.zones.buyNearZone.low).toBeLessThanOrEqual(result.zones.buyNearZone.high);
    }
    if (result.zones?.buyMainZone && result.zones?.buyNearZone) {
      expect(result.zones.buyMainZone.high).toBeLessThan(result.zones.buyNearZone.low);
    }
    if (result.zones?.sellNearZone) {
      expect(result.zones.sellNearZone.low).toBeGreaterThanOrEqual(3695.0);
      expect(result.zones.sellNearZone.high).toBeGreaterThanOrEqual(result.zones.sellNearZone.low);
    }
    if (result.zones?.sellMajorZone && result.zones?.sellNearZone) {
      expect(result.zones.sellMajorZone.low).toBeGreaterThan(result.zones.sellNearZone.high);
    }

    const html = formatScalpingAnalysisMessage(result, true);
    expect(html).toContain('Peta Zona Intraday');
    expect(html).toContain('Buy Zone');
  });

  it('enforces Anti-Stacking (max 1 OPEN/side within 24h) and 45m post-SL cooldown while honoring raised defaults', async () => {
    const londonNowMs = Date.parse('2026-12-09T08:32:00Z');
    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('NEUTRAL');
    macroStore.setSafeHavenRisk('NORMAL');
    const validator = new ScalpingValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      stateStore: store,
      cooldownMinutes: 10,
    });
    const base = buildBullishScalpFixture(londonNowMs);
    const runBuyCheck = () =>
      validator.validate({
        symbol: 'XAUUSD',
        tick: base.tick,
        m1Candles: base.m1,
        m5Candles: base.m5,
        m15Candles: base.m15,
        h1Candles: base.h1,
        h4Candles: base.h4,
        d1Candles: base.d1,
        equityUsd: 1000,
        riskPercent: 1,
        pointSize: 0.01,
        maxSpreadPoints: 45,
        nowMs: londonNowMs,
      });

    // Baseline passes with new default TP $15 / SL $10 (RRR 1:1.5)
    const clean = await runBuyCheck();
    expect(clean.decision).toBe('BUY');
    expect(clean.tpUsd).toBe(15);
    expect(clean.slUsd).toBe(10);
    expect(clean.confidenceScore.minRequiredScore).toBe(75);

    // 1. Stale OPEN BUY (>24h ago) is ignored
    store.insertSignalHistory({
      id: 'stale-open-buy',
      source: 'SCALPING',
      origin: 'LIVE',
      symbol: 'XAUUSD',
      side: 'BUY',
      entryPrice: 3680,
      stopLoss: 3670,
      takeProfit1: 3695,
      emittedAtMs: londonNowMs - 25 * 60 * 60_000,
      status: 'OPEN',
    });
    expect((await runBuyCheck()).decision).toBe('BUY');

    // 2. Opposite-side OPEN SELL does not block BUY
    store.insertSignalHistory({
      id: 'open-sell',
      source: 'SCALPING',
      origin: 'LIVE',
      symbol: 'XAUUSD',
      side: 'SELL',
      entryPrice: 3692,
      stopLoss: 3702,
      takeProfit1: 3677,
      emittedAtMs: londonNowMs - 15 * 60_000,
      status: 'OPEN',
    });
    expect((await runBuyCheck()).decision).toBe('BUY');

    // 3. Active same-side OPEN BUY blocks new BUY via Anti-Stacking
    store.insertSignalHistory({
      id: 'open-buy',
      source: 'SCALPING',
      origin: 'LIVE',
      symbol: 'XAUUSD',
      side: 'BUY',
      entryPrice: 3689,
      stopLoss: 3679,
      takeProfit1: 3704,
      emittedAtMs: londonNowMs - 15 * 60_000,
      status: 'OPEN',
    });
    const stacked = await runBuyCheck();
    expect(stacked.decision).toBe('WAIT');
    expect(stacked.protections.blockers[0]).toContain('Anti-Stacking aktif');

    // 4. Recent same-side SL_HIT (<45m ago) triggers post-SL cooldown
    store.updateSignalHistoryOutcome('open-buy', {
      status: 'SL_HIT',
      hitPrice: 3679,
      hitAtMs: londonNowMs - 20 * 60_000,
      lastCheckedAtMs: londonNowMs - 20 * 60_000,
      note: 'Test SL',
    });
    const cooled = await runBuyCheck();
    expect(cooled.decision).toBe('WAIT');
    expect(cooled.protections.blockers[0]).toContain('Cooldown pasca-SL aktif');
    expect(cooled.protections.blockers[0]).toContain('25 menit tersisa');

    // 5. After 45m cooldown expires, BUY is allowed again
    store.updateSignalHistoryOutcome('open-buy', {
      status: 'SL_HIT',
      hitPrice: 3679,
      hitAtMs: londonNowMs - 46 * 60_000,
      lastCheckedAtMs: londonNowMs - 46 * 60_000,
      note: 'Test SL expired',
    });
    expect((await runBuyCheck()).decision).toBe('BUY');

    store.close();
  });
});
