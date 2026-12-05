import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelegramTradingBot } from '../src/bot/TelegramBot.js';
import {
  formatAnalisaMessage,
  format3StageSignalNotification,
} from '../src/bot/formatters.js';
import { TelegramRateLimiter } from '../src/bot/telegramRateLimiter.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService, EconomicEvent } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { dispatchPendingPreNewsReminders } from '../src/engine/preNewsPositioning.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { SignalDispatcher } from '../src/engine/TradeSignal.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { Candle, MarketTick, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

function makeSwingWave(
  count: number,
  endTimeMs: number,
  startPrice: number,
  trendPerBar: number,
  tfMs: number,
  amplitude = 4
): Candle[] {
  const startMs = endTimeMs - (count - 1) * tfMs;
  return Array.from({ length: count }, (_, i) => {
    const wave = Math.sin((i / 10) * Math.PI * 2) * amplitude;
    const prevWave = Math.sin(((i - 1) / 10) * Math.PI * 2) * amplitude;
    const open = startPrice + i * trendPerBar + prevWave;
    const close = startPrice + i * trendPerBar + wave;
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

function buildPreNewsBullishMarketData(nowMs: number, anchorDayStartWibMs: number) {
  const d1 = makeSwingWave(45, nowMs, 3450, 4.0, TIMEFRAME_MS.D1, 8);
  const h4 = makeSwingWave(60, nowMs, 3540, 1.8, TIMEFRAME_MS.H4, 6);

  // H1 uptrend with explicit H1 pivot low support at 3645.0 (H1 ATR ~ 7.5)
  const h1 = makeSwingWave(80, nowMs, 3590, 0.7, TIMEFRAME_MS.H1, 5.5);
  h1[70] = { timeMs: h1[70].timeMs, open: 3650, high: 3654, low: 3647, close: 3647.5, volume: 450 };
  h1[71] = { timeMs: h1[71].timeMs, open: 3647.5, high: 3651, low: 3645.8, close: 3646.5, volume: 450 };
  h1[72] = { timeMs: h1[72].timeMs, open: 3646.5, high: 3650, low: 3645.0, close: 3646.0, volume: 550 };
  h1[73] = { timeMs: h1[73].timeMs, open: 3646.0, high: 3653, low: 3646.0, close: 3651.5, volume: 500 };
  h1[74] = { timeMs: h1[74].timeMs, open: 3651.5, high: 3656, low: 3649.0, close: 3652.0, volume: 500 };
  h1[75] = { timeMs: h1[75].timeMs, open: 3652.0, high: 3657, low: 3649.5, close: 3653.0, volume: 500 };
  h1[76] = { timeMs: h1[76].timeMs, open: 3653.0, high: 3658, low: 3650.5, close: 3651.5, volume: 500 };
  h1[77] = { timeMs: h1[77].timeMs, open: 3651.5, high: 3655, low: 3648.0, close: 3649.5, volume: 480 };
  h1[78] = { timeMs: h1[78].timeMs, open: 3649.5, high: 3654, low: 3646.5, close: 3649.2, volume: 500 };
  h1[79] = { timeMs: h1[79].timeMs, open: 3649.2, high: 3652, low: 3648.5, close: 3649.5, volume: 200 };

  // M15 intraday bars from 06:00 WIB keeping Intraday VWAP around ~3641.5 (price 3649 is above VWAP!)
  const barCount = Math.max(40, Math.floor((nowMs - anchorDayStartWibMs) / TIMEFRAME_MS.M15) + 1);
  const m15: Candle[] = Array.from({ length: barCount }, (_, i) => ({
    timeMs: anchorDayStartWibMs + i * TIMEFRAME_MS.M15,
    open: 3639.0 + Math.min(i * 0.15, 7.0),
    high: 3641.5 + Math.min(i * 0.15, 7.0),
    low: 3637.5 + Math.min(i * 0.15, 7.0),
    close: 3640.5 + Math.min(i * 0.15, 7.0),
    volume: i < barCount - 5 ? 600 : 400,
  }));

  // Last two closed M15 bars touch support 3645.0 with Bullish Engulfing conviction (bodyRatio >= 0.55)
  const idxPrev = m15.length - 3;
  const idxClosed = m15.length - 2;
  const idxForming = m15.length - 1;
  m15[idxPrev] = {
    timeMs: m15[idxPrev].timeMs,
    open: 3648.0,
    high: 3648.4,
    low: 3645.2,
    close: 3645.5,
    volume: 550,
  };
  m15[idxClosed] = {
    timeMs: m15[idxClosed].timeMs,
    open: 3645.3,
    high: 3649.5,
    low: 3645.0,
    close: 3649.1,
    volume: 900,
  };
  m15[idxForming] = {
    timeMs: m15[idxForming].timeMs,
    open: 3649.1,
    high: 3649.6,
    low: 3648.8,
    close: 3649.2,
    volume: 120,
  };

  return { d1, h4, h1, m15 };
}

describe('Pre-News Early Positioning (4-Phase NFP Timeline) & T-15m SL+ Reminder', () => {
  it('handles full NFP 20:30 WIB lifecycle: 18:30 PRE_NEWS_POSITIONING (0.5%, SQLite) -> 20:00 PRE_NEWS_CUTOFF -> 20:15 T-15m Reminder once across restart -> 20:36 POST_NEWS_MOMENTUM', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pre-news-nfp-'));
    const dbPath = path.join(tmpDir, 'bot-state.db');

    // 2026-12-04 20:30:00 WIB = 2026-12-04T13:30:00Z
    const releaseMs = Date.parse('2026-12-04T13:30:00Z');
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z');
    const t1830Wib = releaseMs - 120 * 60_000; // 18:30 WIB (T-120m)
    const t2000Wib = releaseMs - 30 * 60_000; // 20:00 WIB (T-30m)
    const t2015Wib = releaseMs - 15 * 60_000; // 20:15 WIB (T-15m)
    const t2036Wib = releaseMs + 6 * 60_000; // 20:36 WIB (T+6m)

    const nfpEvents: EconomicEvent[] = [
      {
        id: 'nfp-2026-12-04',
        title: 'Non-Farm Payrolls (NFP)',
        country: 'USD',
        impact: 'High',
        timeMs: releaseMs,
        timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
      },
    ];

    const store1 = new SqliteStateStore(dbPath);
    const macroStore = new MacroContextStore(undefined, store1);
    macroStore.setFedStance('DOVISH');
    const modeStore = new StrategyModeStore(undefined, store1);
    modeStore.setMode('balanced');
    const calendarService = new EconomicCalendarService({ injectedEvents: nfpEvents });
    const tickAnalyzer = new TickMicrostructureAnalyzer();

    for (let i = 0; i < 6; i++) {
      tickAnalyzer.recordTick({
        bid: 3649.0,
        ask: 3649.2,
        spreadPoints: 20,
        timestampMs: t1830Wib - (6 - i) * 30_000,
      });
    }

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService,
      strategyModeStore: modeStore,
      stateStore: store1,
      tickAnalyzer,
      cooldownMinutes: 30,
    });

    const market1830 = buildPreNewsBullishMarketData(t1830Wib, t0600Wib);
    const tick1830: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3649.1,
      ask: 3649.3,
      spreadPoints: 20,
      timestampMs: t1830Wib,
    };

    // =========================================================================
    // 1. 18:30 WIB (T-120m): PRE_NEWS_POSITIONING passes at 0.5% risk & saves to SQLite
    // =========================================================================
    const check1830 = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: tick1830,
      d1Candles: market1830.d1,
      h4Candles: market1830.h4,
      h1Candles: market1830.h1,
      m15Candles: market1830.m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t1830Wib,
    });

    expect(check1830.validation.calendar.status).toBe('PRE_NEWS_POSITIONING');
    expect(check1830.validation.tier).toBe('PRE_NEWS_POSITIONING');
    expect(check1830.validation.decision).toBe('BUY');
    expect(check1830.validation.decisionLabel).toBe('PRE-NEWS POSITIONING BUY');
    expect(check1830.validation.effectiveRiskPercent).toBe(0.5);
    expect(check1830.validation.technical.vwapContext.pricePosition).toBe('ABOVE');
    expect(check1830.emittedSignal).not.toBeNull();
    expect(check1830.emittedSignal!.rrr).toBeGreaterThanOrEqual(2.0);
    expect(check1830.validation.risk!.riskUsd).toBeCloseTo(5.0, 2); // 0.5% of $1000

    // Verify notification badge & /analisa phase + countdown
    const notifHtml = format3StageSignalNotification(check1830.validation, 0.01);
    expect(notifHtml).toContain('⏳ <b>SETUP: PRE-NEWS EARLY POSITIONING (RISK 0.5%)</b>');
    expect(notifHtml).toContain(
      'Jadwal Non-Farm Payrolls (NFP) pukul 20:30 WIB (15:30 MT5) — bot akan mengirim pengingat geser SL ke Break-Even 15 menit sebelum rilis.'
    );
    expect(notifHtml).toContain('PRE-NEWS POSITIONING');
    expect(notifHtml).toContain('dalam 120 menit');

    // Verify persisted to SQLite pre_news_signals table
    const savedSignals = store1.listPreNewsSignals();
    expect(savedSignals).toHaveLength(1);
    expect(savedSignals[0].eventTitle).toBe('Non-Farm Payrolls (NFP)');
    expect(savedSignals[0].eventTimeUtcMs).toBe(releaseMs);
    expect(savedSignals[0].direction).toBe('BUY');
    expect(savedSignals[0].entryPrice).toBe(check1830.emittedSignal!.entry);
    expect(savedSignals[0].stopLoss).toBe(check1830.emittedSignal!.stopLoss);
    expect(savedSignals[0].takeProfit1).toBe(check1830.emittedSignal!.takeProfit1);
    expect(savedSignals[0].remindedAtMs).toBeNull();

    // =========================================================================
    // 2. 20:00 WIB (T-30m): PRE_NEWS_CUTOFF blocks all new signals
    // =========================================================================
    const market2000 = buildPreNewsBullishMarketData(t2000Wib, t0600Wib);
    const check2000 = await validator.evaluateForAutoSignal({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3649.1, ask: 3649.3, spreadPoints: 20, timestampMs: t2000Wib },
      d1Candles: market2000.d1,
      h4Candles: market2000.h4,
      h1Candles: market2000.h1,
      m15Candles: market2000.m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2000Wib,
    });

    expect(check2000.validation.calendar.status).toBe('PRE_NEWS_CUTOFF');
    expect(check2000.validation.gate1Calendar.passed).toBe(false);
    expect(check2000.validation.gate1Calendar.detail).toContain(
      'PRE_NEWS_CUTOFF: Terlalu dekat dengan rilis Non-Farm Payrolls (NFP) dalam 30 menit'
    );
    expect(check2000.validation.decision).toBe('WAIT_AND_SEE');
    expect(check2000.emittedSignal).toBeNull();

    const analisa2000 = formatAnalisaMessage(check2000.validation, 0.01);
    expect(analisa2000).toContain('PRE-NEWS CUTOFF');
    expect(analisa2000).toContain('dalam 30 menit');

    // Before T-15m (20:00 WIB), reminder must NOT fire
    expect(store1.listPendingPreNewsReminders(t2000Wib)).toHaveLength(0);

    // Simulate PM2 restart before 20:15 WIB!
    store1.close();
    const storeRestarted = new SqliteStateStore(dbPath);

    // =========================================================================
    // 3. 20:15 WIB (T-15m): Triggers exactly ONE SL+ / Break-Even reminder bypassing global rate limiter
    // =========================================================================
    const config = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
      ALLOWED_TELEGRAM_CHAT_ID: '999999',
      MT5_WEB_TERMINAL_URL: 'https://web.metatrader.app/terminal',
    });
    const provider = new MockMarketDataProvider({ symbol: 'XAUUSD' });
    const macro2 = new MacroContextStore(undefined, storeRestarted);
    const mode2 = new StrategyModeStore(undefined, storeRestarted);
    const dxy2 = new DxyProvider({ dataProviderType: 'mock' });
    const feed2 = new FeedHealthMonitor({
      providerName: 'mock',
      symbol: 'XAUUSD',
      stateStore: storeRestarted,
    });
    const bot = new TelegramTradingBot({
      config,
      provider,
      chartService: new QuickChartService(),
      alertManager: new AlertManager(storeRestarted),
      dispatcher: new SignalDispatcher(),
      decisionValidator: new DecisionValidator({
        dxyProvider: dxy2,
        macroStore: macro2,
        calendarService,
        strategyModeStore: mode2,
        stateStore: storeRestarted,
        cooldownMinutes: 30,
      }),
      dxyProvider: dxy2,
      macroStore: macro2,
      calendarService,
      feedMonitor: feed2,
      strategyModeStore: mode2,
      stateStore: storeRestarted,
    });

    // Simulate global rate limiter currently blocked on 429 cooldown
    const internalLimiter = (bot as unknown as { rateLimiter: TelegramRateLimiter }).rateLimiter;
    (internalLimiter as unknown as { blockedUntilMs: number }).blockedUntilMs = Date.now() + 60_000;
    expect(internalLimiter.isRateLimited()).toBe(true);

    const sentTelegramCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    bot.getGrammyBot().api.config.use(async (_prev, method, payload) => {
      sentTelegramCalls.push({ method, payload: payload as Record<string, unknown> });
      return { ok: true, result: { message_id: sentTelegramCalls.length } } as never;
    });

    const liveTick2015: MarketTick = {
      symbol: 'XAUUSD',
      bid: 3654.2,
      ask: 3654.4,
      spreadPoints: 20,
      timestampMs: t2015Wib,
    };

    const firstDispatch = await dispatchPendingPreNewsReminders({
      stateStore: storeRestarted,
      tick: liveTick2015,
      nowMs: t2015Wib,
      sendReminder: (group) => bot.sendPreNewsBreakEvenReminder(group),
    });

    expect(firstDispatch).toHaveLength(1);
    expect(sentTelegramCalls).toHaveLength(1);
    expect(sentTelegramCalls[0].method).toBe('sendMessage');
    const msgText = String(sentTelegramCalls[0].payload.text);
    expect(msgText).toContain(
      'PENGINGAT PROTEKSI PRE-NEWS (15 MENIT LAGI RILIS Non-Farm Payrolls (NFP))'
    );
    expect(msgText).toContain('PROTEKSI SL+ / BREAK-EVEN');
    expect(msgText).toContain('20:15 WIB (15:15 Server MT5) | Rilis: 20:30 WIB');
    expect(msgText).toContain(`BUY @ ${check1830.emittedSignal!.entry.toFixed(2)}`);
    expect(msgText).toContain(check1830.emittedSignal!.stopLoss.toFixed(2));
    expect(msgText).toContain(check1830.emittedSignal!.takeProfit1.toFixed(2));
    expect(msgText).toContain('3654.20');
    expect(msgText).toContain('Break-Even / SL+');
    const markupJson = JSON.stringify(sentTelegramCalls[0].payload.reply_markup);
    expect(markupJson).toContain('https://web.metatrader.app/terminal');

    // Second check 1 minute later (20:16 WIB) must NOT send again
    const secondDispatch = await dispatchPendingPreNewsReminders({
      stateStore: storeRestarted,
      tick: liveTick2015,
      nowMs: t2015Wib + 60_000,
      sendReminder: (group) => bot.sendPreNewsBreakEvenReminder(group),
    });
    expect(secondDispatch).toHaveLength(0);
    expect(sentTelegramCalls).toHaveLength(1);

    // Simulate another store restart at 20:18 WIB -> remindedAtMs persisted, still ZERO duplicate
    await bot.stop();
    storeRestarted.close();
    const storeRestarted2 = new SqliteStateStore(dbPath);
    const persistedAfterReminder = storeRestarted2.listPreNewsSignals();
    expect(persistedAfterReminder[0].remindedAtMs).toBe(t2015Wib);

    const thirdDispatch = await dispatchPendingPreNewsReminders({
      stateStore: storeRestarted2,
      tick: liveTick2015,
      nowMs: t2015Wib + 3 * 60_000,
      sendReminder: async () => {
        throw new Error('Should not re-send after restart!');
      },
    });
    expect(thirdDispatch).toHaveLength(0);

    // =========================================================================
    // 4. 20:36 WIB (T+6m): Transitions cleanly to POST_NEWS_MOMENTUM evaluation
    // =========================================================================
    const m5Start = releaseMs - 16 * TIMEFRAME_MS.M5;
    const m5: Candle[] = [
      ...Array.from({ length: 16 }, (_, i) => ({
        timeMs: m5Start + i * TIMEFRAME_MS.M5,
        open: 3648.5,
        high: 3651.0,
        low: 3646.5,
        close: 3649.0,
        volume: 450,
      })),
      {
        timeMs: releaseMs, // 20:30-20:35 closed M5 breakout bar
        open: 3649.2,
        high: 3654.5,
        low: 3648.8,
        close: 3654.0,
        volume: 1900,
      },
    ];
    const postMicro = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      postMicro.recordTick({
        bid: 3653.8,
        ask: 3654.0,
        spreadPoints: 20,
        timestampMs: t2036Wib - (6 - i) * 30_000,
      });
    }
    const postValidator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore: new MacroContextStore(undefined, storeRestarted2),
      calendarService,
      strategyModeStore: new StrategyModeStore(undefined, storeRestarted2),
      stateStore: storeRestarted2,
      tickAnalyzer: postMicro,
      cooldownMinutes: 30,
    });
    const market2036 = buildPreNewsBullishMarketData(t2036Wib, t0600Wib);
    const eval2036 = await postValidator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3654.0, ask: 3654.2, spreadPoints: 20, timestampMs: t2036Wib },
      d1Candles: market2036.d1,
      h4Candles: market2036.h4,
      h1Candles: market2036.h1,
      m15Candles: market2036.m15,
      m5Candles: m5,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t2036Wib,
    });

    expect(eval2036.calendar.status).toBe('POST_NEWS_MOMENTUM');
    expect(eval2036.tier).toBe('TIER_2C_POST_NEWS');
    expect(eval2036.decisionLabel).toBe('POST-NEWS MOMENTUM BUY');
    expect(eval2036.effectiveRiskPercent).toBe(0.5);
    expect(formatAnalisaMessage(eval2036, 0.01)).toContain('POST-NEWS MOMENTUM');

    storeRestarted2.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects PRE_NEWS_POSITIONING when price is on wrong side of VWAP, H4/H1 diverge, or spread exceeds 1.5x median, and accepts Liquidity Sweep + Candle Conviction', async () => {
    const releaseMs = Date.parse('2026-12-04T13:30:00Z'); // 20:30 WIB
    const t0600Wib = Date.parse('2026-12-03T23:00:00Z');
    const t1830Wib = releaseMs - 120 * 60_000;
    const calendarService = new EconomicCalendarService({
      injectedEvents: [
        {
          id: 'nfp-2026-12-04',
          title: 'Non-Farm Payrolls (NFP)',
          country: 'USD',
          impact: 'High',
          timeMs: releaseMs,
          timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
        },
      ],
    });

    const store = new SqliteStateStore(':memory:');
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('DOVISH');

    const market = buildPreNewsBullishMarketData(t1830Wib, t0600Wib);

    // A. Wrong side of VWAP (VWAP ~3680 > bid 3649) -> must reject
    const m15HighVwap = market.m15.map((c, idx) =>
      idx < market.m15.length - 4
        ? { ...c, open: 3685, high: 3688, low: 3682, close: 3686, volume: 2000 }
        : c
    );
    const vwapValidator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService,
      stateStore: store,
      cooldownMinutes: 30,
    });
    const wrongVwapRes = await vwapValidator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3649.1, ask: 3649.3, spreadPoints: 20, timestampMs: t1830Wib },
      d1Candles: market.d1,
      h4Candles: market.h4,
      h1Candles: market.h1,
      m15Candles: m15HighVwap,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t1830Wib,
    });
    expect(wrongVwapRes.calendar.status).toBe('PRE_NEWS_POSITIONING');
    expect(wrongVwapRes.signal).toBeNull();
    expect(wrongVwapRes.preNews.rejectReason).toMatch(/VWAP/);

    // B. H4 uptrend vs H1 downtrend divergence -> must reject
    const h1Bearish = makeSwingWave(80, t1830Wib, 3720, -0.9, TIMEFRAME_MS.H1, 3.5);
    const divergeRes = await vwapValidator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3649.1, ask: 3649.3, spreadPoints: 20, timestampMs: t1830Wib },
      d1Candles: market.d1,
      h4Candles: market.h4,
      h1Candles: h1Bearish,
      m15Candles: market.m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t1830Wib,
    });
    expect(divergeRes.signal).toBeNull();
    expect(divergeRes.preNews.rejectReason).toMatch(/H4.*H1.*searah/);

    // C. Spread > 1.5x median spread (median 20 pts, current 33 pts <= 45 max) -> must reject
    const spreadMicro = new TickMicrostructureAnalyzer();
    for (let i = 0; i < 6; i++) {
      spreadMicro.recordTick({
        bid: 3649.0,
        ask: 3649.2,
        spreadPoints: 20,
        timestampMs: t1830Wib - (6 - i) * 30_000,
      });
    }
    spreadMicro.recordTick({
      bid: 3649.0,
      ask: 3649.33,
      spreadPoints: 33,
      timestampMs: t1830Wib,
    });
    const spreadValidator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService,
      stateStore: store,
      tickAnalyzer: spreadMicro,
      cooldownMinutes: 30,
    });
    const wideMedianRes = await spreadValidator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3649.1, ask: 3649.43, spreadPoints: 33, timestampMs: t1830Wib },
      d1Candles: market.d1,
      h4Candles: market.h4,
      h1Candles: market.h1,
      m15Candles: market.m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t1830Wib,
    });
    expect(wideMedianRes.signal).toBeNull();
    expect(wideMedianRes.preNews.spreadOk).toBe(false);
    expect(wideMedianRes.preNews.rejectReason).toMatch(/1\.5x median/);

    // D. Liquidity Sweep of Asian Low + Bullish Engulfing away from H4/H1 S/R -> passes via SWEEP_AND_CONVICTION
    const marketSweep = buildPreNewsBullishMarketData(t1830Wib, t0600Wib);
    // Set Asian Low = 3655.0 (hours 06:00-13:59 WIB), current price ~3656.5 above VWAP (~3651)
    for (let i = 0; i < marketSweep.m15.length - 3; i++) {
      const hour = new Date(marketSweep.m15[i].timeMs).getUTCHours() + 7;
      if (hour >= 6 && hour <= 13) {
        marketSweep.m15[i] = {
          ...marketSweep.m15[i],
          open: 3656.0,
          high: 3658.0,
          low: 3655.0,
          close: 3656.5,
          volume: 400,
        };
      } else {
        marketSweep.m15[i] = {
          ...marketSweep.m15[i],
          open: 3656.0,
          high: 3657.5,
          low: 3655.5,
          close: 3656.5,
          volume: 300,
        };
      }
    }
    const pIdx = marketSweep.m15.length - 3;
    const cIdx = marketSweep.m15.length - 2;
    const fIdx = marketSweep.m15.length - 1;
    // Sweep Asian Low 3655.0 by -$0.80 (within 0.15..0.65 ATR) and close back above 3655.0 with Bullish Engulfing
    marketSweep.m15[pIdx] = {
      timeMs: marketSweep.m15[pIdx].timeMs,
      open: 3657.0,
      high: 3657.2,
      low: 3655.2,
      close: 3655.4,
      volume: 500,
    };
    marketSweep.m15[cIdx] = {
      timeMs: marketSweep.m15[cIdx].timeMs,
      open: 3655.3,
      high: 3658.4,
      low: 3654.2, // penetrates Asian Low 3655.0 by 0.80 (~0.32x ATR)
      close: 3658.0,
      volume: 950,
    };
    marketSweep.m15[fIdx] = {
      timeMs: marketSweep.m15[fIdx].timeMs,
      open: 3658.0,
      high: 3658.3,
      low: 3657.7,
      close: 3658.1,
      volume: 100,
    };

    const sweepRes = await vwapValidator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3658.0, ask: 3658.2, spreadPoints: 20, timestampMs: t1830Wib },
      d1Candles: marketSweep.d1,
      h4Candles: marketSweep.h4,
      h1Candles: marketSweep.h1,
      m15Candles: marketSweep.m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs: t1830Wib,
    });
    expect(sweepRes.tier).toBe('PRE_NEWS_POSITIONING');
    expect(sweepRes.preNews.confirmationType).toBe('SWEEP_AND_CONVICTION');
    expect(sweepRes.effectiveRiskPercent).toBe(0.5);
    expect(sweepRes.signal).not.toBeNull();
    expect(sweepRes.signal!.rrr).toBeGreaterThanOrEqual(2.0);

    store.close();
  });

  it('bypassing global rate limiter delivers critical notifications even when rateLimiter is 429-blocked', async () => {
    const limiter = new TelegramRateLimiter({ minIntervalMs: 5000 });
    (limiter as unknown as { blockedUntilMs: number }).blockedUntilMs = Date.now() + 120_000;
    expect(limiter.isRateLimited()).toBe(true);

    const callOrder: string[] = [];
    const transformer = limiter.createTransformer();
    const fakePrev = async (_method: string, payload: unknown) => {
      callOrder.push((payload as { text: string }).text);
      return { ok: true };
    };

    const start = Date.now();
    await limiter.runBypassingRateLimiter(async () => {
      await transformer(
        fakePrev as never,
        'sendMessage',
        { chat_id: '1', text: 'CRITICAL_BE_REMINDER' } as never
      );
    });
    const elapsedMs = Date.now() - start;

    expect(callOrder).toEqual(['CRITICAL_BE_REMINDER']);
    expect(elapsedMs).toBeLessThan(200);
    limiter.stop();
  });
});
