import { HttpError } from 'grammy';
import { describe, expect, it } from 'vitest';
import { TelegramTradingBot } from '../src/bot/TelegramBot.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import { EconomicCalendarService } from '../src/engine/economicCalendar.js';
import { LiveAdvisory } from '../src/engine/liveAdvisory.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { SignalDispatcher } from '../src/engine/TradeSignal.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';
import { getErrorMessage } from '../src/utils/errors.js';

function createTestBot(options?: {
  liveUpdateIntervalMs?: number;
  failingProvider?: boolean;
}) {
  const store = new SqliteStateStore(':memory:');
  const config = {
    ...loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
      ALLOWED_TELEGRAM_CHAT_ID: '999999',
      LIVE_MONITOR_ENABLED: 'true',
      LIVE_UPDATE_INTERVAL_MS: '3000',
    }),
    liveUpdateIntervalMs: options?.liveUpdateIntervalMs ?? 0,
  };
  const provider = new MockMarketDataProvider({
    symbol: 'XAUUSD',
    pointSize: 0.01,
    defaultEquityUsd: 1000,
  });
  if (options?.failingProvider) {
    provider.getTick = async () => {
      throw new Error('Provider offline test');
    };
  }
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

  return { bot, store };
}

function makeAdvisory(bid: number): LiveAdvisory {
  return {
    overview: {
      symbol: 'XAUUSD',
      bid,
      ask: bid + 0.2,
      spreadPoints: 20,
      digits: 2,
      h4Trend: 'BULLISH',
      h1Trend: 'BULLISH',
      m15Rsi14: 55,
      m15Atr14: 2.5,
      m15Ema50: bid - 2,
      m15Ema200: bid - 8,
      nearestSupport: bid - 5,
      nearestResistance: bid + 6,
      bias: 'BULLISH BIAS',
      timestampWib: '2026-12-17 16:00:00 WIB (11:00 MT5)',
    },
    action: 'WAIT',
    headline: 'Menunggu konfirmasi setup',
    reasons: ['Test live advisory'],
    spreadOk: true,
    plan: null,
  };
}

