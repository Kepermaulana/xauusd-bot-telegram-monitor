import { Bot, Context, InputFile } from 'grammy';
import { QuickChartService } from '../chart/QuickChartService.js';
import { AppConfig } from '../config/env.js';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { AlertManager, TriggeredAlert } from '../engine/AlertManager.js';
import { createSimulated3StageDecision } from '../engine/decisionSimulator.js';
import { DecisionValidationResult, DecisionValidator } from '../engine/decisionValidator.js';
import { EconomicCalendarService } from '../engine/economicCalendar.js';
import { evaluateFundamental } from '../engine/fundamentalAnalyzer.js';
import { analyzeForensicWindow } from '../engine/forensicAnalyzer.js';
import { buildLiveAdvisory, buildMarketOverview, LiveAdvisory } from '../engine/liveAdvisory.js';
import { FedStance, MacroContextStore, SafeHavenRisk } from '../engine/macroContextStore.js';
import { calculateLotSize } from '../engine/RiskCalculator.js';
import { evaluateTradingSession } from '../engine/sessionFilter.js';
import {
  SessionReminderId,
  SessionReminderTracker,
  SessionReminderTrigger,
} from '../engine/sessionReminder.js';
import { StrategyMode, StrategyModeStore } from '../engine/strategyModeStore.js';
import { SignalDispatcher, TradeSignal } from '../engine/TradeSignal.js';
import { calculateATR, detectSupportResistance, getLatestDefined } from '../indicators/technical.js';
import { computeIntradayVwapContext } from '../indicators/vwapCalculator.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { FeedHealthMonitor, isGoldMarketClosedWib } from '../providers/feedHealthMonitor.js';
import { IMarketDataProvider, MarketTick, Timeframe } from '../providers/IMarketDataProvider.js';
import { BoundedTaskQueue } from '../queue/BoundedTaskQueue.js';
import { MarketSnapshotService } from '../services/MarketSnapshotService.js';
import type { PreNewsSignalRecord, SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';
import { formatWibTimestamp } from '../utils/time.js';
import { formatDualWibMt5Timestamp } from '../utils/timeNormalizer.js';
import {
  escapeHtml,
  format3StageSignalNotification,
  formatAlertsList,
  formatAnalisaMessage,
  formatFeedBadgeLine,
  formatFeedStatusMessage,
  formatForensicTelegramMessage,
  formatLiveMonitorMessage,
  formatMacroMessage,
  formatModeMessage,
  formatNewsMessage,
  formatPreNewsBreakEvenReminderMessage,
  formatPriceMessage,
  formatRiskMessage,
  formatSessionReminderMessage,
  formatSessionStatusMessage,
  formatSignalMessage,
  formatStartMessage,
  formatTriggeredAlertMessage,
} from './formatters.js';
import {
  buildAnalisaKeyboard,
  buildFeedKeyboard,
  buildLiveKeyboard,
  buildMainKeyboard,
  buildModeSelectKeyboard,
  buildModeToggleKeyboard,
  buildPriceKeyboard,
  buildSessionReminderKeyboard,
  buildSessionReminderToggleKeyboard,
  buildWebTerminalKeyboard,
} from './keyboards.js';
import { TelegramRateLimiter } from './telegramRateLimiter.js';
import { TelegramWebhookServer } from './WebhookServer.js';

const logger = createLogger('TelegramBot');

interface BotRuntimeState {
  autoSignalEnabled: boolean;
  liveMonitorEnabled: boolean;
  sessionRemindersEnabled: boolean;
  liveMessageId: number | null;
  lastLiveUpdateMs: number;
}

const BOT_RUNTIME_KEY = 'bot_runtime';

export class TelegramTradingBot {
  private readonly bot: Bot;
  private readonly config: AppConfig;
  private readonly provider: IMarketDataProvider;
  private readonly snapshotService: MarketSnapshotService;
  private readonly chartService: QuickChartService;
  private readonly alertManager: AlertManager;
  private readonly dispatcher: SignalDispatcher;
  private readonly decisionValidator: DecisionValidator;
  private readonly dxyProvider: DxyProvider;
  private readonly macroStore: MacroContextStore;
  private readonly calendarService: EconomicCalendarService;
  private readonly feedMonitor: FeedHealthMonitor;
  private readonly strategyModeStore: StrategyModeStore;
  private readonly sessionReminderTracker: SessionReminderTracker;
  private readonly stateStore?: SqliteStateStore;
  private readonly rateLimiter: TelegramRateLimiter;
  private readonly taskQueue: BoundedTaskQueue;
  private webhookServer: TelegramWebhookServer | null = null;

  private autoSignalEnabled = true;
  private liveMonitorEnabled: boolean;
  private sessionRemindersEnabled: boolean;
  private liveMessageId: number | null = null;
  private lastLiveUpdateMs = 0;
  private lastLiveText = '';
  private rateLimitUntilMs = 0;

  constructor(params: {
    config: AppConfig;
    provider: IMarketDataProvider;
    snapshotService?: MarketSnapshotService;
    chartService: QuickChartService;
    alertManager: AlertManager;
    dispatcher: SignalDispatcher;
    decisionValidator: DecisionValidator;
    dxyProvider: DxyProvider;
    macroStore: MacroContextStore;
    calendarService: EconomicCalendarService;
    feedMonitor: FeedHealthMonitor;
    strategyModeStore: StrategyModeStore;
    sessionReminderTracker?: SessionReminderTracker;
    stateStore?: SqliteStateStore;
    taskQueue?: BoundedTaskQueue;
  }) {
    this.config = params.config;
    this.provider = params.provider;
    this.feedMonitor = params.feedMonitor;
    this.snapshotService =
      params.snapshotService ??
      new MarketSnapshotService({
        config: params.config,
        provider: params.provider,
        feedMonitor: params.feedMonitor,
      });
    this.chartService = params.chartService;
    this.alertManager = params.alertManager;
    this.dispatcher = params.dispatcher;
    this.decisionValidator = params.decisionValidator;
    this.dxyProvider = params.dxyProvider;
    this.macroStore = params.macroStore;
    this.calendarService = params.calendarService;
    this.strategyModeStore = params.strategyModeStore;
    this.stateStore = params.stateStore;
    this.sessionReminderTracker =
      params.sessionReminderTracker ?? new SessionReminderTracker(params.stateStore);
    this.taskQueue =
      params.taskQueue ??
      new BoundedTaskQueue({ concurrency: 2, maxQueueSize: 20, defaultTimeoutMs: 20_000 });
    this.liveMonitorEnabled = params.config.liveMonitorEnabled;
    this.sessionRemindersEnabled = params.config.sessionRemindersEnabled;

    const savedRuntime = this.stateStore?.getJson<Partial<BotRuntimeState>>(BOT_RUNTIME_KEY);
    if (savedRuntime) {
      if (typeof savedRuntime.autoSignalEnabled === 'boolean') {
        this.autoSignalEnabled = savedRuntime.autoSignalEnabled;
      }
      if (typeof savedRuntime.liveMonitorEnabled === 'boolean') {
        this.liveMonitorEnabled = savedRuntime.liveMonitorEnabled;
      }
      if (typeof savedRuntime.sessionRemindersEnabled === 'boolean') {
        this.sessionRemindersEnabled = savedRuntime.sessionRemindersEnabled;
      }
      if (typeof savedRuntime.liveMessageId === 'number') {
        this.liveMessageId = savedRuntime.liveMessageId;
      }
      if (typeof savedRuntime.lastLiveUpdateMs === 'number') {
        this.lastLiveUpdateMs = savedRuntime.lastLiveUpdateMs;
      }
    }

    this.rateLimiter = new TelegramRateLimiter();
    this.bot = new Bot(params.config.telegramBotToken, {
      client: { timeoutSeconds: 45 },
    });
    this.bot.api.config.use(this.rateLimiter.createTransformer());

    this.registerSecurityMiddleware();
    this.registerCommandsAndCallbacks();
  }

  private persistRuntimeState(): void {
    this.stateStore?.setJson<BotRuntimeState>(BOT_RUNTIME_KEY, {
      autoSignalEnabled: this.autoSignalEnabled,
      liveMonitorEnabled: this.liveMonitorEnabled,
      sessionRemindersEnabled: this.sessionRemindersEnabled,
      liveMessageId: this.liveMessageId,
      lastLiveUpdateMs: this.lastLiveUpdateMs,
    });
  }

  public getGrammyBot(): Bot {
    return this.bot;
  }

  public isAutoSignalEnabled(): boolean {
    return this.autoSignalEnabled;
  }

  public isLiveMonitorEnabled(): boolean {
    return this.liveMonitorEnabled;
  }

  public isSessionRemindersEnabled(): boolean {
    return this.sessionRemindersEnabled;
  }

  public async start(): Promise<void> {
    this.bot.catch((err) => {
      const update = err.ctx?.update;
      const updateKeys = update
        ? Object.keys(update).filter((k) => k !== 'update_id')
        : [];
      logger.error('Grammy unhandled error', {
        updateId: update?.update_id,
        updateType: updateKeys.join(',') || 'unknown',
        message: getErrorMessage(err.error),
        stack: err.error instanceof Error ? err.error.stack : undefined,
      });
    });

    await this.bot.api.setMyCommands([
      { command: 'start', description: 'Menu interaktif & pintasan MT5 Web' },
      { command: 'analisa', description: 'Analisa 2-Tier + Rapor 4 Syarat & Skor' },
      { command: 'forensic', description: 'Bedah forensik candle (default 20:20-20:40 WIB / 15:20-15:40 MT5)' },
      { command: 'mode', description: 'Mode strategi: strict | balanced' },
      { command: 'feed', description: 'Status koneksi akun Real FBS, latency & kontrak' },
      { command: 'live', description: 'Live monitor real-time + saran BUY/SELL (on|off)' },
      { command: 'sesi', description: 'Pengingat Sesi London & Overlap NY (on|off|test)' },
      { command: 'news', description: 'Jadwal berita High-Impact USD hari ini (WIB)' },
      { command: 'macro', description: 'Lihat/ubah bias The Fed & Safe Haven' },
      { command: 'price', description: 'Harga XAU/USD, Spread, Trend, RSI, ATR' },
      { command: 'xau', description: 'Alias cepat untuk /price' },
      { command: 'chart', description: 'Chart candlestick [M15|H1|H4] + EMA & S/R' },
      { command: 'setalert', description: 'Pasang alert harga, misal: /setalert 2650' },
      { command: 'alerts', description: 'Daftar price alert aktif' },
      { command: 'delalert', description: 'Hapus alert berdasarkan ID' },
      { command: 'risk', description: 'Kalkulator lot: /risk <modal> [risk%]' },
      { command: 'signal', description: 'Kontrol sinyal: on | off | test' },
      { command: 'help', description: 'Tampilkan daftar perintah' },
    ]);
    logger.info('Menu perintah Telegram (setMyCommands) berhasil didaftarkan');

    if (this.config.telegramTransport === 'webhook') {
      await this.bot.init();
      this.webhookServer = new TelegramWebhookServer({
        host: this.config.webhookHost,
        port: this.config.webhookPort,
        path: this.config.webhookPath,
        secretToken: this.config.webhookSecretToken ?? '',
        onUpdate: async (update) => {
          await this.bot.handleUpdate(update);
        },
      });
      await this.webhookServer.start();
      await this.sendStartupGreeting();
      return;
    }

    logger.info('Memulai Telegram Bot dengan mode Long Polling...');
    void this.bot
      .start({
        onStart: async (botInfo) => {
          logger.info(`Telegram Bot @${botInfo.username} aktif (Long Polling)`);
          await this.sendStartupGreeting();
        },
      })
      .catch((error: unknown) => {
        logger.error('Telegram Long Polling berhenti karena error', {
          error: getErrorMessage(error),
        });
      });
  }

  private async sendStartupGreeting(): Promise<void> {
    try {
      await this.bot.api.sendMessage(
        this.config.allowedTelegramChatId,
        formatStartMessage(
          this.provider.name,
          this.autoSignalEnabled,
          this.feedMonitor.getSnapshot()
        ),
        {
          parse_mode: 'HTML',
          reply_markup: buildMainKeyboard(
            this.strategyModeStore.getMode(),
            this.config.mt5WebTerminalUrl
          ),
        }
      );
      if (this.liveMonitorEnabled && this.liveMessageId === null) {
        await this.triggerFreshLiveMessage();
      }
    } catch (error) {
      logger.warn('Gagal mengirim pesan menu awal ke Telegram', {
        error: getErrorMessage(error),
      });
    }
  }

  public async stop(): Promise<void> {
    await this.taskQueue.drainAndClose(5000);
    if (this.webhookServer) {
      await this.webhookServer.stop();
      this.webhookServer = null;
    }
    this.rateLimiter.stop();
    await this.bot.stop();
    logger.info('Telegram Bot dihentikan');
  }

  public async sendTradeSignal(signal: TradeSignal): Promise<void> {
    const spec = this.snapshotService.getBrokerSpec();
    const text = formatSignalMessage(signal, spec.pointSize, this.feedMonitor.getSnapshot());
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
      parse_mode: 'HTML',
      reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  public async send3StageDecision(result: DecisionValidationResult): Promise<void> {
    const spec = this.snapshotService.getBrokerSpec();
    const text = format3StageSignalNotification(
      result,
      spec.pointSize,
      this.feedMonitor.getSnapshot(),
      this.config.maxSpreadPoints
    );
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
      parse_mode: 'HTML',
      reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  public async sendFeedAlert(htmlText: string): Promise<void> {
    const kb = buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl).text(
      '🔌 Cek Status Feed',
      'cb:feed'
    );
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async sendVolatilityAlert(htmlText: string): Promise<void> {
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  public async sendTriggeredAlert(triggered: TriggeredAlert): Promise<void> {
    await this.bot.api.sendMessage(
      this.config.allowedTelegramChatId,
      formatTriggeredAlertMessage(triggered),
      {
        parse_mode: 'HTML',
        reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
      }
    );
  }

  public async sendSessionReminder(
    trigger: SessionReminderTrigger,
    tick?: MarketTick,
    isTest = false
  ): Promise<void> {
    const htmlText = formatSessionReminderMessage({
      trigger,
      tick,
      feed: this.feedMonitor.getSnapshot(),
      isTest,
    });
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: buildSessionReminderKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  public async sendPreNewsBreakEvenReminder(params: {
    eventTitle: string;
    eventTimeUtcMs: number;
    signals: PreNewsSignalRecord[];
    tick?: MarketTick;
    nowMs?: number;
  }): Promise<void> {
    const htmlText = formatPreNewsBreakEvenReminderMessage(params);
    await this.rateLimiter.runBypassingRateLimiter(() =>
      this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
        parse_mode: 'HTML',
        reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
      })
    );
  }

  public async syncLiveMonitor(advisory: LiveAdvisory, forceNewMessage = false): Promise<void> {
    if (!this.liveMonitorEnabled && !forceNewMessage) {
      return;
    }

    const nowMs = Date.now();
    if (!forceNewMessage) {
      if (nowMs < this.rateLimitUntilMs || this.rateLimiter.isRateLimited()) {
        return;
      }
      if (nowMs - this.lastLiveUpdateMs < this.config.liveUpdateIntervalMs) {
        return;
      }
    }

    const updateEverySec = Math.max(1, Math.round(this.config.liveUpdateIntervalMs / 1000));
    const text = formatLiveMonitorMessage(
      advisory,
      updateEverySec,
      this.feedMonitor.getSnapshot(),
      Date.now()
    );
    if (!forceNewMessage && this.liveMessageId !== null && text === this.lastLiveText) {
      return;
    }

    const kb = buildLiveKeyboard(this.config.mt5WebTerminalUrl);

    try {
      if (forceNewMessage || this.liveMessageId === null) {
        const sent = await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
          parse_mode: 'HTML',
          reply_markup: kb,
        });
        this.liveMessageId = sent.message_id;
      } else {
        await this.bot.api.editMessageText(
          this.config.allowedTelegramChatId,
          this.liveMessageId,
          text,
          {
            parse_mode: 'HTML',
            reply_markup: kb,
          }
        );
      }
      this.lastLiveText = text;
      this.lastLiveUpdateMs = nowMs;
      this.persistRuntimeState();
    } catch (error) {
      const msg = getErrorMessage(error);
      if (msg.includes('message is not modified')) {
        return;
      }
      if (msg.includes('message to edit not found')) {
        this.liveMessageId = null;
        this.persistRuntimeState();
        return;
      }
      const retryMatch = /retry after (\d+)/i.exec(msg);
      if (retryMatch) {
        const retrySec = Number(retryMatch[1]) || 10;
        this.rateLimitUntilMs = Date.now() + retrySec * 1000;
        logger.warn(`Telegram rate limit pada Live Monitor, jeda ${retrySec} detik`);
        return;
      }
      logger.warn('Gagal memperbarui Live Monitor', { error: msg });
    }
  }

  private registerSecurityMiddleware(): void {
    this.bot.use(async (ctx, next) => {
      const chatId = ctx.chat?.id ?? ctx.from?.id;
      if (chatId === undefined || String(chatId) !== this.config.allowedTelegramChatId) {
        logger.warn('Akses ditolak dari Chat ID tidak dikenal', {
          chatId: chatId ?? 'unknown',
        });
        return;
      }

      const updateId = ctx.update?.update_id;
      if (typeof updateId === 'number' && this.stateStore) {
        const isNew = this.stateStore.markUpdateProcessedIfNew(updateId);
        if (!isNew) {
          logger.debug('Update Telegram duplikat diabaikan (idempotency)', { updateId });
          return;
        }
      }

      await next();
    });
  }

  private registerCommandsAndCallbacks(): void {
    this.bot.command(['start', 'help'], async (ctx) => {
      await ctx.reply(
        formatStartMessage(
          this.provider.name,
          this.autoSignalEnabled,
          this.feedMonitor.getSnapshot()
        ),
        {
          parse_mode: 'HTML',
          reply_markup: buildMainKeyboard(
            this.strategyModeStore.getMode(),
            this.config.mt5WebTerminalUrl
          ),
        }
      );
    });

    this.bot.command('feed', async (ctx) => {
      await this.handleFeed(ctx);
    });

    this.bot.command(['price', 'xau'], async (ctx) => {
      await this.handlePrice(ctx);
    });

    this.bot.command('analisa', async (ctx) => {
      await this.runQueuedJob(ctx, 'analisa', () => this.handleAnalisa(ctx));
    });

    this.bot.command('forensic', async (ctx) => {
      const arg = (ctx.match ?? '').trim();
      await this.runQueuedJob(ctx, 'forensic', () => this.handleForensic(ctx, arg));
    });

    this.bot.command('mode', async (ctx) => {
      await this.handleMode(ctx, (ctx.match ?? '').trim());
    });

    this.bot.command('news', async (ctx) => {
      await this.handleNews(ctx);
    });

    this.bot.command('macro', async (ctx) => {
      await this.handleMacro(ctx, (ctx.match ?? '').trim());
    });

    this.bot.command('live', async (ctx) => {
      const sub = (ctx.match ?? '').trim().toLowerCase();
      if (sub === 'off') {
        this.liveMonitorEnabled = false;
        this.persistRuntimeState();
        await ctx.reply('⏸️ Live Monitor Real-Time <b>DINONAKTIFKAN</b>.', {
          parse_mode: 'HTML',
        });
        return;
      }
      if (sub === 'on' || sub === '') {
        this.liveMonitorEnabled = true;
        this.persistRuntimeState();
        await this.triggerFreshLiveMessage();
        return;
      }
      await ctx.reply(
        `Status Live Monitor: <b>${this.liveMonitorEnabled ? 'ON' : 'OFF'}</b>\nGunakan: <code>/live on</code> atau <code>/live off</code>`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.command('chart', async (ctx) => {
      const arg = (ctx.match ?? '').trim().toUpperCase();
      const tf: Timeframe = arg === 'H1' || arg === 'H4' ? arg : 'M15';
      await this.runQueuedJob(ctx, `chart:${tf}`, () => this.handleChart(ctx, tf));
    });

    this.bot.command('setalert', async (ctx) => {
      const arg = (ctx.match ?? '').trim();
      const targetPrice = Number(arg);
      if (!arg || !Number.isFinite(targetPrice) || targetPrice <= 0) {
        await ctx.reply('Format salah. Contoh: <code>/setalert 2650</code>', {
          parse_mode: 'HTML',
        });
        return;
      }

      try {
        const tick = await this.provider.getTick();
        const alert = this.alertManager.addAlert(targetPrice, tick.bid);
        await ctx.reply(
          `✅ Alert <b>#${alert.id}</b> dipasang di harga <b>${alert.targetPrice.toFixed(2)}</b> (${alert.direction}).\n🕒 ${alert.createdAtWib}`,
          { parse_mode: 'HTML' }
        );
      } catch (error) {
        logger.warn('Gagal memasang /setalert', { error: getErrorMessage(error) });
        await ctx.reply(`⚠️ Gagal memasang alert: ${getErrorMessage(error)}`);
      }
    });

    this.bot.command('alerts', async (ctx) => {
      await ctx.reply(formatAlertsList(this.alertManager.listAlerts()), { parse_mode: 'HTML' });
    });

    this.bot.command('delalert', async (ctx) => {
      const id = Number((ctx.match ?? '').trim());
      if (!Number.isInteger(id) || id <= 0) {
        await ctx.reply('Format salah. Contoh: <code>/delalert 1</code>', {
          parse_mode: 'HTML',
        });
        return;
      }
      const deleted = this.alertManager.removeAlert(id);
      await ctx.reply(
        deleted ? `🗑️ Alert #${id} dihapus.` : `⚠️ Alert #${id} tidak ditemukan.`
      );
    });

    this.bot.command('risk', async (ctx) => {
      await this.handleRisk(ctx, (ctx.match ?? '').trim());
    });

    this.bot.command('signal', async (ctx) => {
      await this.handleSignalCommand(ctx, (ctx.match ?? '').trim().toLowerCase());
    });

    this.bot.command(['sesi', 'session'], async (ctx) => {
      await this.handleSesiCommand(ctx, (ctx.match ?? '').trim().toLowerCase());
    });

    // Safe read-only inline callbacks (NO trading execution callbacks)
    this.bot.callbackQuery('cb:feed', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Memeriksa status feed...' });
      await this.handleFeed(ctx);
    });

    this.bot.callbackQuery('cb:analisa', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Menjalankan analisa 3 tahap...' });
      await this.runQueuedJob(ctx, 'cb:analisa', () => this.handleAnalisa(ctx));
    });

    this.bot.callbackQuery('cb:mode:toggle', async (ctx) => {
      const current = this.strategyModeStore.getMode();
      const next: StrategyMode = current === 'balanced' ? 'strict' : 'balanced';
      const state = this.strategyModeStore.setMode(next);
      await ctx.answerCallbackQuery({ text: `Mode diubah ke ${next.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: buildMainKeyboard(state.mode, this.config.mt5WebTerminalUrl),
      });
    });

    this.bot.callbackQuery(/^cb:mode:(strict|balanced)$/, async (ctx) => {
      const target = ctx.match[1] as StrategyMode;
      const state = this.strategyModeStore.setMode(target);
      await ctx.answerCallbackQuery({ text: `Mode aktif: ${target.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: buildMainKeyboard(state.mode, this.config.mt5WebTerminalUrl),
      });
    });

    this.bot.callbackQuery('cb:news', async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.handleNews(ctx);
    });

    this.bot.callbackQuery('cb:macro', async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.handleMacro(ctx, '');
    });

    this.bot.callbackQuery('cb:live:on', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Mengaktifkan Live Monitor...' });
      this.liveMonitorEnabled = true;
      this.persistRuntimeState();
      await this.triggerFreshLiveMessage();
    });

    this.bot.callbackQuery('cb:live:off', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Live Monitor dimatikan' });
      this.liveMonitorEnabled = false;
      this.persistRuntimeState();
      await ctx.reply(
        '⏸️ Live Monitor Real-Time dihentikan. Kirim <code>/live on</code> untuk menyalakan lagi.',
        { parse_mode: 'HTML' }
      );
    });

    this.bot.callbackQuery('cb:price', async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.handlePrice(ctx);
    });

    this.bot.callbackQuery(/^cb:chart:(M15|H1|H4)$/, async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Menyiapkan chart...' });
      const tf = ctx.match[1] as Timeframe;
      await this.runQueuedJob(ctx, `cb:chart:${tf}`, () => this.handleChart(ctx, tf));
    });

    this.bot.callbackQuery('cb:alerts', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(formatAlertsList(this.alertManager.listAlerts()), { parse_mode: 'HTML' });
    });

    this.bot.callbackQuery('cb:risk_help', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(
        '🧮 Gunakan perintah:\n<code>/risk &lt;modal_usd&gt; [risk_persen]</code>\nContoh: <code>/risk 1000 1</code> (default risk 1%, Contract Size 100 oz/lot)',
        { parse_mode: 'HTML' }
      );
    });

    this.bot.callbackQuery('cb:sesi:toggle', async (ctx) => {
      this.sessionRemindersEnabled = !this.sessionRemindersEnabled;
      this.persistRuntimeState();
      await ctx.answerCallbackQuery({
        text: `Pengingat sesi ${this.sessionRemindersEnabled ? 'AKTIF' : 'NONAKTIF'}`,
      });
      await this.replySessionStatus(ctx);
    });

    this.bot.callbackQuery('cb:sesi:test', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Mengirim contoh pengingat sesi...' });
      await this.sendSessionReminderTest();
    });
  }

  private async runQueuedJob(ctx: Context, name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await this.taskQueue.enqueue(name, fn);
    } catch (error) {
      logger.warn(`Queued job ${name} gagal`, { error: getErrorMessage(error) });
      await ctx
        .reply(`⚠️ Sistem sedang sibuk/timeout saat memproses ${name}: ${getErrorMessage(error)}`)
        .catch(() => undefined);
    }
  }

  private async handleRisk(ctx: Context, rawArg: string): Promise<void> {
    const parts = rawArg.split(/\s+/).filter(Boolean);
    const equityUsd = Number(parts[0]);
    const riskPercent =
      parts[1] !== undefined ? Number(parts[1]) : this.config.defaultRiskPercent;

    if (
      !Number.isFinite(equityUsd) ||
      equityUsd <= 0 ||
      !Number.isFinite(riskPercent) ||
      riskPercent <= 0
    ) {
      await ctx.reply(
        'Format: <code>/risk &lt;modal_usd&gt; [risk_persen]</code>\nContoh: <code>/risk 1000 1</code>',
        { parse_mode: 'HTML' }
      );
      return;
    }

    const m15 = await this.provider.getCandles('M15', 80);
    const atr =
      getLatestDefined(calculateATR(m15, STRATEGY_CONFIG.indicators.atrPeriod)) ??
      STRATEGY_CONFIG.risk.slFallbackMinUsd;
    const slDistance = atr * STRATEGY_CONFIG.risk.slFallbackAtrMultiplier;
    const spec = this.snapshotService.getBrokerSpec();
    const calc = calculateLotSize({
      equityUsd,
      riskPercent,
      slDistancePrice: slDistance,
      contractSize: spec.contractSize,
      minLot: spec.minVolume,
      maxLot: spec.maxVolume,
      lotStep: spec.volumeStep,
    });

    await ctx.reply(
      formatRiskMessage(
        equityUsd,
        riskPercent,
        atr,
        spec.pointSize,
        calc,
        spec.contractSize,
        spec.symbol
      ),
      { parse_mode: 'HTML' }
    );
  }

  private async handleSignalCommand(ctx: Context, sub: string): Promise<void> {
    if (sub === 'on') {
      this.autoSignalEnabled = true;
      this.persistRuntimeState();
      await ctx.reply('🟢 Auto Signal Monitoring M15 <b>DIAKTIFKAN</b>.', {
        parse_mode: 'HTML',
      });
      return;
    }
    if (sub === 'off') {
      this.autoSignalEnabled = false;
      this.persistRuntimeState();
      await ctx.reply('⚪ Auto Signal Monitoring M15 <b>DINONAKTIFKAN</b>.', {
        parse_mode: 'HTML',
      });
      return;
    }
    if (sub === 'test') {
      await this.runQueuedJob(ctx, 'signal:test', async () => {
        const tick = await this.snapshotService.fetchTrackedTick();
        const m15 = await this.provider.getCandles('M15', 60);
        const atr =
          getLatestDefined(calculateATR(m15, STRATEGY_CONFIG.indicators.atrPeriod)) ?? 2.2;
        const account = await this.provider.getAccountInfo();
        const spec = this.snapshotService.getBrokerSpec();
        const equity = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
        const simResult = await createSimulated3StageDecision({
          symbol: spec.symbol,
          tick,
          atr14: atr,
          equityUsd: equity,
          riskPercent: this.config.defaultRiskPercent,
          pointSize: spec.pointSize,
          contractSize: spec.contractSize,
          minLot: spec.minVolume,
          maxLot: spec.maxVolume,
          lotStep: spec.volumeStep,
          strategyMode: this.strategyModeStore.getMode(),
          dxyProvider: this.dxyProvider,
          macroStore: this.macroStore,
        });
        if (simResult.signal) {
          this.dispatcher.emitSignal(simResult.signal);
        }
        await this.send3StageDecision(simResult);
      });
      return;
    }

    await ctx.reply(
      `Status Auto Signal: <b>${this.autoSignalEnabled ? 'ON' : 'OFF'}</b>\nGunakan: <code>/signal on</code>, <code>/signal off</code>, atau <code>/signal test</code>`,
      { parse_mode: 'HTML' }
    );
  }

  private async handleSesiCommand(ctx: Context, rawArg: string): Promise<void> {
    const tokens = rawArg.split(/\s+/).filter(Boolean);
    const sub = tokens[0] ?? '';

    if (sub === 'on') {
      this.sessionRemindersEnabled = true;
      this.persistRuntimeState();
      await ctx.reply(
        '🔔 Pengingat Sesi Trading (London 14:30–17:00 WIB &amp; Overlap NY 19:30–22:30 WIB) <b>DIAKTIFKAN</b>.',
        { parse_mode: 'HTML' }
      );
      return;
    }

    if (sub === 'off') {
      this.sessionRemindersEnabled = false;
      this.persistRuntimeState();
      await ctx.reply('🔕 Pengingat Sesi Trading <b>DINONAKTIFKAN</b>.', {
        parse_mode: 'HTML',
      });
      return;
    }

    if (sub === 'test') {
      const targetArg = tokens[1] ?? '';
      const preferredId: SessionReminderId | undefined =
        targetArg === 'overlap' || targetArg === 'ny'
          ? 'LONDON_NY_OVERLAP'
          : targetArg === 'london'
            ? 'LONDON_PRIME'
            : undefined;
      await this.sendSessionReminderTest(preferredId);
      return;
    }

    await this.replySessionStatus(ctx);
  }

  private async replySessionStatus(ctx: Context): Promise<void> {
    const nowMs = Date.now();
    await ctx.reply(
      formatSessionStatusMessage({
        enabled: this.sessionRemindersEnabled,
        activeSession: evaluateTradingSession(nowMs),
        windowsStatus: this.sessionReminderTracker.getTodayStatus(nowMs),
        marketClosed: isGoldMarketClosedWib(nowMs),
      }),
      {
        parse_mode: 'HTML',
        reply_markup: buildSessionReminderToggleKeyboard(this.sessionRemindersEnabled),
      }
    );
  }

  private async sendSessionReminderTest(preferredId?: SessionReminderId): Promise<void> {
    const trigger = this.sessionReminderTracker.buildPreviewTrigger(preferredId);
    let tick: MarketTick | undefined;
    if (this.provider.isHealthy()) {
      tick = await this.snapshotService.fetchTrackedTick().catch(() => undefined);
    }
    await this.sendSessionReminder(trigger, tick, true);
  }

  private async handleMode(ctx: Context, rawArg: string): Promise<void> {
    const arg = rawArg.toLowerCase();
    if (arg === 'strict' || arg === 'balanced') {
      const state = this.strategyModeStore.setMode(arg);
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: buildModeToggleKeyboard(arg),
      });
      return;
    }

    if (arg !== '') {
      await ctx.reply(
        'Format salah. Gunakan: <code>/mode strict</code> atau <code>/mode balanced</code>',
        { parse_mode: 'HTML' }
      );
      return;
    }

    const state = this.strategyModeStore.getState();
    await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
      parse_mode: 'HTML',
      reply_markup: buildModeSelectKeyboard(),
    });
  }

  private async handleFeed(ctx: Context): Promise<void> {
    const account = await this.provider.getAccountInfo().catch(() => undefined);
    const snapshot = this.feedMonitor.getSnapshot();
    await ctx.reply(formatFeedStatusMessage(snapshot, account), {
      parse_mode: 'HTML',
      reply_markup: buildFeedKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  private async triggerFreshLiveMessage(): Promise<void> {
    try {
      const snap = await this.snapshotService.fetchLiveMonitorSnapshot();
      const nowMs = Date.now();
      const [liveCalendar, liveDxy] = await Promise.all([
        this.calendarService.checkCalendar(nowMs).catch(() => undefined),
        this.dxyProvider.getDxySnapshot().catch(() => undefined),
      ]);
      const advisory = buildLiveAdvisory({
        tick: snap.tick,
        m15Candles: snap.m15,
        h1Candles: snap.h1,
        h4Candles: snap.h4,
        equityUsd: snap.equityUsd,
        riskPercent: this.config.defaultRiskPercent,
        pointSize: snap.spec.pointSize,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
        quantContext: {
          m5Candles: snap.m5,
          d1Candles: snap.d1,
          calendar: liveCalendar,
          fundamental: liveDxy
            ? evaluateFundamental(liveDxy, this.macroStore.getState())
            : undefined,
          tickMicrostructure: this.snapshotService.getTickMicrostructureSnapshot(
            snap.tick.spreadPoints,
            nowMs
          ),
          nowMs,
        },
      });
      await this.syncLiveMonitor(advisory, true);
    } catch (error) {
      logger.error('Gagal memicu Live Monitor', { error: getErrorMessage(error) });
    }
  }

  private async handleAnalisa(ctx: Context): Promise<void> {
    try {
      const snap = await this.snapshotService.fetchFullAnalysisSnapshot();
      const result = await this.decisionValidator.validate({
        symbol: snap.spec.symbol,
        tick: snap.tick,
        d1Candles: snap.d1,
        h4Candles: snap.h4,
        h1Candles: snap.h1,
        m15Candles: snap.m15,
        m5Candles: snap.m5,
        equityUsd: snap.equityUsd,
        riskPercent: this.config.defaultRiskPercent,
        pointSize: snap.spec.pointSize,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
      });

      await ctx.reply(
        formatAnalisaMessage(
          result,
          snap.spec.pointSize,
          this.feedMonitor.getSnapshot(),
          this.config.maxSpreadPoints
        ),
        {
          parse_mode: 'HTML',
          reply_markup: buildAnalisaKeyboard(this.config.mt5WebTerminalUrl),
        }
      );
    } catch (error) {
      logger.error('Gagal menjalankan /analisa', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal menjalankan analisa 3 tahap: ${getErrorMessage(error)}`);
    }
  }

  private async handleForensic(ctx: Context, rawArg: string): Promise<void> {
    try {
      const [m1, m5, m15, h1, d1, dxy, calendar] = await Promise.all([
        this.provider.getCandles('M1', 1500).catch(() => []),
        this.provider.getCandles('M5', 600).catch(() => []),
        this.provider.getCandles('M15', 400).catch(() => []),
        this.provider.getCandles('H1', 240).catch(() => []),
        this.provider.getCandles('D1', 60).catch(() => []),
        this.dxyProvider.getDxySnapshot().catch(() => undefined),
        this.calendarService.checkCalendar().catch(() => undefined),
      ]);

      const report = analyzeForensicWindow({
        symbol: this.provider.getActiveSymbol?.() ?? this.config.mt5Symbol,
        windowInput: rawArg || undefined,
        m1Candles: m1,
        m5Candles: m5,
        m15Candles: m15,
        h1Candles: h1,
        d1Candles: d1,
        dxy,
        calendarEvents: calendar?.todaysHighImpactUsdEvents,
      });

      await ctx.reply(formatForensicTelegramMessage(report), {
        parse_mode: 'HTML',
        reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
      });
    } catch (error) {
      logger.warn('Gagal menjalankan /forensic', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ ${escapeHtml(getErrorMessage(error))}`, { parse_mode: 'HTML' });
    }
  }

  private async handleNews(ctx: Context): Promise<void> {
    try {
      const calendar = await this.calendarService.checkCalendar();
      await ctx.reply(formatNewsMessage(calendar, formatDualWibMt5Timestamp(new Date())), {
        parse_mode: 'HTML',
      });
    } catch (error) {
      logger.error('Gagal mengambil kalender ekonomi', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal membaca kalender ekonomi: ${getErrorMessage(error)}`);
    }
  }

  private async handleMacro(ctx: Context, rawArg: string): Promise<void> {
    const tokens = rawArg.toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length >= 2) {
      const target = tokens[0];
      const val = tokens[1].toUpperCase();
      if (target === 'fed' && (val === 'HAWKISH' || val === 'NEUTRAL' || val === 'DOVISH')) {
        this.macroStore.setFedStance(val as FedStance);
      } else if (target === 'risk' && (val === 'NORMAL' || val === 'ELEVATED')) {
        this.macroStore.setSafeHavenRisk(val as SafeHavenRisk);
      } else {
        await ctx.reply(
          'Format salah.\nContoh:\n• <code>/macro fed dovish</code> (hawkish|neutral|dovish)\n• <code>/macro risk elevated</code> (normal|elevated)',
          { parse_mode: 'HTML' }
        );
        return;
      }
    }

    const dxy = await this.dxyProvider.getDxySnapshot();
    const fundamental = evaluateFundamental(dxy, this.macroStore.getState());
    await ctx.reply(formatMacroMessage(fundamental), { parse_mode: 'HTML' });
  }

  private async handlePrice(ctx: Context): Promise<void> {
    try {
      const { tick, m15, h1, h4, d1, tickMicrostructure } =
        await this.snapshotService.fetchPriceSnapshot();
      const overview = buildMarketOverview(tick, m15, h1, h4);
      const session = evaluateTradingSession(tick.timestampMs);
      const vwapContext = computeIntradayVwapContext({
        m15Candles: m15,
        d1Candles: d1,
        currentPrice: tick.bid,
      });
      await ctx.reply(
        formatPriceMessage(overview, this.feedMonitor.getSnapshot(), tick.timestampMs, {
          session,
          vwapContext,
          tickMicrostructure,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildPriceKeyboard(this.config.mt5WebTerminalUrl),
        }
      );
    } catch (error) {
      logger.error('Gagal mengambil data /price', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal membaca harga market: ${getErrorMessage(error)}`);
    }
  }

  private async handleChart(ctx: Context, timeframe: Timeframe): Promise<void> {
    try {
      const { tick, candles, spec } = await this.snapshotService.fetchChartSnapshot(timeframe);
      const sr = detectSupportResistance(candles);
      const pngBuffer = await this.chartService.renderCandlestickPng({
        symbol: spec.symbol,
        timeframe,
        candles,
      });

      const badge = formatFeedBadgeLine(this.feedMonitor.getSnapshot(), tick.timestampMs);
      const caption = [
        `<b>📈 Chart XAU/USD (${spec.symbol}) — ${timeframe}</b>`,
        ...(badge ? [badge] : []),
        `• Bid / Ask: <b>${tick.bid.toFixed(2)}</b> / <b>${tick.ask.toFixed(2)}</b> (Spread ${tick.spreadPoints} pts)`,
        `• Support / Resistance: <code>${sr.nearestSupport ?? 'N/A'}</code> / <code>${sr.nearestResistance ?? 'N/A'}</code>`,
        `🕒 ${formatWibTimestamp(tick.timestampMs)}`,
      ].join('\n');

      await ctx.replyWithPhoto(new InputFile(pngBuffer, `xauusd-${timeframe}.png`), {
        caption,
        parse_mode: 'HTML',
        reply_markup: buildWebTerminalKeyboard(this.config.mt5WebTerminalUrl),
      });
    } catch (error) {
      logger.error('Gagal generate chart', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal membuat chart ${timeframe}: ${getErrorMessage(error)}`);
    }
  }
}
