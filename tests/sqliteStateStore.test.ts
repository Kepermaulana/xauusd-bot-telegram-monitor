import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TelegramTradingBot } from '../src/bot/TelegramBot.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { SignalDispatcher } from '../src/engine/TradeSignal.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';

describe('Phase 2 — SqliteStateStore Persistence & Idempotency', () => {
  it('persists price alerts across AlertManager restarts and deletes triggered alerts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-alerts-'));
    const dbPath = path.join(tmpDir, 'bot-state.db');

    const store1 = new SqliteStateStore(dbPath);
    const mgr1 = new AlertManager(store1);
    const a1 = mgr1.addAlert(2700, 2650);
    const a2 = mgr1.addAlert(2600, 2650);
    expect(a1.direction).toBe('ABOVE');
    expect(a2.direction).toBe('BELOW');
    store1.close();

    // Simulate process restart
    const store2 = new SqliteStateStore(dbPath);
    const mgr2 = new AlertManager(store2);
    expect(mgr2.listAlerts()).toHaveLength(2);

    const triggered = mgr2.evaluateTick({
      symbol: 'XAUUSD',
      bid: 2701,
      ask: 2701.3,
      spreadPoints: 30,
      timestampMs: Date.now(),
    });
    expect(triggered).toHaveLength(1);
    expect(triggered[0].alert.id).toBe(a1.id);
    store2.close();

    // Verify deletion persisted
    const store3 = new SqliteStateStore(dbPath);
    const mgr3 = new AlertManager(store3);
    expect(mgr3.listAlerts().map((a) => a.id)).toEqual([a2.id]);
    store3.close();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('migrates legacy JSON files for MacroContextStore & StrategyModeStore and persists updates', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-migrate-'));
    const dbPath = path.join(tmpDir, 'bot-state.db');
    const macroJson = path.join(tmpDir, 'macro-state.json');
    const modeJson = path.join(tmpDir, 'strategy-mode.json');

    fs.writeFileSync(
      macroJson,
      JSON.stringify({
        fedStance: 'DOVISH',
        safeHavenRisk: 'ELEVATED',
        updatedAtWib: '2026-12-04 10:00:00 WIB',
      }),
      'utf8'
    );
    fs.writeFileSync(
      modeJson,
      JSON.stringify({
        mode: 'strict',
        updatedAtWib: '2026-12-04 10:00:00 WIB',
      }),
      'utf8'
    );

    const store1 = new SqliteStateStore(dbPath);
    const macro1 = new MacroContextStore(macroJson, store1);
    const mode1 = new StrategyModeStore(modeJson, store1);
    expect(macro1.getState().fedStance).toBe('DOVISH');
    expect(macro1.getState().safeHavenRisk).toBe('ELEVATED');
    expect(mode1.getMode()).toBe('strict');

    mode1.setMode('balanced');
    macro1.setFedStance('HAWKISH');
    store1.close();

    // New restart ignores legacy JSON now that SQLite has authoritative values
    const store2 = new SqliteStateStore(dbPath);
    const macro2 = new MacroContextStore(macroJson, store2);
    const mode2 = new StrategyModeStore(modeJson, store2);
    expect(macro2.getState().fedStance).toBe('HAWKISH');
    expect(mode2.getMode()).toBe('balanced');
    store2.close();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists FeedHealthMonitor state across restarts', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-feed-'));
    const dbPath = path.join(tmpDir, 'bot-state.db');
    const t0 = Date.parse('2026-12-03T11:00:00Z');

    const store1 = new SqliteStateStore(dbPath);
    const mon1 = new FeedHealthMonitor({
      providerName: 'mt5_bridge',
      symbol: 'XAUUSD',
      staleSeconds: 60,
      startedAtMs: t0,
      stateStore: store1,
    });
    mon1.recordTick({ timestampMs: t0, symbol: 'XAUUSD' });
    const evalStale = mon1.evaluate(t0 + 65_000);
    expect(evalStale.shouldSendStaleAlert).toBe(true);
    store1.close();

    // After restart 2 minutes later, stale alert cooldown still suppresses duplicate alert
    const store2 = new SqliteStateStore(dbPath);
    const mon2 = new FeedHealthMonitor({
      providerName: 'mt5_bridge',
      symbol: 'XAUUSD',
      staleSeconds: 60,
      startedAtMs: t0 + 120_000,
      stateStore: store2,
    });
    const evalAfterRestart = mon2.evaluate(t0 + 180_000);
    expect(evalAfterRestart.status).toBe('STALE_DISCONNECTED');
    expect(evalAfterRestart.shouldSendStaleAlert).toBe(false);
    store2.close();

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('enforces update_id idempotency with 24h TTL pruning in SqliteStateStore & TelegramTradingBot', async () => {
    const store = new SqliteStateStore(':memory:');
    const now = 1_760_300_000_000;

    expect(store.markUpdateProcessedIfNew(1001, now)).toBe(true);
    expect(store.markUpdateProcessedIfNew(1001, now + 1000)).toBe(false);
    expect(store.markUpdateProcessedIfNew(1002, now + 2000)).toBe(true);

    // Prune entries older than 24h
    const pruned = store.pruneExpiredUpdates(now + 25 * 60 * 60 * 1000);
    expect(pruned).toBe(2);
    expect(store.markUpdateProcessedIfNew(1001, now + 25 * 60 * 60 * 1000)).toBe(true);

    // Verify middleware deduplication inside TelegramTradingBot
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
    });
    const macroStore = new MacroContextStore(undefined, store);
    const modeStore = new StrategyModeStore(undefined, store);
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
    const feedMonitor = new FeedHealthMonitor({
      providerName: 'mock',
      symbol: 'XAUUSD',
      stateStore: store,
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
      feedMonitor,
      strategyModeStore: modeStore,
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

    const sentPayloads: unknown[] = [];
    grammy.api.config.use(async (_prev, method, payload) => {
      sentPayloads.push({ method, payload });
      return { ok: true, result: { message_id: sentPayloads.length } } as never;
    });

    const signalOffUpdate = {
      update_id: 777001,
      message: {
        message_id: 10,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999999, type: 'private' as const },
        from: { id: 999999, is_bot: false, first_name: 'Tester' },
        text: '/signal off',
        entities: [{ offset: 0, length: 7, type: 'bot_command' as const }],
      },
    };

    await grammy.handleUpdate(signalOffUpdate);
    expect(bot.isAutoSignalEnabled()).toBe(false);
    expect(sentPayloads).toHaveLength(1);

    // Duplicate update_id must be silently ignored (no second reply)
    await grammy.handleUpdate(signalOffUpdate);
    expect(sentPayloads).toHaveLength(1);

    // Simulate process restart: bot_runtime restores autoSignalEnabled = false from SQLite
    const botRestarted = new TelegramTradingBot({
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
      feedMonitor,
      strategyModeStore: modeStore,
      stateStore: store,
    });
    expect(botRestarted.isAutoSignalEnabled()).toBe(false);

    await bot.stop();
    await botRestarted.stop();
    store.close();
  });
});
