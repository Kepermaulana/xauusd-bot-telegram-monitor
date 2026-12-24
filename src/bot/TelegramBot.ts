import https from 'node:https';
import { Bot, Context, GrammyError, InputFile, Transformer } from 'grammy';
import type { BotCommand } from 'grammy/types';
import { QuickChartService } from '../chart/QuickChartService.js';
import { AppConfig } from '../config/env.js';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { AlertManager, TriggeredAlert } from '../engine/AlertManager.js';
import { createSimulated3StageDecision } from '../engine/decisionSimulator.js';
import { DecisionValidationResult, DecisionValidator } from '../engine/decisionValidator.js';
import { EconomicCalendarService } from '../engine/economicCalendar.js';
import { evaluateFundamental } from '../engine/fundamentalAnalyzer.js';
import { analyzeForensicWindow } from '../engine/forensicAnalyzer.js';
import { buildLiveAdvisoryFromValidation, buildMarketOverview, LiveAdvisory } from '../engine/liveAdvisory.js';
import { FedStance, MacroContextStore, SafeHavenRisk } from '../engine/macroContextStore.js';
import { calculateLotSize } from '../engine/RiskCalculator.js';
import { evaluateTradingSession } from '../engine/sessionFilter.js';
import {
  SessionReminderId,
  SessionReminderTracker,
  SessionReminderTrigger,
} from '../engine/sessionReminder.js';
import {
  getCurrentWibMonthKey,
  parseReportMonthArg,
  ScalpBreakEvenAlert,
  SignalReportService,
} from '../engine/signalReport.js';
import { StrategyMode, StrategyModeStore } from '../engine/strategyModeStore.js';
import { ScalpingConfigStore } from '../engine/scalpingConfigStore.js';
import {
  createSimulatedScalpDecision,
  ScalpingValidationResult,
  ScalpingValidator,
} from '../engine/scalpingEngine.js';
import { SignalDispatcher, SignalSide, TradeSignal } from '../engine/TradeSignal.js';
import { detectH4H1SupportResistance } from '../indicators/srDetector.js';
import { calculateATR, detectSupportResistance, getLatestDefined } from '../indicators/technical.js';
import { computeIntradayVwapContext } from '../indicators/vwapCalculator.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { FeedHealthMonitor, isGoldMarketClosedWib } from '../providers/feedHealthMonitor.js';
import {
  getClosedCandlesForTimeframe,
  IMarketDataProvider,
  MarketTick,
  normalizeSpreadToStandardPoints,
  TIMEFRAME_MS,
  Timeframe,
} from '../providers/IMarketDataProvider.js';
import { BoundedTaskQueue } from '../queue/BoundedTaskQueue.js';
import { MarketSnapshotService } from '../services/MarketSnapshotService.js';
import type { PreNewsSignalRecord, SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getErrorMessage, withTimeout } from '../utils/errors.js';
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
  formatMonthlySignalReportMessage,
  formatNewsMessage,
  formatPreNewsBreakEvenReminderMessage,
  formatPriceMessage,
  formatRiskMessage,
  formatScalpBreakEvenReminderMessage,
  formatScalpingAnalysisMessage,
  formatScalpingConfigMessage,
  formatScalpingSignalNotification,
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
  buildReportKeyboard,
  buildScalpingKeyboard,
  buildScalpingSignalKeyboard,
  buildSessionReminderKeyboard,
  buildSessionReminderToggleKeyboard,
  buildWebTerminalKeyboard,
  getNextStrategyMode,
} from './keyboards.js';
import { TelegramRateLimiter } from './telegramRateLimiter.js';
import { TelegramWebhookServer } from './WebhookServer.js';

const logger = createLogger('TelegramBot');

interface BotRuntimeState {
  autoSignalEnabled: boolean;
  liveMonitorEnabled: boolean;
  sessionRemindersEnabled: boolean;
  scalpingEnabled?: boolean;
  liveMessageId: number | null;
  lastLiveUpdateMs: number;
}

const BOT_RUNTIME_KEY = 'bot_runtime';
const COMMAND_MENU_REFRESH_INTERVAL_MS = 6 * 60 * 60 * 1000;
const COMMAND_MENU_RETRY_BASE_MS = 15_000;
const COMMAND_MENU_RETRY_MAX_MS = 300_000;
const LIVE_FAILURE_BACKOFF_BASE_MS = 15_000;
const LIVE_FAILURE_BACKOFF_MAX_MS = 120_000;
const POLLING_RESTART_BASE_MS = 5_000;
const POLLING_RESTART_CONFLICT_MS = 30_000;
const POLLING_RESTART_MAX_MS = 60_000;

export const TELEGRAM_BOT_COMMANDS: readonly BotCommand[] = [
  { command: 'start', description: 'Menu interaktif & pintasan MT5 Web' },
  { command: 'analisa', description: 'Analisa 2-Tier + Rapor 4 Syarat & Skor' },
  { command: 'scalp', description: 'Analisa, Scalping & Mode (strict|balanced|auto)' },
  { command: 'report', description: 'Laporan bulanan sinyal TP/SL & detail entry' },
  { command: 'forensic', description: 'Bedah forensik candle (default 20:20-20:40 WIB / 15:20-15:40 MT5)' },
  { command: 'mode', description: 'Mode strategi: strict | balanced | auto' },
  { command: 'feed', description: 'Status koneksi akun Real FBS, latency & kontrak' },
  { command: 'live', description: 'Live monitor real-time + saran BUY/SELL (on|off)' },
  { command: 'sesi', description: 'Pengingat Sesi London & Overlap NY (on|off|test)' },
  { command: 'news', description: 'Jadwal berita High-Impact USD hari ini (WIB)' },
  { command: 'macro', description: 'Lihat/ubah bias The Fed & Safe Haven' },
  { command: 'price', description: 'Harga XAU/USD, Spread, Trend, RSI, ATR' },
  { command: 'xau', description: 'Alias cepat untuk /price' },
  { command: 'chart', description: 'Chart candlestick [M1|M5|M15|H1|H4] + EMA & S/R' },
  { command: 'setalert', description: 'Pasang alert harga, misal: /setalert 2650' },
  { command: 'alerts', description: 'Daftar price alert aktif' },
  { command: 'delalert', description: 'Hapus alert berdasarkan ID' },
  { command: 'risk', description: 'Kalkulator lot: /risk <modal> [risk%]' },
  { command: 'signal', description: 'Kontrol sinyal: on | off | test' },
  { command: 'help', description: 'Tampilkan daftar perintah' },
];

type TelegramAbortSignal = Parameters<Bot['api']['sendMessage']>[3];

