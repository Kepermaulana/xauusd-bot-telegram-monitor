import {
  formatFeedRecoveredAlertMessage,
  formatFeedStaleAlertMessage,
} from './bot/formatters.js';
import { TelegramTradingBot } from './bot/TelegramBot.js';
import { QuickChartService } from './chart/QuickChartService.js';
import { loadConfig } from './config/env.js';
import { STRATEGY_CONFIG } from './config/strategyConfig.js';
import { AlertManager } from './engine/AlertManager.js';
import {
  AutoSignalCheckResult,
  DecisionValidationResult,
  DecisionValidator,
} from './engine/decisionValidator.js';
import { EconomicCalendarService } from './engine/economicCalendar.js';
import { buildLiveAdvisoryFromValidation } from './engine/liveAdvisory.js';
import { MacroContextStore } from './engine/macroContextStore.js';
import { dispatchPendingPreNewsReminders } from './engine/preNewsPositioning.js';
import { SessionReminderTracker } from './engine/sessionReminder.js';
import { StrategyModeStore } from './engine/strategyModeStore.js';
import { TickMicrostructureAnalyzer } from './engine/tickMicrostructureAnalyzer.js';
import { SignalDispatcher } from './engine/TradeSignal.js';
import { ReadOnlyNoOpExecutor } from './execution/ReadOnlyNoOpExecutor.js';
import { createMarketDataProvider } from './providers/createMarketDataProvider.js';
import { DxyProvider } from './providers/dxyProvider.js';
import { FeedHealthMonitor } from './providers/feedHealthMonitor.js';
import { MarketTick } from './providers/IMarketDataProvider.js';
import { MarketSnapshotService } from './services/MarketSnapshotService.js';
import { SqliteStateStore } from './storage/SqliteStateStore.js';
import { getErrorMessage, withTimeout } from './utils/errors.js';
import { createLogger, setLogLevel } from './utils/logger.js';

const logger = createLogger('Main');

