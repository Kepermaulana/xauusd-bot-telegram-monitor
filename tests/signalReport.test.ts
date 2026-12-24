import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { formatMonthlySignalReportMessage } from '../src/bot/formatters.js';
import { TELEGRAM_BOT_COMMANDS, TelegramTradingBot } from '../src/bot/TelegramBot.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import {
  calculateSignalPnlUsd,
  evaluateSignalOutcomeWithCandles,
  evaluateSignalWithLiveTick,
  parseHistoricalSignalsFromLog,
  parseReportMonthArg,
  SignalReportService,
} from '../src/engine/signalReport.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { SignalDispatcher } from '../src/engine/TradeSignal.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

describe('Signal Report & Historical Outcome Tracking', () => {
  it('parses flexible Indonesian/English month arguments accurately', () => {
    const nowMs = Date.parse('2026-12-24T06:00:00Z'); // 2026-12-24 13:00 WIB
    expect(parseReportMonthArg('', nowMs)).toBe('2026-12');
    expect(parseReportMonthArg('oktober', nowMs)).toBe('2026-10');
    expect(parseReportMonthArg('okt', nowMs)).toBe('2026-10');
    expect(parseReportMonthArg('November', nowMs)).toBe('2026-11');
    expect(parseReportMonthArg('desember', nowMs)).toBe('2026-12');
    expect(parseReportMonthArg('dec 2025', nowMs)).toBe('2025-12');
    expect(parseReportMonthArg('2026-10', nowMs)).toBe('2026-10');
    expect(parseReportMonthArg('11', nowMs)).toBe('2026-11');
    expect(parseReportMonthArg('bukanbulan', nowMs)).toBeNull();
    expect(parseReportMonthArg('2026-13', nowMs)).toBeNull();
  });

  it('parses confirmed Telegram sends from pm2-out.log and ignores unsent No-Op lines', () => {
    const sampleLog = [
      '2026-12-04 10:37:29: [2026-12-04 10:37:29 WIB] [INFO] [ReadOnlyNoOpExecutor] No-Op Execution Guard triggered {"symbol":"XAUUSD","side":"SELL","entry":3693.36,"stopLoss":3708.78,"takeProfit1":3670.23,"recommendedLot":0.01,"mode":"READ_ONLY"}',
      '2026-12-04 10:37:29: [2026-12-04 10:37:29 WIB] [INFO] [Main] Sinyal 3-Tahap terkirim ke Telegram {"symbol":"XAUUSD","side":"SELL","entry":3693.36,"rrr":1.5}',
      // Unsent No-Op (must be ignored)
      '2026-12-16 13:13:46: [2026-12-16 13:13:46 WIB] [INFO] [ReadOnlyNoOpExecutor] No-Op Execution Guard triggered {"symbol":"frxXAUUSD","side":"SELL","entry":3682.56,"stopLoss":3692.56,"takeProfit1":3672.56,"recommendedLot":0.01,"mode":"READ_ONLY"}',
      '2026-12-24 11:58:36: [2026-12-24 11:58:36 WIB] [INFO] [ReadOnlyNoOpExecutor] No-Op Execution Guard triggered {"symbol":"frxXAUUSD","side":"BUY","entry":3642.05,"stopLoss":3630.05,"takeProfit1":3654.05,"recommendedLot":0.01,"mode":"READ_ONLY"}',
      '2026-12-24 11:58:36: [2026-12-24 11:58:36 WIB] [INFO] [Main] Sinyal Scalping terkirim ke Telegram {"symbol":"frxXAUUSD","side":"BUY","entry":3642.05,"takeProfit":3654.05,"stopLoss":3630.05,"score":80}',
    ].join('\n');

    const parsed = parseHistoricalSignalsFromLog(sampleLog);
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toMatchObject({
      source: '3_STAGE',
      side: 'SELL',
      entryPrice: 3693.36,
      bidPrice: 3693.36,
      askPrice: null,
      stopLoss: 3708.78,
      takeProfit1: 3670.23,
      rrr: 1.5,
    });
    expect(parsed[1]).toMatchObject({
      source: 'SCALPING',
      side: 'BUY',
      entryPrice: 3642.05,
      bidPrice: null,
      askPrice: 3642.05,
      stopLoss: 3630.05,
      takeProfit1: 3654.05,
      score: 80,
    });
  });

  it('evaluates TP_HIT, SL_HIT, AMBIGUOUS, OPEN, NO_DATA and live ticks accurately', () => {
    const emitMs = Date.parse('2026-12-24T04:00:00Z');
    const buyBase = {
      id: 'sig-1',
      source: 'SCALPING' as const,
      origin: 'LIVE' as const,
      symbol: 'frxXAUUSD',
      side: 'BUY' as const,
      entryPrice: 3640,
      bidPrice: 3639.3,
      askPrice: 3640,
      spreadPoints: 70,
      stopLoss: 3628,
      takeProfit1: 3652,
      score: 82,
      rrr: 1,
      timeframe: 'M5',
      emittedAtMs: emitMs,
      status: 'OPEN' as const,
      hitPrice: null,
      hitAtMs: null,
      lastCheckedAtMs: null,
      note: null,
    };

    // Live tick BUY closes on Bid
    expect(
      evaluateSignalWithLiveTick(buyBase, {
        symbol: 'frxXAUUSD',
        bid: 3651.5,
        ask: 3652.2,
        spreadPoints: 70,
        timestampMs: emitMs + 60_000,
      })
    ).toBeNull();
    expect(
      evaluateSignalWithLiveTick(buyBase, {
        symbol: 'frxXAUUSD',
        bid: 3652.1,
        ask: 3652.8,
        spreadPoints: 70,
        timestampMs: emitMs + 120_000,
      })
    ).toMatchObject({ status: 'TP_HIT', hitPrice: 3652.1 });

    // Live tick SELL closes on Ask
    const sellBase = {
      ...buyBase,
      id: 'sig-2',
      side: 'SELL' as const,
      entryPrice: 3640,
      bidPrice: 3640,
      askPrice: 3640.7,
      stopLoss: 3652,
      takeProfit1: 3628,
    };
    expect(
      evaluateSignalWithLiveTick(sellBase, {
        symbol: 'frxXAUUSD',
        bid: 3627.5,
        ask: 3628.2,
        spreadPoints: 70,
        timestampMs: emitMs + 60_000,
      })
    ).toBeNull();
    expect(
      evaluateSignalWithLiveTick(sellBase, {
        symbol: 'frxXAUUSD',
        bid: 3627.1,
        ask: 3627.8,
        spreadPoints: 70,
        timestampMs: emitMs + 120_000,
      })
    ).toMatchObject({ status: 'TP_HIT', hitPrice: 3627.8 });

    // Candle evaluation: TP_HIT, SL_HIT, AMBIGUOUS, OPEN, NO_DATA
    const tpOutcome = evaluateSignalOutcomeWithCandles(buyBase, [
      {
        timeframe: 'M5',
        tfMs: TIMEFRAME_MS.M5,
        candles: [
          { timeMs: emitMs, open: 3640, high: 3645, low: 3638, close: 3644, volume: 10 },
          { timeMs: emitMs + TIMEFRAME_MS.M5, open: 3644, high: 3653, low: 3643, close: 3652, volume: 10 },
        ],
      },
    ]);
    expect(tpOutcome).toMatchObject({ status: 'TP_HIT', hitPrice: 3652, hitAtMs: emitMs + TIMEFRAME_MS.M5 });

    const slOutcome = evaluateSignalOutcomeWithCandles(buyBase, [
      {
        timeframe: 'M5',
        tfMs: TIMEFRAME_MS.M5,
        candles: [
          { timeMs: emitMs, open: 3640, high: 3642, low: 3627, close: 3629, volume: 10 },
        ],
      },
    ]);
    expect(slOutcome).toMatchObject({ status: 'SL_HIT', hitPrice: 3628, hitAtMs: emitMs });

    const ambigOutcome = evaluateSignalOutcomeWithCandles(buyBase, [
      {
        timeframe: 'M5',
        tfMs: TIMEFRAME_MS.M5,
        candles: [
          { timeMs: emitMs, open: 3640, high: 3655, low: 3625, close: 3641, volume: 10 },
        ],
      },
    ]);
    expect(ambigOutcome.status).toBe('AMBIGUOUS');

    const openOutcome = evaluateSignalOutcomeWithCandles(buyBase, [
      {
        timeframe: 'M5',
        tfMs: TIMEFRAME_MS.M5,
        candles: [
          { timeMs: emitMs, open: 3640, high: 3646, low: 3634, close: 3642, volume: 10 },
        ],
      },
    ]);
    expect(openOutcome.status).toBe('OPEN');

    const noDataOutcome = evaluateSignalOutcomeWithCandles(buyBase, [
      {
        timeframe: 'M5',
        tfMs: TIMEFRAME_MS.M5,
        candles: [
          { timeMs: emitMs + 5 * TIMEFRAME_MS.H1, open: 3640, high: 3646, low: 3634, close: 3642, volume: 10 },
        ],
      },
    ]);
    expect(noDataOutcome.status).toBe('NO_DATA');
  });

  it('supports /report command, month picker (Okt/Nov/Des), pagination, and stays under 4096 chars', async () => {
    expect(TELEGRAM_BOT_COMMANDS.map((c) => c.command)).toContain('report');

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'report-test-'));
    const logFile = path.join(tmpDir, 'pm2-out.log');
    const logLines: string[] = [];
    for (let i = 0; i < 8; i++) {
      const dd = String(16 + i).padStart(2, '0');
      const entry = (3600 + i).toFixed(2);
      const tp = (3612 + i).toFixed(2);
      const sl = (3588 + i).toFixed(2);
      logLines.push(
        `2026-12-${dd} 10:00:00: [2026-12-${dd} 10:00:00 WIB] [INFO] [Main] Sinyal Scalping terkirim ke Telegram {"symbol":"frxXAUUSD","side":"BUY","entry":${entry},"takeProfit":${tp},"stopLoss":${sl},"score":80}`
      );
    }
    fs.writeFileSync(logFile, logLines.join('\n'), 'utf8');

    const store = new SqliteStateStore(':memory:');
    const reportService = new SignalReportService({
      stateStore: store,
      logPath: logFile,
    });
    const bf = reportService.backfillFromLogFile();
    expect(bf).toEqual({ totalParsed: 8, imported: 8 });
    // Idempotent re-import
    expect(reportService.backfillFromLogFile()).toEqual({ totalParsed: 8, imported: 0 });

    const decReport = reportService.buildMonthlyReport({
      monthKey: '2026-12',
      page: 1,
      nowMs: Date.parse('2026-12-24T06:00:00Z'),
    });
    expect(decReport.summary.total).toBe(8);
    expect(decReport.totalPages).toBe(2);
    expect(decReport.monthOptions.map((m) => m.key)).toEqual(['2026-10', '2026-11', '2026-12']);
    expect(formatMonthlySignalReportMessage(decReport).length).toBeLessThan(4096);

    // Seed outcomes across both pages to verify per-page and monthly P&L totals (0.01 lot / 100 oz)
    const allSeeded = store.listAllSignalHistory().sort((a, b) => b.emittedAtMs - a.emittedAtMs);
    // Page 1 (newest 6): 4 TP (+$12 each = +$48), 2 SL (-$12 each = -$24) -> Net +$24
    for (let i = 0; i < 6; i++) {
      const rec = allSeeded[i];
      const isTp = i < 4;
      store.updateSignalHistoryOutcome(rec.id, {
        status: isTp ? 'TP_HIT' : 'SL_HIT',
        hitPrice: isTp ? rec.takeProfit1 : rec.stopLoss,
        hitAtMs: rec.emittedAtMs + 60_000,
        lastCheckedAtMs: rec.emittedAtMs + 60_000,
        note: 'Test',
      });
    }
    // Page 2 (oldest 2): 1 TP (+$12), 1 SL (-$12) -> Net $0
    store.updateSignalHistoryOutcome(allSeeded[6].id, {
      status: 'TP_HIT',
      hitPrice: allSeeded[6].takeProfit1,
      hitAtMs: allSeeded[6].emittedAtMs + 60_000,
      lastCheckedAtMs: allSeeded[6].emittedAtMs + 60_000,
      note: 'Test',
    });
    store.updateSignalHistoryOutcome(allSeeded[7].id, {
      status: 'SL_HIT',
      hitPrice: allSeeded[7].stopLoss,
      hitAtMs: allSeeded[7].emittedAtMs + 60_000,
      lastCheckedAtMs: allSeeded[7].emittedAtMs + 60_000,
      note: 'Test',
    });

    const pnlPage1 = reportService.buildMonthlyReport({
      monthKey: '2026-12',
      page: 1,
      nowMs: Date.parse('2026-12-24T06:00:00Z'),
    });
    expect(pnlPage1.summary.totalProfitUsd).toBe(60);
    expect(pnlPage1.summary.totalLossUsd).toBe(36);
    expect(pnlPage1.summary.netPnlUsd).toBe(24);
    expect(pnlPage1.pageSummary).toEqual({
      tpHitCount: 4,
      slHitCount: 2,
      openCount: 0,
      totalProfitUsd: 48,
      totalLossUsd: 24,
      netPnlUsd: 24,
    });
    expect(calculateSignalPnlUsd(store.listAllSignalHistory().find((r) => r.id === allSeeded[0].id)!)).toBe(12);
    const page1Html = formatMonthlySignalReportMessage(pnlPage1);
    expect(page1Html).toContain('+$60.00');
    expect(page1Html).toContain('-$36.00');
    expect(page1Html).toContain('+$48.00');
    expect(page1Html).toContain('-$24.00');
    expect(page1Html.length).toBeLessThan(4096);

    const pnlPage2 = reportService.buildMonthlyReport({
      monthKey: '2026-12',
      page: 2,
      nowMs: Date.parse('2026-12-24T06:00:00Z'),
    });
    expect(pnlPage2.pageSummary).toEqual({
      tpHitCount: 1,
      slHitCount: 1,
      openCount: 0,
      totalProfitUsd: 12,
      totalLossUsd: 12,
      netPnlUsd: 0,
    });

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
      initialPrice: 3640,
    });
    const macroStore = new MacroContextStore(undefined, store);
    const modeStore = new StrategyModeStore(undefined, store);
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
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
      signalReportService: reportService,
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
    const sent: Array<{ method: string; text?: string }> = [];
    grammy.api.config.use(async (_prev, method, payload) => {
      const p = payload as { text?: string } | undefined;
      sent.push({ method, text: p?.text });
      return { ok: true, result: { message_id: sent.length } } as never;
    });

    await grammy.handleUpdate({
      update_id: 1,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999999, type: 'private' },
        from: { id: 999999, is_bot: false, first_name: 'User' },
        text: '/report oktober',
        entities: [{ offset: 0, length: 7, type: 'bot_command' as const }],
      },
    } as never);
    expect(sent[sent.length - 1]?.text).toContain('OKTOBER 2026');
    expect(sent[sent.length - 1]?.text).toContain('Tidak ada notifikasi sinyal');

    await grammy.handleUpdate({
      update_id: 2,
      callback_query: {
        id: 'cb-2',
        from: { id: 999999, is_bot: false, first_name: 'User' },
        chat_instance: 'ci',
        data: 'cb:report:m:2026-12',
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 999999, type: 'private' },
          text: 'report',
        },
      },
    } as never);
    expect(sent[sent.length - 1]?.text).toContain('DESEMBER 2026');
    expect(sent[sent.length - 1]?.text).toContain('HAL 1/2');
    expect((sent[sent.length - 1]?.text ?? '').length).toBeLessThan(4096);

    await grammy.handleUpdate({
      update_id: 3,
      callback_query: {
        id: 'cb-3',
        from: { id: 999999, is_bot: false, first_name: 'User' },
        chat_instance: 'ci',
        data: 'cb:report:p:2026-12:2',
        message: {
          message_id: 1,
          date: Math.floor(Date.now() / 1000),
          chat: { id: 999999, type: 'private' },
          text: 'report',
        },
      },
    } as never);
    expect(sent[sent.length - 1]?.text).toContain('HAL 2/2');

    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('triggers Break-Even (SL+) reminder once at >=55% TP progress and persists across restart', () => {
    const emitMs = Date.parse('2026-12-24T04:00:00Z');
    const store = new SqliteStateStore(':memory:');
    store.insertSignalHistory({
      id: 'scalp-buy-be',
      source: 'SCALPING',
      origin: 'LIVE',
      symbol: 'frxXAUUSD',
      side: 'BUY',
      entryPrice: 3640,
      bidPrice: 3639.3,
      askPrice: 3640,
      stopLoss: 3630,
      takeProfit1: 3655,
      emittedAtMs: emitMs,
      status: 'OPEN',
    });
    store.insertSignalHistory({
      id: 'scalp-sell-be',
      source: 'SCALPING',
      origin: 'LIVE',
      symbol: 'frxXAUUSD',
      side: 'SELL',
      entryPrice: 3640,
      bidPrice: 3640,
      askPrice: 3640.7,
      stopLoss: 3650,
      takeProfit1: 3625,
      emittedAtMs: emitMs,
      status: 'OPEN',
    });
    store.insertSignalHistory({
      id: 'three-stage-skip',
      source: '3_STAGE',
      origin: 'LIVE',
      symbol: 'frxXAUUSD',
      side: 'BUY',
      entryPrice: 3640,
      stopLoss: 3625,
      takeProfit1: 3655,
      emittedAtMs: emitMs,
      status: 'OPEN',
    });

    const service = new SignalReportService({ stateStore: store });

    // BUY at 53.3% (Bid 3648.00) -> no alert
    expect(
      service.findScalpBreakEvenAlerts({
        symbol: 'frxXAUUSD',
        bid: 3648.0,
        ask: 3648.7,
        spreadPoints: 70,
        timestampMs: emitMs + 60_000,
      })
    ).toHaveLength(0);

    // BUY at 55.0% (Bid 3648.25) -> 1 alert (3_STAGE skipped)
    const buyAlerts = service.findScalpBreakEvenAlerts({
      symbol: 'frxXAUUSD',
      bid: 3648.25,
      ask: 3648.95,
      spreadPoints: 70,
      timestampMs: emitMs + 120_000,
    });
    expect(buyAlerts).toHaveLength(1);
    expect(buyAlerts[0]).toMatchObject({
      signalId: 'scalp-buy-be',
      side: 'BUY',
      currentPrice: 3648.25,
      floatingProfitUsd: 8.25,
      progressPercent: 55,
    });

    // BUY already at TP1 (Bid 3655.00) -> skipped so BEP doesn't race TP
    expect(
      service.findScalpBreakEvenAlerts({
        symbol: 'frxXAUUSD',
        bid: 3655.0,
        ask: 3655.7,
        spreadPoints: 70,
        timestampMs: emitMs + 150_000,
      })
    ).toHaveLength(0);

    // Persist reminded ID and verify reload keeps it muted
    service.markBreakEvenReminded('scalp-buy-be');
    const reloaded = new SignalReportService({ stateStore: store });
    expect(
      reloaded.findScalpBreakEvenAlerts({
        symbol: 'frxXAUUSD',
        bid: 3649.0,
        ask: 3649.7,
        spreadPoints: 70,
        timestampMs: emitMs + 180_000,
      })
    ).toHaveLength(0);

    // SELL uses Ask: Bid 3631.50 / Ask 3632.20 is only 52% -> no alert
    expect(
      reloaded.findScalpBreakEvenAlerts({
        symbol: 'frxXAUUSD',
        bid: 3631.5,
        ask: 3632.2,
        spreadPoints: 70,
        timestampMs: emitMs + 200_000,
      })
    ).toHaveLength(0);

    // SELL Ask 3631.75 is exact 55% -> triggers once
    const sellAlerts = reloaded.findScalpBreakEvenAlerts({
      symbol: 'frxXAUUSD',
      bid: 3631.05,
      ask: 3631.75,
      spreadPoints: 70,
      timestampMs: emitMs + 210_000,
    });
    expect(sellAlerts).toHaveLength(1);
    expect(sellAlerts[0]).toMatchObject({
      signalId: 'scalp-sell-be',
      side: 'SELL',
      currentPrice: 3631.75,
      floatingProfitUsd: 8.25,
      progressPercent: 55,
    });

    store.close();
  });
});