describe('Telegram Bot Resilience & Command Menu Fixes', () => {
  it('formats grammY HttpError with underlying network code while redacting bot tokens', () => {
    const inner = Object.assign(
      new Error(
        'request to https://api.telegram.org/bot123456:SECRET_ABC_XYZ/editMessageText failed, reason: connect ETIMEDOUT 149.154.167.220:443'
      ),
      { code: 'ETIMEDOUT' }
    );
    const httpErr = new HttpError("Network request for 'editMessageText' failed!", inner);
    const msg = getErrorMessage(httpErr);

    expect(msg).toContain("Network request for 'editMessageText' failed!");
    expect(msg).toContain('[ETIMEDOUT]');
    expect(msg).toContain('/bot[REDACTED]/editMessageText');
    expect(msg).not.toContain('SECRET_ABC_XYZ');
  });

  it('starts polling even when setMyCommands fails at startup, then syncs command menu with scopes and menu button', async () => {
    const { bot, store } = createTestBot();
    const grammy = bot.getGrammyBot();

    const apiCalls: Array<{ method: string; payload: Record<string, unknown> }> = [];
    let failSetMyCommands = true;
    let firstGetUpdatesResolve: (() => void) | null = null;
    const pollingStartedPromise = new Promise<void>((resolve) => {
      firstGetUpdatesResolve = resolve;
    });

    grammy.api.config.use(async (_prev, method, payload) => {
      const p = (payload ?? {}) as Record<string, unknown>;
      apiCalls.push({ method, payload: p });
      if (method === 'setMyCommands' && failSetMyCommands) {
        throw new HttpError(
          "Network request for 'setMyCommands' failed!",
          Object.assign(new Error('connect ETIMEDOUT'), { code: 'ETIMEDOUT' })
        );
      }
      if (method === 'getMe') {
        return {
          ok: true,
          result: {
            id: 123456,
            is_bot: true,
            first_name: 'TestBot',
            username: 'test_xau_bot',
            can_join_groups: false,
            can_read_all_group_messages: false,
            supports_inline_queries: false,
            can_connect_to_business: false,
            has_main_web_app: false,
          },
        } as never;
      }
      if (method === 'getUpdates') {
        firstGetUpdatesResolve?.();
        firstGetUpdatesResolve = null;
        return { ok: true, result: [] } as never;
      }
      return { ok: true, result: { message_id: apiCalls.length } } as never;
    });

    // Startup must NOT throw even if setMyCommands fails
    await expect(bot.start()).resolves.toBeUndefined();
    await pollingStartedPromise;

    const healthBefore = bot.getTelegramHealth();
    expect(healthBefore.pollingActive).toBe(true);
    expect(healthBefore.commandMenuSynced).toBe(false);

    // Retry succeeds and registers both default + all_private_chats scopes + commands menu button
    failSetMyCommands = false;
    const synced = await bot.syncCommandMenu();
    expect(synced).toBe(true);
    expect(bot.getTelegramHealth().commandMenuSynced).toBe(true);

    const setCmdCalls = apiCalls.filter((c) => c.method === 'setMyCommands');
    expect(setCmdCalls.some((c) => (c.payload.scope as { type?: string } | undefined)?.type === 'all_private_chats')).toBe(true);
    const menuBtnCall = apiCalls.find((c) => c.method === 'setChatMenuButton');
    expect(menuBtnCall?.payload.menu_button).toEqual({ type: 'commands' });

    await bot.stop();
    store.close();
  });

  it('applies exponential backoff in syncLiveMonitor on network failure and resets on recovery', async () => {
    const { bot, store } = createTestBot({ liveUpdateIntervalMs: 0 });
    const grammy = bot.getGrammyBot();

    let shouldFailEdit = false;
    const calls: string[] = [];
    grammy.api.config.use(async (_prev, method) => {
      calls.push(method);
      if (method === 'editMessageText' && shouldFailEdit) {
        throw new HttpError("Network request for 'editMessageText' failed!", { code: 'ECONNRESET' });
      }
      return { ok: true, result: { message_id: 55 } } as never;
    });

    // Initial send succeeds
    await bot.syncLiveMonitor(makeAdvisory(3680.0));
    expect(calls).toEqual(['sendMessage']);

    // Failure triggers backoff so immediate subsequent polls skip editMessageText
    shouldFailEdit = true;
    await bot.syncLiveMonitor(makeAdvisory(3681.0));
    await bot.syncLiveMonitor(makeAdvisory(3682.0));
    await bot.syncLiveMonitor(makeAdvisory(3683.0));
    expect(calls).toEqual(['sendMessage', 'editMessageText']);
    expect(bot.getTelegramHealth().liveConsecutiveFailures).toBe(1);

    // Clearing backoff and succeeding resets failure counter
    shouldFailEdit = false;
    (bot as unknown as { liveBackoffUntilMs: number }).liveBackoffUntilMs = 0;
    await bot.syncLiveMonitor(makeAdvisory(3684.0));
    expect(calls).toEqual(['sendMessage', 'editMessageText', 'editMessageText']);
    expect(bot.getTelegramHealth().liveConsecutiveFailures).toBe(0);

    await bot.stop();
    store.close();
  });

  it('replies with an error notice on /live when market snapshot fails instead of remaining silent', async () => {
    const { bot, store } = createTestBot({ failingProvider: true });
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

    const replies: string[] = [];
    grammy.api.config.use(async (_prev, method, payload) => {
      if (method === 'sendMessage') {
        replies.push(String((payload as { text?: string }).text ?? ''));
      }
      return { ok: true, result: { message_id: replies.length } } as never;
    });

    await grammy.handleUpdate({
      update_id: 900101,
      message: {
        message_id: 1,
        date: Math.floor(Date.now() / 1000),
        chat: { id: 999999, type: 'private' },
        from: { id: 999999, is_bot: false, first_name: 'Tester' },
        text: '/live',
        entities: [{ offset: 0, length: 5, type: 'bot_command' }],
      },
    });

    expect(replies).toHaveLength(1);
    expect(replies[0]).toContain('Live Monitor diaktifkan');
    expect(replies[0]).toContain('Provider offline test');

    await bot.stop();
    store.close();
  });

  it('tracks getUpdates polling failures and recovery in getTelegramHealth()', async () => {
    const { bot, store } = createTestBot();
    const transformer = bot.getGrammyBot().api.config.installedTransformers()[0];

    await expect(
      transformer(
        async () => {
          throw new HttpError(
            "Network request for 'getUpdates' failed!",
            Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' })
          );
        },
        'getUpdates',
        {} as never,
        undefined
      )
    ).rejects.toThrow();

    const degraded = bot.getTelegramHealth();
    expect(degraded.consecutivePollingFailures).toBe(1);
    expect(degraded.lastPollingError).toContain('[ECONNRESET]');

    await transformer(
      async () => ({ ok: true, result: [] }) as never,
      'getUpdates',
      {} as never,
      undefined
    );

    const recovered = bot.getTelegramHealth();
    expect(recovered.consecutivePollingFailures).toBe(0);
    expect(recovered.lastPollingError).toBeNull();
    expect(recovered.lastGetUpdatesSuccessAtMs).not.toBeNull();

    await bot.stop();
    store.close();
  });
});