function combineAbortSignalWithTimeout(
  callerSignal: unknown,
  timeoutMs: number
): TelegramAbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (
    callerSignal &&
    typeof (callerSignal as { addEventListener?: unknown }).addEventListener === 'function'
  ) {
    return AbortSignal.any([
      callerSignal as AbortSignal,
      timeoutSignal,
    ]) as unknown as TelegramAbortSignal;
  }
  return timeoutSignal as unknown as TelegramAbortSignal;
}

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
  private readonly scalpingConfigStore: ScalpingConfigStore;
  private readonly scalpingValidator: ScalpingValidator;
  private readonly sessionReminderTracker: SessionReminderTracker;
  private readonly signalReportService?: SignalReportService;
  private readonly stateStore?: SqliteStateStore;
  private readonly rateLimiter: TelegramRateLimiter;
  private readonly taskQueue: BoundedTaskQueue;
  private readonly httpsAgent: https.Agent;
  private webhookServer: TelegramWebhookServer | null = null;

  private autoSignalEnabled = true;
  private liveMonitorEnabled: boolean;
  private sessionRemindersEnabled: boolean;
  private scalpingEnabled: boolean;
  private liveMessageId: number | null = null;
  private lastLiveUpdateMs = 0;
  private lastLiveText = '';
  private lastLiveSignature = '';
  private rateLimitUntilMs = 0;
  private liveConsecutiveFailures = 0;
  private liveBackoffUntilMs = 0;
  private lastLiveFailureWarnMs = 0;

  private stopping = false;
  private started = false;
  private greetingSentOnBoot = false;
  private commandMenuSynced = false;
  private commandMenuRetryAttempt = 0;
  private commandMenuTimer: NodeJS.Timeout | null = null;
  private commandMenuSyncInFlight: Promise<boolean> | null = null;
  private pollingRestartAttempt = 0;
  private pollingRestartTimer: NodeJS.Timeout | null = null;
  private consecutivePollingFailures = 0;
  private lastGetUpdatesSuccessAtMs: number | null = null;
  private lastPollingErrorAtMs: number | null = null;
  private lastPollingWarnLoggedAtMs = 0;
  private lastPollingError: string | null = null;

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
    scalpingConfigStore?: ScalpingConfigStore;
    scalpingValidator?: ScalpingValidator;
    sessionReminderTracker?: SessionReminderTracker;
    signalReportService?: SignalReportService;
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
    this.scalpingConfigStore =
      params.scalpingConfigStore ??
      new ScalpingConfigStore({
        stateStore: params.stateStore,
        defaultTpUsd: params.config.scalpTpUsd,
        defaultSlUsd: params.config.scalpSlUsd,
      });
    this.scalpingValidator =
      params.scalpingValidator ??
      new ScalpingValidator({
        dxyProvider: params.dxyProvider,
        macroStore: params.macroStore,
        calendarService: params.calendarService,
        scalpingConfigStore: this.scalpingConfigStore,
        stateStore: params.stateStore,
        cooldownMinutes: params.config.scalpCooldownMinutes,
      });
    this.sessionReminderTracker =
      params.sessionReminderTracker ?? new SessionReminderTracker(params.stateStore);
    this.signalReportService =
      params.signalReportService ??
      (params.stateStore
        ? new SignalReportService({
            stateStore: params.stateStore,
            provider: params.provider,
          })
        : undefined);
    this.taskQueue =
      params.taskQueue ??
      new BoundedTaskQueue({ concurrency: 2, maxQueueSize: 20, defaultTimeoutMs: 20_000 });
    this.liveMonitorEnabled = params.config.liveMonitorEnabled;
    this.sessionRemindersEnabled = params.config.sessionRemindersEnabled;
    this.scalpingEnabled = params.config.scalpEnabled;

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
      if (typeof savedRuntime.scalpingEnabled === 'boolean') {
        this.scalpingEnabled = savedRuntime.scalpingEnabled;
      }
      if (typeof savedRuntime.liveMessageId === 'number') {
        this.liveMessageId = savedRuntime.liveMessageId;
      }
      if (typeof savedRuntime.lastLiveUpdateMs === 'number') {
        this.lastLiveUpdateMs = savedRuntime.lastLiveUpdateMs;
      }
    }

    this.rateLimiter = new TelegramRateLimiter();
    // Avoid stale keep-alive sockets after sleep/network switches and handle dual-stack IPv4 fallback cleanly
    this.httpsAgent = new https.Agent({
      keepAlive: false,
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 500,
    });
    this.bot = new Bot(params.config.telegramBotToken, {
      client: {
        timeoutSeconds: 45,
        baseFetchConfig: {
          compress: true,
          agent: this.httpsAgent,
        },
      },
    });
    // Inner transformer: per-attempt timeouts (created at dispatch time) & getUpdates polling telemetry
    this.bot.api.config.use(this.createTelemetryAndTimeoutTransformer());
    // Outer transformer: priority-aware rate limiter & 429 retry
    this.bot.api.config.use(this.rateLimiter.createTransformer());

    this.registerSecurityMiddleware();
    this.registerCommandsAndCallbacks();
  }

  private persistRuntimeState(): void {
    this.stateStore?.setJson<BotRuntimeState>(BOT_RUNTIME_KEY, {
      autoSignalEnabled: this.autoSignalEnabled,
      liveMonitorEnabled: this.liveMonitorEnabled,
      sessionRemindersEnabled: this.sessionRemindersEnabled,
      scalpingEnabled: this.scalpingEnabled,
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

  public isScalpingEnabled(): boolean {
    return this.scalpingEnabled;
  }

  public getTelegramHealth(): {
    pollingActive: boolean;
    commandMenuSynced: boolean;
    lastGetUpdatesSuccessAtMs: number | null;
    lastPollingErrorAtMs: number | null;
    consecutivePollingFailures: number;
    lastPollingError: string | null;
    liveConsecutiveFailures: number;
    rateLimited: boolean;
    pendingOutbound: number;
  } {
    return {
      pollingActive: this.bot.isRunning(),
      commandMenuSynced: this.commandMenuSynced,
      lastGetUpdatesSuccessAtMs: this.lastGetUpdatesSuccessAtMs,
      lastPollingErrorAtMs: this.lastPollingErrorAtMs,
      consecutivePollingFailures: this.consecutivePollingFailures,
      lastPollingError: this.lastPollingError,
      liveConsecutiveFailures: this.liveConsecutiveFailures,
      rateLimited: this.rateLimiter.isRateLimited() || Date.now() < this.rateLimitUntilMs,
      pendingOutbound: this.rateLimiter.getPendingCount(),
    };
  }

  private createTelemetryAndTimeoutTransformer(): Transformer {
    return async (prev, method, payload, signal) => {
      if (method === 'getUpdates') {
        try {
          const res = await prev(method, payload, signal);
          if (this.consecutivePollingFailures > 0) {
            logger.info('Telegram Long Polling (getUpdates) pulih kembali', {
              previousFailures: this.consecutivePollingFailures,
            });
          }
          this.consecutivePollingFailures = 0;
          this.lastGetUpdatesSuccessAtMs = Date.now();
          this.lastPollingError = null;
          return res;
        } catch (error) {
          if (!this.stopping) {
            this.consecutivePollingFailures++;
            const nowMs = Date.now();
            const msg = getErrorMessage(error);
            this.lastPollingError = msg;
            this.lastPollingErrorAtMs = nowMs;
            if (
              this.consecutivePollingFailures === 1 ||
              nowMs - this.lastPollingWarnLoggedAtMs >= 60_000
            ) {
              this.lastPollingWarnLoggedAtMs = nowMs;
              logger.warn('Telegram Long Polling (getUpdates) gagal', {
                failures: this.consecutivePollingFailures,
                error: msg,
              });
            }
          }
          throw error;
        }
      }

      const timeoutMs =
        method === 'editMessageText' || method === 'editMessageCaption'
          ? 8_000
          : method === 'setMyCommands' || method === 'setChatMenuButton'
            ? 10_000
            : method === 'sendPhoto' || method === 'sendDocument'
              ? 20_000
              : 15_000;
      const effectiveSignal = combineAbortSignalWithTimeout(signal, timeoutMs);
      return prev(method, payload, effectiveSignal);
    };
  }

  private clearCommandMenuTimer(): void {
    if (this.commandMenuTimer) {
      clearTimeout(this.commandMenuTimer);
      this.commandMenuTimer = null;
    }
  }

  private scheduleCommandMenuTimer(delayMs: number): void {
    if (this.stopping || !this.started) {
      return;
    }
    this.clearCommandMenuTimer();
    this.commandMenuTimer = setTimeout(() => {
      this.commandMenuTimer = null;
      void this.syncCommandMenu();
    }, delayMs);
    this.commandMenuTimer.unref?.();
  }

  public async syncCommandMenu(): Promise<boolean> {
    if (this.stopping) {
      return false;
    }
    if (this.commandMenuSyncInFlight) {
      return this.commandMenuSyncInFlight;
    }

    const run = (async (): Promise<boolean> => {
      try {
        await this.bot.api.setMyCommands([...TELEGRAM_BOT_COMMANDS]);
        await this.bot.api.setMyCommands([...TELEGRAM_BOT_COMMANDS], {
          scope: { type: 'all_private_chats' },
        });
        await this.bot.api.setChatMenuButton({
          menu_button: { type: 'commands' },
        });
        this.commandMenuSynced = true;
        this.commandMenuRetryAttempt = 0;
        logger.info('Menu perintah Telegram (setMyCommands & menu button) berhasil didaftarkan');
        this.scheduleCommandMenuTimer(COMMAND_MENU_REFRESH_INTERVAL_MS);
        return true;
      } catch (error) {
        this.commandMenuSynced = false;
        const delayMs = Math.min(
          COMMAND_MENU_RETRY_MAX_MS,
          COMMAND_MENU_RETRY_BASE_MS * 2 ** Math.min(this.commandMenuRetryAttempt, 4)
        );
        this.commandMenuRetryAttempt++;
        logger.warn('Gagal mendaftarkan menu perintah Telegram, akan dicoba ulang di background', {
          attempt: this.commandMenuRetryAttempt,
          retryInSeconds: Math.round(delayMs / 1000),
          error: getErrorMessage(error),
        });
        this.scheduleCommandMenuTimer(delayMs);
        return false;
      } finally {
        this.commandMenuSyncInFlight = null;
      }
    })();

    this.commandMenuSyncInFlight = run;
    return run;
  }

  private schedulePollingRestart(delayMs: number): void {
    if (this.stopping || this.pollingRestartTimer) {
      return;
    }
    logger.warn(`Menjadwalkan restart Telegram Long Polling dalam ${Math.round(delayMs / 1000)} detik`);
    this.pollingRestartTimer = setTimeout(() => {
      this.pollingRestartTimer = null;
      this.launchLongPolling();
    }, delayMs);
    this.pollingRestartTimer.unref?.();
  }

  private launchLongPolling(): void {
    if (this.stopping || this.bot.isRunning()) {
      return;
    }
    if (this.pollingRestartTimer) {
      clearTimeout(this.pollingRestartTimer);
      this.pollingRestartTimer = null;
    }

    void this.bot
      .start({
        onStart: async (botInfo) => {
          this.pollingRestartAttempt = 0;
          this.lastGetUpdatesSuccessAtMs = Date.now();
          logger.info(`Telegram Bot @${botInfo.username} aktif (Long Polling)`);
          if (!this.commandMenuSynced) {
            void this.syncCommandMenu();
          }
          if (!this.greetingSentOnBoot) {
            this.greetingSentOnBoot = true;
            await this.sendStartupGreeting();
          }
        },
      })
      .then(() => {
        if (!this.stopping) {
          logger.warn('Telegram Long Polling berhenti tidak terduga, mencoba hidupkan ulang...');
          this.schedulePollingRestart(POLLING_RESTART_BASE_MS);
        }
      })
      .catch((error: unknown) => {
        if (this.stopping) {
          return;
        }
        const msg = getErrorMessage(error);
        logger.error('Telegram Long Polling berhenti karena error', { error: msg });
        if (error instanceof GrammyError && error.error_code === 401) {
          logger.error(
            'Token Telegram tidak valid (401 Unauthorized); polling tidak di-restart otomatis'
          );
          return;
        }
        const isConflict = error instanceof GrammyError && error.error_code === 409;
        const delayMs = isConflict
          ? POLLING_RESTART_CONFLICT_MS
          : Math.min(
              POLLING_RESTART_MAX_MS,
              POLLING_RESTART_BASE_MS * 2 ** Math.min(this.pollingRestartAttempt, 4)
            );
        this.pollingRestartAttempt++;
        this.schedulePollingRestart(delayMs);
      });
  }

  public async start(): Promise<void> {
    this.stopping = false;
    this.started = true;

    this.bot.catch(async (err) => {
      const update = err.ctx?.update;
      const updateKeys = update
        ? Object.keys(update).filter((k) => k !== 'update_id')
        : [];
      const errMsg = getErrorMessage(err.error);
      logger.error('Grammy unhandled error', {
        updateId: update?.update_id,
        updateType: updateKeys.join(',') || 'unknown',
        message: errMsg,
        stack: err.error instanceof Error ? err.error.stack : undefined,
      });

      const isHttpErr = err.error instanceof Error && err.error.name === 'HttpError';
      if (err.ctx?.chat && !isHttpErr) {
        await err.ctx
          .reply(`⚠️ Terjadi gangguan saat memproses perintah: ${errMsg}`)
          .catch(() => undefined);
      }
    });

    if (this.config.telegramTransport === 'webhook') {
      await this.bot.init();
      await this.syncCommandMenu();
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
      this.greetingSentOnBoot = true;
      await this.sendStartupGreeting();
      return;
    }

    // Non-blocking command menu sync so transient Telegram outages never prevent polling startup
    await this.syncCommandMenu();
    logger.info('Memulai Telegram Bot dengan mode Long Polling...');
    this.launchLongPolling();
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
    this.stopping = true;
    this.started = false;
    this.clearCommandMenuTimer();
    if (this.pollingRestartTimer) {
      clearTimeout(this.pollingRestartTimer);
      this.pollingRestartTimer = null;
    }
    await this.taskQueue.drainAndClose(5000);
    if (this.webhookServer) {
      await this.webhookServer.stop();
      this.webhookServer = null;
    }
    this.rateLimiter.stop();
    await this.bot.stop();
    this.httpsAgent.destroy();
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

  public async sendScalpingSignal(
    result: ScalpingValidationResult,
    options?: { allowDuringRateLimit?: boolean }
  ): Promise<void> {
    if (!options?.allowDuringRateLimit) {
      const remainingBlockMs = this.rateLimiter.getBlockedRemainingMs();
      if (remainingBlockMs > 15_000) {
        throw new Error(
          `Telegram rate-limit aktif ${Math.ceil(remainingBlockMs / 1000)}d — sinyal scalping dibatalkan agar harga tidak basi`
        );
      }
    }
    const text = formatScalpingSignalNotification(result, this.feedMonitor.getSnapshot());
    await withTimeout(
      this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
        parse_mode: 'HTML',
        reply_markup: buildScalpingSignalKeyboard(this.config.mt5WebTerminalUrl),
      }),
      10_000,
      'Telegram sendScalpingSignal'
    );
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

  public async sendScalpBreakEvenReminder(alert: ScalpBreakEvenAlert): Promise<void> {
    const htmlText = formatScalpBreakEvenReminderMessage(alert);
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: buildScalpingSignalKeyboard(this.config.mt5WebTerminalUrl),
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

  private buildLiveContentSignature(html: string): string {
    return html
      .replace(/\|\s*Update:\s*[^|\n]+\(\d+\s*detik lalu\)/g, '| Update: FIXED')
      .replace(/^🕒 Update terakhir:.*$/gm, '')
      .trim();
  }

  public async syncLiveMonitor(advisory: LiveAdvisory, forceNewMessage = false): Promise<void> {
    if (!this.liveMonitorEnabled && !forceNewMessage) {
      return;
    }

    const nowMs = Date.now();
    if (!forceNewMessage) {
      if (
        nowMs < this.rateLimitUntilMs ||
        nowMs < this.liveBackoffUntilMs ||
        this.rateLimiter.isRateLimited()
      ) {
        return;
      }
      if (nowMs - this.lastLiveUpdateMs < this.config.liveUpdateIntervalMs) {
        return;
      }
    }

    const updateEverySec = Math.max(1, Math.round(this.config.liveUpdateIntervalMs / 1000));
    const feedSnapshot = this.feedMonitor.getSnapshot();
    const tickRefMs = feedSnapshot.lastTickAtMs ?? nowMs;
    const text = formatLiveMonitorMessage(
      advisory,
      updateEverySec,
      feedSnapshot,
      tickRefMs
    );
    const signature = this.buildLiveContentSignature(text);
    if (
      !forceNewMessage &&
      this.liveMessageId !== null &&
      (text === this.lastLiveText || signature === this.lastLiveSignature)
    ) {
      return;
    }

    const kb = buildLiveKeyboard(this.config.mt5WebTerminalUrl);

    try {
      if (forceNewMessage || this.liveMessageId === null) {
        const sent = await withTimeout(
          this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
            parse_mode: 'HTML',
            reply_markup: kb,
          }),
          6_000,
          'Telegram syncLiveMonitor send'
        );
        this.liveMessageId = sent.message_id;
      } else {
        await withTimeout(
          this.bot.api.editMessageText(
            this.config.allowedTelegramChatId,
            this.liveMessageId,
            text,
            {
              parse_mode: 'HTML',
              reply_markup: kb,
            }
          ),
          6_000,
          'Telegram syncLiveMonitor edit'
        );
      }
      this.lastLiveText = text;
      this.lastLiveSignature = signature;
      this.lastLiveUpdateMs = nowMs;
      this.liveConsecutiveFailures = 0;
      this.liveBackoffUntilMs = 0;
      this.persistRuntimeState();
    } catch (error) {
      const msg = getErrorMessage(error);
      const lower = msg.toLowerCase();
      if (lower.includes('message is not modified')) {
        this.liveConsecutiveFailures = 0;
        this.liveBackoffUntilMs = 0;
        this.lastLiveText = text;
        this.lastLiveSignature = signature;
        return;
      }
      if (
        lower.includes('message to edit not found') ||
        lower.includes("message can't be edited") ||
        lower.includes('message is too old') ||
        lower.includes('message_id_invalid')
      ) {
        logger.warn('Live Monitor message tidak dapat diedit (48 jam / terhapus), kirim pesan baru', {
          oldMessageId: this.liveMessageId,
          error: msg,
        });
        this.liveMessageId = null;
        this.lastLiveText = '';
        this.lastLiveSignature = '';
        this.persistRuntimeState();
        if (!forceNewMessage && Date.now() >= this.rateLimitUntilMs && !this.rateLimiter.isRateLimited()) {
          try {
            const resent = await withTimeout(
              this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
                parse_mode: 'HTML',
                reply_markup: kb,
              }),
              6_000,
              'Telegram syncLiveMonitor resend'
            );
            this.liveMessageId = resent.message_id;
            this.lastLiveText = text;
            this.lastLiveSignature = signature;
            this.lastLiveUpdateMs = nowMs;
            this.liveConsecutiveFailures = 0;
            this.liveBackoffUntilMs = 0;
            this.persistRuntimeState();
          } catch (resendError) {
            this.recordLiveFailure(getErrorMessage(resendError));
          }
        }
        return;
      }
      const retryMatch = /retry after (\d+)/i.exec(msg);
      if (retryMatch) {
        const retrySec = Number(retryMatch[1]) || 10;
        this.rateLimitUntilMs = Date.now() + retrySec * 1000;
        this.liveBackoffUntilMs = Math.max(this.liveBackoffUntilMs, this.rateLimitUntilMs);
        logger.warn(`Telegram rate limit pada Live Monitor, jeda ${retrySec} detik`);
        return;
      }
      this.recordLiveFailure(msg);
    }
  }

  private recordLiveFailure(errorMsg: string): void {
    this.liveConsecutiveFailures++;
    const backoffMs = Math.min(
      LIVE_FAILURE_BACKOFF_MAX_MS,
      LIVE_FAILURE_BACKOFF_BASE_MS * 2 ** Math.min(this.liveConsecutiveFailures - 1, 3)
    );
    const nowMs = Date.now();
    this.liveBackoffUntilMs = nowMs + backoffMs;
    if (this.liveConsecutiveFailures === 1 || nowMs - this.lastLiveFailureWarnMs >= 60_000) {
      this.lastLiveFailureWarnMs = nowMs;
      logger.warn('Gagal memperbarui Live Monitor (jeda backoff aktif)', {
        failures: this.liveConsecutiveFailures,
        backoffSeconds: Math.round(backoffMs / 1000),
        error: errorMsg,
      });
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

      await this.rateLimiter.runInteractive(() => next());
    });
  }

  private registerCommandsAndCallbacks(): void {
    this.bot.command(['start', 'help'], async (ctx) => {
      if (this.started && !this.commandMenuSynced) {
        void this.syncCommandMenu();
      }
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

    this.bot.command(['scalp', 'scalping'], async (ctx) => {
      await this.handleScalpCommand(ctx, (ctx.match ?? '').trim().toLowerCase());
    });

    this.bot.command(['report', 'laporan'], async (ctx) => {
      const arg = (ctx.match ?? '').trim();
      await this.runQueuedJob(ctx, 'report', () => this.handleReport(ctx, arg));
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
        this.liveBackoffUntilMs = 0;
        this.persistRuntimeState();
        await this.triggerFreshLiveMessage(ctx);
        return;
      }
      await ctx.reply(
        `Status Live Monitor: <b>${this.liveMonitorEnabled ? 'ON' : 'OFF'}</b>\nGunakan: <code>/live on</code> atau <code>/live off</code>`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.command('chart', async (ctx) => {
      const arg = (ctx.match ?? '').trim().toUpperCase();
      const tf: Timeframe =
        arg === 'M1' || arg === 'M5' || arg === 'H1' || arg === 'H4' ? arg : 'M15';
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

    this.bot.callbackQuery('cb:scalp', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Menganalisa peluang scalping...' });
      await this.runQueuedJob(ctx, 'cb:scalp', () => this.handleScalpAnalysis(ctx));
    });

    this.bot.callbackQuery('cb:scalp:toggle', async (ctx) => {
      this.scalpingEnabled = !this.scalpingEnabled;
      this.persistRuntimeState();
      const cfg = this.scalpingConfigStore.getConfig();
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.answerCallbackQuery({
        text: `Auto-Scalp ${this.scalpingEnabled ? 'AKTIF' : 'NONAKTIF'}`,
      });
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: cfg.tpUsd,
          slUsd: cfg.slUsd,
          updatedAtWib: cfg.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
    });

    this.bot.callbackQuery('cb:scalp:mode:cycle', async (ctx) => {
      const current = this.strategyModeStore.getMode();
      const next = getNextStrategyMode(current);
      const modeState = this.strategyModeStore.setMode(next);
      const cfg = this.scalpingConfigStore.getConfig();
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.answerCallbackQuery({ text: `Mode diubah ke ${next.toUpperCase()}` });
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: cfg.tpUsd,
          slUsd: cfg.slUsd,
          updatedAtWib: modeState.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
    });

    this.bot.callbackQuery('cb:report', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Memuat laporan bulanan...' });
      await this.runQueuedJob(ctx, 'cb:report', () => this.handleReport(ctx, ''));
    });

    this.bot.callbackQuery(/^cb:report:m:(\d{4}-\d{2})$/, async (ctx) => {
      const monthKey = ctx.match[1];
      await ctx.answerCallbackQuery({ text: `Memuat laporan ${monthKey}...` });
      await this.runQueuedJob(ctx, 'cb:report:m', () =>
        this.renderReport(ctx, { monthKey, page: 1, editInPlace: true })
      );
    });

    this.bot.callbackQuery(/^cb:report:p:(\d{4}-\d{2}):(\d+)$/, async (ctx) => {
      const monthKey = ctx.match[1];
      const page = Number(ctx.match[2]);
      await ctx.answerCallbackQuery();
      await this.renderReport(ctx, { monthKey, page, editInPlace: true });
    });

    this.bot.callbackQuery(/^cb:report:r:(\d{4}-\d{2}):(\d+)$/, async (ctx) => {
      const monthKey = ctx.match[1];
      const page = Number(ctx.match[2]);
      await ctx.answerCallbackQuery({ text: 'Menyinkronkan TP/SL dari candle...' });
      await this.runQueuedJob(ctx, 'cb:report:r', () =>
        this.renderReport(ctx, { monthKey, page, forceSync: true, editInPlace: true })
      );
    });

    this.bot.callbackQuery('cb:report:noop', async (ctx) => {
      await ctx.answerCallbackQuery();
    });

    this.bot.callbackQuery('cb:mode:toggle', async (ctx) => {
      const current = this.strategyModeStore.getMode();
      const next = getNextStrategyMode(current);
      const state = this.strategyModeStore.setMode(next);
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.answerCallbackQuery({ text: `Mode diubah ke ${next.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib, modeStatus), {
        parse_mode: 'HTML',
        reply_markup: buildMainKeyboard(state.mode, this.config.mt5WebTerminalUrl),
      });
    });

    this.bot.callbackQuery(/^cb:mode:(strict|balanced|auto)$/, async (ctx) => {
      const target = ctx.match[1] as StrategyMode;
      const state = this.strategyModeStore.setMode(target);
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.answerCallbackQuery({ text: `Mode aktif: ${target.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib, modeStatus), {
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
      this.liveBackoffUntilMs = 0;
      this.persistRuntimeState();
      await this.triggerFreshLiveMessage(ctx);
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

    this.bot.callbackQuery(/^cb:chart:(M1|M5|M15|H1|H4)$/, async (ctx) => {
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
      await this.sendSessionReminderTest(undefined, ctx);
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

    const rawM15 = await this.provider.getCandles('M15', 80);
    const m15 = getClosedCandlesForTimeframe(rawM15, TIMEFRAME_MS.M15, Date.now());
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
      await this.sendSessionReminderTest(preferredId, ctx);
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

  private async sendSessionReminderTest(
    preferredId?: SessionReminderId,
    replyCtx?: Context
  ): Promise<void> {
    try {
      const trigger = this.sessionReminderTracker.buildPreviewTrigger(preferredId);
      let tick: MarketTick | undefined;
      if (this.provider.isHealthy()) {
        tick = await this.snapshotService.fetchTrackedTick().catch(() => undefined);
      }
      await this.sendSessionReminder(trigger, tick, true);
    } catch (error) {
      const msg = getErrorMessage(error);
      logger.warn('Gagal mengirim test pengingat sesi trading', { error: msg });
      if (replyCtx) {
        await replyCtx
          .reply(`⚠️ Gagal mengirim test pengingat sesi: ${escapeHtml(msg)}`, {
            parse_mode: 'HTML',
          })
          .catch(() => undefined);
      }
    }
  }

  private async handleMode(ctx: Context, rawArg: string): Promise<void> {
    const arg = rawArg.toLowerCase();
    if (arg === 'strict' || arg === 'balanced' || arg === 'auto') {
      const state = this.strategyModeStore.setMode(arg);
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib, modeStatus), {
        parse_mode: 'HTML',
        reply_markup: buildModeToggleKeyboard(arg),
      });
      return;
    }

    if (arg !== '') {
      await ctx.reply(
        'Format salah. Gunakan: <code>/mode strict</code>, <code>/mode balanced</code>, atau <code>/mode auto</code> (juga tersedia di <code>/scalp mode</code>)',
        { parse_mode: 'HTML' }
      );
      return;
    }

    const state = this.strategyModeStore.getState();
    const modeStatus = this.decisionValidator.getAutoModeStatus();
    await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib, modeStatus), {
      parse_mode: 'HTML',
      reply_markup: buildModeSelectKeyboard(),
    });
  }

  private async handleFeed(ctx: Context): Promise<void> {
    const account = await this.provider.getAccountInfo().catch(() => undefined);
    const snapshot = this.feedMonitor.getSnapshot();
    const resourceUsage = this.provider.getResourceUsage?.();
    await ctx.reply(formatFeedStatusMessage(snapshot, account, resourceUsage), {
      parse_mode: 'HTML',
      reply_markup: buildFeedKeyboard(this.config.mt5WebTerminalUrl),
    });
  }

  private async triggerFreshLiveMessage(replyCtx?: Context): Promise<void> {
    try {
      const snap = await this.snapshotService.fetchFullAnalysisSnapshot();
      const validation = await this.decisionValidator.validate({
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
        digits: snap.spec.digits,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
      });
      const advisory = buildLiveAdvisoryFromValidation(validation, {
        m15Candles: snap.m15,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
      });
      const prevFailures = this.liveConsecutiveFailures;
      await this.syncLiveMonitor(advisory, true);
      if (replyCtx && this.liveConsecutiveFailures > prevFailures) {
        await replyCtx
          .reply('⚠️ Live Monitor diaktifkan, namun gagal mengirim pesan baru ke Telegram. Sistem akan mencoba ulang otomatis.')
          .catch(() => undefined);
      }
    } catch (error) {
      const msg = getErrorMessage(error);
      logger.error('Gagal memicu Live Monitor', { error: msg });
      if (replyCtx) {
        await replyCtx
          .reply(`⚠️ Live Monitor diaktifkan, namun gagal memuat data awal: ${escapeHtml(msg)}`, {
            parse_mode: 'HTML',
          })
          .catch(() => undefined);
      }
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
        digits: snap.spec.digits,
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

  private async handleScalpCommand(ctx: Context, rawArg: string): Promise<void> {
    const tokens = rawArg.split(/\s+/).filter(Boolean);
    const sub = tokens[0] ?? '';

    if (sub === '' || sub === 'analisa' || sub === 'check') {
      await this.runQueuedJob(ctx, 'scalp:analisa', () => this.handleScalpAnalysis(ctx));
      return;
    }

    if (sub === 'mode') {
      const target = tokens[1];
      if (target === 'strict' || target === 'balanced' || target === 'auto') {
        const modeState = this.strategyModeStore.setMode(target);
        const cfg = this.scalpingConfigStore.getConfig();
        const modeStatus = this.decisionValidator.getAutoModeStatus();
        await ctx.reply(
          formatScalpingConfigMessage({
            enabled: this.scalpingEnabled,
            tpUsd: cfg.tpUsd,
            slUsd: cfg.slUsd,
            updatedAtWib: modeState.updatedAtWib,
            modeStatus,
          }),
          {
            parse_mode: 'HTML',
            reply_markup: buildScalpingKeyboard(
              this.config.mt5WebTerminalUrl,
              this.scalpingEnabled,
              modeStatus.configuredMode
            ),
          }
        );
        return;
      }
      if (target !== undefined) {
        await ctx.reply(
          'Format salah. Gunakan:\n• <code>/scalp mode strict</code>\n• <code>/scalp mode balanced</code>\n• <code>/scalp mode auto</code>\n• <code>/scalp mode</code>',
          { parse_mode: 'HTML' }
        );
        return;
      }
      const cfg = this.scalpingConfigStore.getConfig();
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: cfg.tpUsd,
          slUsd: cfg.slUsd,
          updatedAtWib: cfg.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
      return;
    }

    if (sub === 'on' || sub === 'off') {
      this.scalpingEnabled = sub === 'on';
      this.persistRuntimeState();
      const cfg = this.scalpingConfigStore.getConfig();
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: cfg.tpUsd,
          slUsd: cfg.slUsd,
          updatedAtWib: cfg.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
      return;
    }

    if (sub === 'reset') {
      const cfg = this.scalpingConfigStore.resetToDefaults();
      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: cfg.tpUsd,
          slUsd: cfg.slUsd,
          updatedAtWib: cfg.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
      return;
    }

    if (sub === 'set' || sub === 'tp' || sub === 'sl') {
      const minUsd = STRATEGY_CONFIG.scalping.minTpSlUsd;
      const maxUsd = STRATEGY_CONFIG.scalping.maxTpSlUsd;
      const firstVal = Number(tokens[1]);
      const secondVal = tokens[2] !== undefined ? Number(tokens[2]) : undefined;

      const isValidUsd = (v: number | undefined): v is number =>
        v !== undefined && Number.isFinite(v) && v >= minUsd && v <= maxUsd;

      let updated = null;
      if (sub === 'set' && isValidUsd(firstVal)) {
        const slVal = secondVal !== undefined ? secondVal : firstVal;
        if (isValidUsd(slVal)) {
          updated = this.scalpingConfigStore.updateTargets({ tpUsd: firstVal, slUsd: slVal });
        }
      } else if (sub === 'tp' && isValidUsd(firstVal)) {
        updated = this.scalpingConfigStore.updateTargets({ tpUsd: firstVal });
      } else if (sub === 'sl' && isValidUsd(firstVal)) {
        updated = this.scalpingConfigStore.updateTargets({ slUsd: firstVal });
      }

      if (!updated) {
        await ctx.reply(
          `Format salah. Nilai TP/SL harus antara $${minUsd} sampai $${maxUsd}.\nContoh:\n• <code>/scalp set 12 12</code> (TP $12, SL $12)\n• <code>/scalp tp 12</code>\n• <code>/scalp sl 10</code>\n• <code>/scalp reset</code>`,
          { parse_mode: 'HTML' }
        );
        return;
      }

      const modeStatus = this.decisionValidator.getAutoModeStatus();
      await ctx.reply(
        formatScalpingConfigMessage({
          enabled: this.scalpingEnabled,
          tpUsd: updated.tpUsd,
          slUsd: updated.slUsd,
          updatedAtWib: updated.updatedAtWib,
          modeStatus,
        }),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
      return;
    }

    if (sub === 'test') {
      const requestedSide: SignalSide = tokens[1] === 'sell' ? 'SELL' : 'BUY';
      await this.runQueuedJob(ctx, 'scalp:test', async () => {
        const tick = await this.snapshotService.fetchTrackedTick();
        const [m5, m15, account] = await Promise.all([
          this.provider.getCandles('M5', 60).catch(() => []),
          this.provider.getCandles('M15', 60).catch(() => []),
          this.provider.getAccountInfo(),
        ]);
        const spec = this.snapshotService.getBrokerSpec();
        const equity = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
        const m5Atr14 = getLatestDefined(calculateATR(m5, STRATEGY_CONFIG.indicators.atrPeriod)) ?? 1.2;
        const m15Atr14 = getLatestDefined(calculateATR(m15, STRATEGY_CONFIG.indicators.atrPeriod)) ?? 2.2;
        const targets = this.scalpingConfigStore.getConfig();

        const simResult = await createSimulatedScalpDecision({
          symbol: spec.symbol,
          side: requestedSide,
          tick,
          m5Atr14,
          m15Atr14,
          equityUsd: equity,
          riskPercent: this.config.scalpRiskPercent,
          pointSize: spec.pointSize,
          digits: spec.digits,
          contractSize: spec.contractSize,
          minLot: spec.minVolume,
          maxLot: spec.maxVolume,
          lotStep: spec.volumeStep,
          tpUsd: targets.tpUsd,
          slUsd: targets.slUsd,
          dxyProvider: this.dxyProvider,
          macroStore: this.macroStore,
        });
        if (simResult.signal) {
          this.dispatcher.emitSignal(simResult.signal);
        }
        await this.sendScalpingSignal(simResult, { allowDuringRateLimit: true });
      });
      return;
    }

    const cfg = this.scalpingConfigStore.getConfig();
    const modeStatus = this.decisionValidator.getAutoModeStatus();
    await ctx.reply(
      formatScalpingConfigMessage({
        enabled: this.scalpingEnabled,
        tpUsd: cfg.tpUsd,
        slUsd: cfg.slUsd,
        updatedAtWib: cfg.updatedAtWib,
        modeStatus,
      }),
      {
        parse_mode: 'HTML',
        reply_markup: buildScalpingKeyboard(
          this.config.mt5WebTerminalUrl,
          this.scalpingEnabled,
          modeStatus.configuredMode
        ),
      }
    );
  }

  private async handleScalpAnalysis(ctx: Context): Promise<void> {
    try {
      const snap = await this.snapshotService.fetchScalpingSnapshot();
      const result = await this.scalpingValidator.validate({
        symbol: snap.spec.symbol,
        tick: snap.tick,
        m1Candles: snap.m1,
        m5Candles: snap.m5,
        m15Candles: snap.m15,
        h1Candles: snap.h1,
        h4Candles: snap.h4,
        d1Candles: snap.d1,
        equityUsd: snap.equityUsd,
        riskPercent: this.config.scalpRiskPercent,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
      });
      const modeStatus = this.decisionValidator.getAutoModeStatus();

      await ctx.reply(
        formatScalpingAnalysisMessage(
          result,
          this.scalpingEnabled,
          this.feedMonitor.getSnapshot(),
          modeStatus
        ),
        {
          parse_mode: 'HTML',
          reply_markup: buildScalpingKeyboard(
            this.config.mt5WebTerminalUrl,
            this.scalpingEnabled,
            modeStatus.configuredMode
          ),
        }
      );
    } catch (error) {
      logger.error('Gagal menjalankan /scalp', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal menjalankan analisa scalping: ${getErrorMessage(error)}`);
    }
  }

  private async handleReport(ctx: Context, rawArg: string): Promise<void> {
    const parsedMonth = parseReportMonthArg(rawArg, Date.now());
    if (!parsedMonth) {
      await ctx.reply(
        'Format bulan tidak valid. Contoh:\n• <code>/report</code> (bulan ini)\n• <code>/report desember</code>\n• <code>/report november</code>\n• <code>/report oktober</code>\n• <code>/report 2026-12</code>',
        { parse_mode: 'HTML' }
      );
      return;
    }
    await this.renderReport(ctx, { monthKey: parsedMonth, page: 1, editInPlace: false });
  }

  private async renderReport(
    ctx: Context,
    opts: { monthKey?: string; page: number; forceSync?: boolean; editInPlace: boolean }
  ): Promise<void> {
    if (!this.signalReportService) {
      await ctx.reply('⚠️ Layanan laporan sinyal belum aktif pada instance ini.');
      return;
    }
    try {
      await this.signalReportService
        .syncOpenOutcomesFromProvider({ force: opts.forceSync })
        .catch((err: unknown) => {
          logger.warn('Sinkronisasi hasil TP/SL report gagal (memakai data lokal)', {
            error: getErrorMessage(err),
          });
        });

      const monthKey = opts.monthKey ?? getCurrentWibMonthKey();
      const report = this.signalReportService.buildMonthlyReport({
        monthKey,
        page: opts.page,
      });
      const text = formatMonthlySignalReportMessage(report);
      const replyMarkup = buildReportKeyboard({
        monthKey: report.monthKey,
        page: report.page,
        totalPages: report.totalPages,
        monthOptions: report.monthOptions,
      });

      if (opts.editInPlace && ctx.callbackQuery?.message) {
        try {
          await ctx.editMessageText(text, {
            parse_mode: 'HTML',
            reply_markup: replyMarkup,
          });
          return;
        } catch (err) {
          const msg = getErrorMessage(err).toLowerCase();
          if (msg.includes('message is not modified')) {
            return;
          }
        }
      }

      await ctx.reply(text, {
        parse_mode: 'HTML',
        reply_markup: replyMarkup,
      });
    } catch (error) {
      logger.error('Gagal menampilkan /report', { error: getErrorMessage(error) });
      await ctx.reply(`⚠️ Gagal memuat laporan sinyal: ${getErrorMessage(error)}`);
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
      const spec = this.snapshotService.getBrokerSpec();
      const overview = buildMarketOverview(tick, m15, h1, h4, {
        nowMs: tick.timestampMs,
        digits: spec.digits,
        pointSize: spec.pointSize,
      });
      const session = evaluateTradingSession(tick.timestampMs);
      const vwapContext = computeIntradayVwapContext({
        m15Candles: m15,
        d1Candles: d1,
        currentPrice: tick.bid,
        nowMs: tick.timestampMs,
        digits: spec.digits,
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
      const [h4Raw, h1Raw, m15Raw, d1Raw, m5Raw, m1Raw, account] = await Promise.all([
        timeframe === 'H4'
          ? Promise.resolve(candles)
          : this.provider.getCandles('H4', 220).catch(() => []),
        timeframe === 'H1'
          ? Promise.resolve(candles)
          : this.provider.getCandles('H1', 220).catch(() => []),
        timeframe === 'M15'
          ? Promise.resolve(candles)
          : this.provider.getCandles('M15', 220).catch(() => []),
        this.provider.getCandles('D1', 60).catch(() => []),
        timeframe === 'M5'
          ? Promise.resolve(candles)
          : this.provider.getCandles('M5', 160).catch(() => []),
        timeframe === 'M1'
          ? Promise.resolve(candles)
          : timeframe === 'M5'
            ? this.provider.getCandles('M1', 120).catch(() => [])
            : Promise.resolve([]),
        this.provider.getAccountInfo().catch(() => null),
      ]);

      const closedH4 = getClosedCandlesForTimeframe(h4Raw, TIMEFRAME_MS.H4, tick.timestampMs);
      const closedH1 = getClosedCandlesForTimeframe(h1Raw, TIMEFRAME_MS.H1, tick.timestampMs);
      const closedTf = getClosedCandlesForTimeframe(candles, TIMEFRAME_MS[timeframe], tick.timestampMs);
      const tfForSr = closedTf.length > 0 ? closedTf : candles;
      const equityUsd = account && account.equity > 0 ? account.equity : this.config.defaultEquityUsd;

      const validation =
        d1Raw.length >= 20 && h4Raw.length >= 20 && h1Raw.length >= 20 && m15Raw.length >= 20
          ? await this.decisionValidator
              .validate({
                symbol: spec.symbol,
                tick,
                d1Candles: d1Raw,
                h4Candles: h4Raw,
                h1Candles: h1Raw,
                m15Candles: m15Raw,
                m5Candles: m5Raw,
                equityUsd,
                riskPercent: this.config.defaultRiskPercent,
                pointSize: spec.pointSize,
                digits: spec.digits,
                maxSpreadPoints: this.config.maxSpreadPoints,
                contractSize: spec.contractSize,
                minLot: spec.minVolume,
                maxLot: spec.maxVolume,
                lotStep: spec.volumeStep,
                nowMs: tick.timestampMs,
              })
              .catch(() => null)
          : null;

      let nearestSupport = validation?.technical.sr.nearestSupport;
      let nearestResistance = validation?.technical.sr.nearestResistance;
      if (nearestSupport === undefined && nearestResistance === undefined) {
        if (closedH4.length > 0 || closedH1.length > 0) {
          const atr =
            getLatestDefined(calculateATR(tfForSr, STRATEGY_CONFIG.indicators.atrPeriod)) ?? 2.5;
          const h4h1Sr = detectH4H1SupportResistance({
            h4Candles: closedH4,
            h1Candles: closedH1,
            referencePrice: tick.bid,
            atr14: atr,
          });
          const tfFallback =
            h4h1Sr.supports.length === 0 && h4h1Sr.resistances.length === 0
              ? detectSupportResistance(tfForSr)
              : null;
          nearestSupport = h4h1Sr.nearestSupport ?? tfFallback?.nearestSupport ?? null;
          nearestResistance = h4h1Sr.nearestResistance ?? tfFallback?.nearestResistance ?? null;
        } else {
          const tfSr = detectSupportResistance(tfForSr);
          nearestSupport = tfSr.nearestSupport;
          nearestResistance = tfSr.nearestResistance;
        }
      }

      const scalpValidation =
        (timeframe === 'M1' || timeframe === 'M5') && m5Raw.length >= 22 && m15Raw.length >= 20
          ? await this.scalpingValidator
              .validate({
                symbol: spec.symbol,
                tick,
                m1Candles: m1Raw,
                m5Candles: m5Raw,
                m15Candles: m15Raw,
                h1Candles: h1Raw,
                h4Candles: h4Raw,
                d1Candles: d1Raw,
                equityUsd,
                riskPercent: this.config.scalpRiskPercent,
                pointSize: spec.pointSize,
                digits: spec.digits,
                maxSpreadPoints: this.config.maxSpreadPoints,
                contractSize: spec.contractSize,
                minLot: spec.minVolume,
                maxLot: spec.maxVolume,
                lotStep: spec.volumeStep,
                nowMs: tick.timestampMs,
              })
              .catch(() => null)
          : null;

      const tradeLevels =
        scalpValidation && (scalpValidation.decision === 'BUY' || scalpValidation.decision === 'SELL') && scalpValidation.signal
          ? {
              side: scalpValidation.signal.side,
              entry: scalpValidation.signal.entry,
              stopLoss: scalpValidation.signal.stopLoss,
              takeProfit1: scalpValidation.signal.takeProfit1,
            }
          : validation && (validation.decision === 'BUY' || validation.decision === 'SELL') && validation.signal
            ? {
                side: validation.signal.side,
                entry: validation.signal.entry,
                stopLoss: validation.signal.stopLoss,
                takeProfit1: validation.signal.takeProfit1,
              }
            : validation && validation.decision === 'WAIT_RETEST' && validation.retestPlan
              ? {
                  side: validation.retestPlan.side,
                  entry: validation.retestPlan.idealEntry,
                  stopLoss: validation.retestPlan.stopLoss,
                  takeProfit1: validation.retestPlan.takeProfit1,
                }
              : null;
      const setupLabel =
        scalpValidation && scalpValidation.signal
          ? scalpValidation.decisionLabel
          : validation?.decisionLabel ?? tradeLevels?.side;

      const pngBuffer = await this.chartService.renderCandlestickPng({
        symbol: spec.symbol,
        timeframe,
        candles,
        h4Candles: h4Raw,
        h1Candles: h1Raw,
        nowMs: tick.timestampMs,
        digits: spec.digits,
        referencePrice: tick.bid,
        nearestSupport,
        nearestResistance,
        tradeLevels,
      });

      const digits = spec.digits;
      const stdSpread = normalizeSpreadToStandardPoints(tick.spreadPoints, spec.pointSize);
      const badge = formatFeedBadgeLine(this.feedMonitor.getSnapshot(), tick.timestampMs);
      const supText =
        nearestSupport !== null && nearestSupport !== undefined
          ? nearestSupport.toFixed(digits)
          : 'N/A';
      const resText =
        nearestResistance !== null && nearestResistance !== undefined
          ? nearestResistance.toFixed(digits)
          : 'N/A';
      const setupLine = tradeLevels
        ? `• Setup ${setupLabel}: Entry <code>${tradeLevels.entry.toFixed(digits)}</code> | SL <code>${tradeLevels.stopLoss.toFixed(digits)}</code> | TP1 <code>${tradeLevels.takeProfit1.toFixed(digits)}</code>`
        : null;
      const caption = [
        `<b>📈 Chart XAU/USD (${spec.symbol}) — ${timeframe}</b>`,
        ...(badge ? [badge] : []),
        `• Bid / Ask: <b>${tick.bid.toFixed(digits)}</b> / <b>${tick.ask.toFixed(digits)}</b> (Spread ${stdSpread} pts)`,
        `• Support / Resistance (H4/H1): <code>${supText}</code> / <code>${resText}</code>`,
        ...(setupLine ? [setupLine] : []),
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