async function bootstrap(): Promise<void> {
  const config = loadConfig();
  setLogLevel(config.logLevel);

  logger.info('Memulai XAU/USD Telegram Monitor & Signal Bot', {
    botMode: config.botMode,
    provider: config.dataProvider,
    symbol: config.mt5Symbol,
  });

  const stateStore = new SqliteStateStore();
  const executor = new ReadOnlyNoOpExecutor();
  const provider = createMarketDataProvider(config);
  const chartService = new QuickChartService(config.quickChartBaseUrl);
  const alertManager = new AlertManager(stateStore);
  const dxyProvider = new DxyProvider({
    marketProvider: provider,
    dataProviderType: config.dataProvider,
    cacheTtlMs: config.dxyCacheMinutes * 60 * 1000,
  });
  const macroStore = new MacroContextStore(undefined, stateStore);
  const strategyModeStore = new StrategyModeStore(undefined, stateStore);
  const sessionReminderTracker = new SessionReminderTracker(stateStore);
  const calendarService = new EconomicCalendarService({
    feedUrl: config.economicCalendarUrl,
    preNewsStartMinutes: config.preNewsStartMinutes,
    preNewsCutoffMinutes: config.preNewsCutoffMinutes,
    blackoutMinutes: config.newsBlackoutMinutes,
  });
  const tickAnalyzer = new TickMicrostructureAnalyzer();
  const decisionValidator = new DecisionValidator({
    dxyProvider,
    macroStore,
    calendarService,
    strategyModeStore,
    stateStore,
    tickAnalyzer,
    cooldownMinutes: config.signalCooldownMinutes,
    preNewsRiskPercent: config.preNewsRiskPercent,
  });
  const dispatcher = new SignalDispatcher();
  const feedMonitor = new FeedHealthMonitor({
    providerName: config.dataProvider,
    symbol: config.mt5Symbol,
    staleSeconds: config.feedStaleSeconds,
    alertCooldownMinutes: STRATEGY_CONFIG.operations.feedAlertCooldownMinutes,
    stateStore,
  });
  const snapshotService = new MarketSnapshotService({
    config,
    provider,
    feedMonitor,
    tickAnalyzer,
  });

  const bot = new TelegramTradingBot({
    config,
    provider,
    snapshotService,
    chartService,
    alertManager,
    dispatcher,
    decisionValidator,
    dxyProvider,
    macroStore,
    calendarService,
    feedMonitor,
    strategyModeStore,
    sessionReminderTracker,
    stateStore,
  });

  dispatcher.onSignal(async (signal) => {
    const receipt = await executor.execute(signal);
    logger.debug('Executor receipt', receipt);
  });

  await provider.connect();
  feedMonitor.updateMetadata({
    symbol: provider.getActiveSymbol?.() ?? config.mt5Symbol,
    spec: provider.getSymbolSpecification?.(),
  });
  await bot.start();

  let pollingInFlight = false;
  let isShuttingDown = false;
  const pollTimeoutMs = Math.max(config.pollIntervalMs * 3, 25_000);

  const runPollingCycle = async (): Promise<void> => {
    let tick: MarketTick | null = null;
    if (provider.isHealthy()) {
      try {
        tick = await snapshotService.fetchTrackedTick();
      } catch (err) {
        logger.warn('Gagal mengambil tick live', { error: getErrorMessage(err) });
      }
    } else {
      feedMonitor.recordFailure(`Provider ${provider.name} dalam status tidak sehat / belum ada tick`);
    }

    const feedEval = feedMonitor.evaluate();
    if (feedEval.shouldSendStaleAlert) {
      await bot.sendFeedAlert(formatFeedStaleAlertMessage(feedEval));
      logger.warn('Notifikasi feed stale terkirim ke Telegram', {
        source: feedEval.source,
        symbol: feedEval.symbol,
        ageSeconds: feedEval.ageSeconds,
      });
    } else if (feedEval.shouldSendRecoveredAlert) {
      await bot.sendFeedAlert(formatFeedRecoveredAlertMessage(feedEval));
      logger.info('Notifikasi feed recovered terkirim ke Telegram', {
        source: feedEval.source,
        symbol: feedEval.symbol,
      });
    }

    const pendingSessionReminder = sessionReminderTracker.checkPendingReminder(Date.now(), {
      enabled: bot.isSessionRemindersEnabled(),
    });
    if (pendingSessionReminder) {
      try {
        await bot.sendSessionReminder(pendingSessionReminder, tick ?? undefined);
        sessionReminderTracker.markSent(
          pendingSessionReminder.window.id,
          pendingSessionReminder.dateKey
        );
        logger.info('Pengingat sesi trading terkirim ke Telegram', {
          sessionId: pendingSessionReminder.window.id,
          window: pendingSessionReminder.window.windowLabel,
          dateKey: pendingSessionReminder.dateKey,
        });
      } catch (err) {
        logger.warn('Gagal mengirim pengingat sesi trading', { error: getErrorMessage(err) });
      }
    }

    try {
      const dispatchedReminders = await dispatchPendingPreNewsReminders({
        stateStore,
        tick: tick ?? undefined,
        sendReminder: (group) => bot.sendPreNewsBreakEvenReminder(group),
      });
      for (const group of dispatchedReminders) {
        logger.info('Pengingat proteksi Pre-News (SL+ / Break-Even) terkirim ke Telegram', {
          eventTitle: group.eventTitle,
          signalCount: group.signals.length,
        });
      }
    } catch (err) {
      logger.warn('Gagal mengirim pengingat proteksi Pre-News (SL+ / Break-Even)', {
        error: getErrorMessage(err),
      });
    }

    if (!tick) {
      return;
    }

    const triggeredAlerts = alertManager.evaluateTick(tick);
    for (const item of triggeredAlerts) {
      await bot.sendTriggeredAlert(item);
    }

    if (!bot.isLiveMonitorEnabled() && !bot.isAutoSignalEnabled()) {
      return;
    }

    const snap = await snapshotService.fetchFullAnalysisSnapshot(tick);
    const shouldRunAutoSignal = bot.isAutoSignalEnabled() && !feedEval.signalBlocked;

    let sharedValidation: DecisionValidationResult | null = null;
    let autoCheck: AutoSignalCheckResult | null = null;

    if (shouldRunAutoSignal) {
      autoCheck = await decisionValidator.evaluateForAutoSignal({
        symbol: snap.spec.symbol,
        tick: snap.tick,
        d1Candles: snap.d1,
        h4Candles: snap.h4,
        h1Candles: snap.h1,
        m15Candles: snap.m15,
        m5Candles: snap.m5,
        equityUsd: snap.equityUsd,
        riskPercent: config.defaultRiskPercent,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
        maxSpreadPoints: config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
      });
      sharedValidation = autoCheck.validation;
    } else if (bot.isAutoSignalEnabled() && feedEval.signalBlocked) {
      logger.debug('Auto signal diblokir oleh FeedHealthMonitor', {
        status: feedEval.status,
        reason: feedEval.blockReason,
      });
    }

    if (bot.isLiveMonitorEnabled()) {
      const liveValidation =
        sharedValidation ??
        (await decisionValidator.validate({
          symbol: snap.spec.symbol,
          tick: snap.tick,
          d1Candles: snap.d1,
          h4Candles: snap.h4,
          h1Candles: snap.h1,
          m15Candles: snap.m15,
          m5Candles: snap.m5,
          equityUsd: snap.equityUsd,
          riskPercent: config.defaultRiskPercent,
          pointSize: snap.spec.pointSize,
          digits: snap.spec.digits,
          maxSpreadPoints: config.maxSpreadPoints,
          contractSize: snap.spec.contractSize,
          minLot: snap.spec.minVolume,
          maxLot: snap.spec.maxVolume,
          lotStep: snap.spec.volumeStep,
        }));
      const advisory = buildLiveAdvisoryFromValidation(liveValidation, {
        m15Candles: snap.m15,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
      });
      await bot.syncLiveMonitor(advisory);
    }

    if (!autoCheck) {
      return;
    }

    if (autoCheck.blackoutAlertMessage) {
      await bot.sendVolatilityAlert(autoCheck.blackoutAlertMessage);
    }

    if (autoCheck.overextendedAlertMessage) {
      await bot.sendVolatilityAlert(autoCheck.overextendedAlertMessage);
    }

    if (autoCheck.retestAlertMessage && strategyModeStore.getMode() === 'balanced') {
      await bot.sendVolatilityAlert(autoCheck.retestAlertMessage);
    }

    if (autoCheck.emittedSignal) {
      dispatcher.emitSignal(autoCheck.emittedSignal);
      await bot.send3StageDecision(autoCheck.validation);
      logger.info('Sinyal 3-Tahap terkirim ke Telegram', {
        symbol: autoCheck.emittedSignal.symbol,
        side: autoCheck.emittedSignal.side,
        entry: autoCheck.emittedSignal.entry,
        rrr: autoCheck.emittedSignal.rrr,
      });
    } else if (autoCheck.suppressedReason) {
      logger.debug('3-Stage validator hold', { reason: autoCheck.suppressedReason });
    }
  };

  const pollTimer = setInterval(() => {
    if (pollingInFlight || isShuttingDown) {
      return;
    }
    pollingInFlight = true;

    void (async () => {
      try {
        await withTimeout(runPollingCycle(), pollTimeoutMs, 'Polling cycle');
      } catch (error) {
        logger.warn('Polling cycle error', { error: getErrorMessage(error) });
      } finally {
        pollingInFlight = false;
      }
    })();
  }, config.pollIntervalMs);

  const waitForPollingDrain = async (maxWaitMs = 5000): Promise<void> => {
    const deadline = Date.now() + maxWaitMs;
    while (pollingInFlight && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  const shutdown = async (sig: string, exitCode = 0) => {
    if (isShuttingDown) {
      return;
    }
    isShuttingDown = true;
    logger.info(`Menerima ${sig}, mematikan layanan dengan aman...`);
    clearInterval(pollTimer);
    await waitForPollingDrain(5000);
    await bot.stop().catch((err: unknown) => {
      logger.warn('Error saat menghentikan Telegram bot', { error: getErrorMessage(err) });
    });
    dispatcher.removeAllListeners();
    await provider.disconnect().catch((err: unknown) => {
      logger.warn('Error saat menutup koneksi provider', { error: getErrorMessage(err) });
    });
    try {
      stateStore.close();
    } catch (err) {
      logger.warn('Error saat menutup SQLite state store', { error: getErrorMessage(err) });
    }
    process.exit(exitCode);
  };

  process.on('unhandledRejection', (reason: unknown) => {
    logger.error('Unhandled Promise Rejection', {
      error: getErrorMessage(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  process.on('uncaughtException', (error: Error) => {
    logger.error('Uncaught Exception — memicu shutdown aman', {
      error: error.message,
      stack: error.stack,
    });
    void shutdown('uncaughtException', 1);
  });

  process.once('SIGINT', () => void shutdown('SIGINT', 0));
  process.once('SIGTERM', () => void shutdown('SIGTERM', 0));
}

bootstrap().catch((error: unknown) => {
  logger.error('Startup gagal', { error: getErrorMessage(error) });
  process.exit(1);
});
