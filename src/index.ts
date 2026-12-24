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
import { buildLiveAdvisoryFromValidation, LiveAdvisory } from './engine/liveAdvisory.js';
import { MacroContextStore } from './engine/macroContextStore.js';
import { dispatchPendingPreNewsReminders } from './engine/preNewsPositioning.js';
import { SessionReminderTracker } from './engine/sessionReminder.js';
import { ScalpingConfigStore } from './engine/scalpingConfigStore.js';
import { ScalpingValidator } from './engine/scalpingEngine.js';
import { SignalReportService } from './engine/signalReport.js';
import { StrategyModeStore } from './engine/strategyModeStore.js';
import { TickMicrostructureAnalyzer } from './engine/tickMicrostructureAnalyzer.js';
import { SignalDispatcher } from './engine/TradeSignal.js';
import { ReadOnlyNoOpExecutor } from './execution/ReadOnlyNoOpExecutor.js';
import { createMarketDataProvider } from './providers/createMarketDataProvider.js';
import { DxyProvider } from './providers/dxyProvider.js';
import { FeedHealthMonitor, isGoldMarketClosedWib } from './providers/feedHealthMonitor.js';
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
  const provider = createMarketDataProvider(config, stateStore);
  const chartService = new QuickChartService(config.quickChartBaseUrl);
  const alertManager = new AlertManager(stateStore);
  const dxyProvider = new DxyProvider({
    marketProvider: provider,
    dataProviderType: config.dataProvider,
    cacheTtlMs: config.dxyCacheMinutes * 60 * 1000,
  });
  const macroStore = new MacroContextStore(undefined, stateStore);
  const strategyModeStore = new StrategyModeStore(undefined, stateStore);
  const scalpingConfigStore = new ScalpingConfigStore({
    stateStore,
    defaultTpUsd: config.scalpTpUsd,
    defaultSlUsd: config.scalpSlUsd,
    migrateFromDisk: true,
  });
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
  const scalpingValidator = new ScalpingValidator({
    dxyProvider,
    macroStore,
    calendarService,
    scalpingConfigStore,
    stateStore,
    tickAnalyzer,
    cooldownMinutes: config.scalpCooldownMinutes,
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
  const signalReportService = new SignalReportService({
    stateStore,
    provider,
  });
  signalReportService.backfillFromLogFile();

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
    scalpingConfigStore,
    scalpingValidator,
    sessionReminderTracker,
    signalReportService,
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
  void signalReportService
    .syncOpenOutcomesFromProvider({ force: true })
    .catch((err: unknown) => {
      logger.warn('Sinkronisasi awal outcome laporan gagal', {
        error: getErrorMessage(err),
      });
    });
  await bot.start();

  let pollingInFlight = false;
  let liveSyncInFlight = false;
  let isShuttingDown = false;
  let lastPreNewsFailureAtMs = 0;
  const pollTimeoutMs = Math.max(config.pollIntervalMs * 3, 25_000);

  const dispatchLiveMonitorNonBlocking = (advisory: LiveAdvisory | null): void => {
    if (!advisory || liveSyncInFlight || isShuttingDown) {
      return;
    }
    liveSyncInFlight = true;
    void bot
      .syncLiveMonitor(advisory)
      .catch((err: unknown) => {
        logger.warn('Gagal menyinkronkan Live Monitor di background', {
          error: getErrorMessage(err),
        });
      })
      .finally(() => {
        liveSyncInFlight = false;
      });
  };

  const runPollingCycle = async (): Promise<void> => {
    if (provider.onMarketScheduleCheck) {
      await provider.onMarketScheduleCheck(Date.now());
    }

    const marketClosed = isGoldMarketClosedWib();
    let tick: MarketTick | null = null;
    if (marketClosed) {
      // Skip tick/candle polling during weekend closure to conserve provider resource quotas
    } else {
      let healthy = provider.isHealthy();
      if (!healthy && provider.reconnectIfNeeded) {
        healthy = await provider.reconnectIfNeeded().catch((err) => {
          logger.warn('Auto-reconnect provider gagal', {
            provider: provider.name,
            error: getErrorMessage(err),
          });
          return false;
        });
      }

      if (healthy) {
        try {
          tick = await snapshotService.fetchTrackedTick();
        } catch (err) {
          logger.warn('Gagal mengambil tick live', { error: getErrorMessage(err) });
        }
      } else {
        feedMonitor.recordFailure(`Provider ${provider.name} dalam status tidak sehat / belum ada tick`);
      }
    }

    const feedEval = feedMonitor.evaluate();
    if (feedEval.shouldSendStaleAlert) {
      try {
        await bot.sendFeedAlert(formatFeedStaleAlertMessage(feedEval));
        logger.warn('Notifikasi feed stale terkirim ke Telegram', {
          source: feedEval.source,
          symbol: feedEval.symbol,
          ageSeconds: feedEval.ageSeconds,
        });
      } catch (err) {
        logger.warn('Gagal mengirim notifikasi feed stale', { error: getErrorMessage(err) });
      }
    } else if (feedEval.shouldSendRecoveredAlert) {
      try {
        await bot.sendFeedAlert(formatFeedRecoveredAlertMessage(feedEval));
        logger.info('Notifikasi feed recovered terkirim ke Telegram', {
          source: feedEval.source,
          symbol: feedEval.symbol,
        });
      } catch (err) {
        logger.warn('Gagal mengirim notifikasi feed recovered', { error: getErrorMessage(err) });
      }
    }

    const pendingSessionReminder = sessionReminderTracker.beginDelivery(Date.now(), {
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
        sessionReminderTracker.markDeliveryFailed(
          pendingSessionReminder.window.id,
          pendingSessionReminder.dateKey
        );
        logger.warn('Gagal mengirim pengingat sesi trading', { error: getErrorMessage(err) });
      }
    }

    if (Date.now() - lastPreNewsFailureAtMs >= 60_000) {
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
        lastPreNewsFailureAtMs = Date.now();
        logger.warn('Gagal mengirim pengingat proteksi Pre-News (SL+ / Break-Even)', {
          error: getErrorMessage(err),
        });
      }
    }

    if (!tick) {
      return;
    }

    const triggeredAlerts = alertManager.evaluateTick(tick);
    signalReportService.evaluateOpenSignalsWithTick(tick);
    const beAlerts = signalReportService.findScalpBreakEvenAlerts(tick);
    for (const beAlert of beAlerts) {
      try {
        await bot.sendScalpBreakEvenReminder(beAlert);
        signalReportService.markBreakEvenReminded(beAlert.signalId);
        logger.info('Pengingat Break-Even (SL+) scalping terkirim ke Telegram', {
          signalId: beAlert.signalId,
          side: beAlert.side,
          entry: beAlert.entryPrice,
          current: beAlert.currentPrice,
          progressPercent: beAlert.progressPercent,
        });
      } catch (err) {
        logger.warn('Gagal mengirim pengingat Break-Even (SL+) scalping', {
          signalId: beAlert.signalId,
          error: getErrorMessage(err),
        });
      }
    }
    for (const item of triggeredAlerts) {
      try {
        await bot.sendTriggeredAlert(item);
      } catch (err) {
        logger.warn('Gagal mengirim notifikasi price alert ke Telegram', {
          alertId: item.alert.id,
          error: getErrorMessage(err),
        });
      }
    }

    if (!bot.isLiveMonitorEnabled() && !bot.isAutoSignalEnabled() && !bot.isScalpingEnabled()) {
      return;
    }

    const snap = await snapshotService.fetchFullAnalysisSnapshot(tick);
    const shouldRunAutoSignal = bot.isAutoSignalEnabled() && !feedEval.signalBlocked;
    const shouldRunAutoScalp = bot.isScalpingEnabled() && !feedEval.signalBlocked;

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

    let cycleContextValidation: DecisionValidationResult | null = sharedValidation;
    let liveAdvisory: LiveAdvisory | null = null;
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
      cycleContextValidation = liveValidation;
      liveAdvisory = buildLiveAdvisoryFromValidation(liveValidation, {
        m15Candles: snap.m15,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
      });
    }

    if (shouldRunAutoScalp && snap.m5.length >= 22) {
      const baseScalpInput = {
        symbol: snap.spec.symbol,
        tick: snap.tick,
        m5Candles: snap.m5,
        m15Candles: snap.m15,
        h1Candles: snap.h1,
        h4Candles: snap.h4,
        d1Candles: snap.d1,
        equityUsd: snap.equityUsd,
        riskPercent: config.scalpRiskPercent,
        pointSize: snap.spec.pointSize,
        digits: snap.spec.digits,
        maxSpreadPoints: config.maxSpreadPoints,
        contractSize: snap.spec.contractSize,
        minLot: snap.spec.minVolume,
        maxLot: snap.spec.maxVolume,
        lotStep: snap.spec.volumeStep,
        calendar: cycleContextValidation?.calendar,
        fundamental: cycleContextValidation?.fundamental,
        tickMicrostructure: cycleContextValidation?.tickMicrostructure,
      };

      let m1Candles =
        config.dataProvider !== 'metaapi'
          ? await provider.getCandles('M1', 120).catch(() => [])
          : undefined;

      if (config.dataProvider === 'metaapi') {
        const preCheck = await scalpingValidator.validate(baseScalpInput);
        if (preCheck.signal) {
          m1Candles = await provider.getCandles('M1', 120).catch(() => []);
        }
      }

      const scalpCheck =
        config.dataProvider === 'metaapi' && m1Candles === undefined
          ? null
          : await scalpingValidator.evaluateForAutoSignal(
              {
                ...baseScalpInput,
                m1Candles,
              },
              { commitOnMatch: false }
            );

      if (scalpCheck?.emittedSignal) {
        const signalAgeMs = Date.now() - scalpCheck.validation.tick.timestampMs;
        if (signalAgeMs > 45_000) {
          logger.warn('Sinyal Scalping dibatalkan sebelum kirim karena tick sudah basi', {
            ageSec: Math.round(signalAgeMs / 1000),
            side: scalpCheck.emittedSignal.side,
            entry: scalpCheck.emittedSignal.entry,
          });
        } else {
          try {
            const emittedAtMs = Date.now();
            await bot.sendScalpingSignal(scalpCheck.validation);
            scalpingValidator.commitEmittedSignal(scalpCheck.validation, emittedAtMs);
            signalReportService.recordEmittedSignal({
              source: 'SCALPING',
              signal: scalpCheck.emittedSignal,
              bid: scalpCheck.validation.tick.bid,
              ask: scalpCheck.validation.tick.ask,
              spreadPoints: scalpCheck.validation.spreadPoints,
              score: scalpCheck.validation.confidenceScore.total,
              emittedAtMs,
            });
            dispatcher.emitSignal(scalpCheck.emittedSignal);
            logger.info('Sinyal Scalping terkirim ke Telegram', {
              symbol: scalpCheck.emittedSignal.symbol,
              side: scalpCheck.emittedSignal.side,
              entry: scalpCheck.emittedSignal.entry,
              takeProfit: scalpCheck.emittedSignal.takeProfit1,
              stopLoss: scalpCheck.emittedSignal.stopLoss,
              score: scalpCheck.validation.confidenceScore.total,
            });
          } catch (err) {
            logger.warn('Gagal mengirim sinyal scalping ke Telegram', {
              error: getErrorMessage(err),
            });
          }
        }
      } else if (scalpCheck?.suppressedReason) {
        logger.debug('Scalping validator hold', { reason: scalpCheck.suppressedReason });
      }
    }

    if (autoCheck) {
      const sendVolatilitySafe = async (msg: string): Promise<void> => {
        try {
          await bot.sendVolatilityAlert(msg);
        } catch (err) {
          logger.warn('Gagal mengirim alert volatilitas/retest ke Telegram', {
            error: getErrorMessage(err),
          });
        }
      };

      if (autoCheck.blackoutAlertMessage) {
        await sendVolatilitySafe(autoCheck.blackoutAlertMessage);
      }

      if (autoCheck.overextendedAlertMessage) {
        await sendVolatilitySafe(autoCheck.overextendedAlertMessage);
      }

      if (autoCheck.modeTransitionMessage) {
        await sendVolatilitySafe(autoCheck.modeTransitionMessage);
      }

      if (
        autoCheck.retestAlertMessage &&
        (autoCheck.validation.effectiveStrategyMode ?? strategyModeStore.getMode()) === 'balanced'
      ) {
        await sendVolatilitySafe(autoCheck.retestAlertMessage);
      }

      if (autoCheck.emittedSignal) {
        dispatcher.emitSignal(autoCheck.emittedSignal);
        try {
          const emittedAtMs = Date.now();
          await bot.send3StageDecision(autoCheck.validation);
          signalReportService.recordEmittedSignal({
            source: '3_STAGE',
            signal: autoCheck.emittedSignal,
            bid: autoCheck.validation.tick.bid,
            ask: autoCheck.validation.tick.ask,
            spreadPoints: autoCheck.validation.tick.spreadPoints,
            score: autoCheck.validation.confluenceScore.total,
            emittedAtMs,
          });
          logger.info('Sinyal 3-Tahap terkirim ke Telegram', {
            symbol: autoCheck.emittedSignal.symbol,
            side: autoCheck.emittedSignal.side,
            entry: autoCheck.emittedSignal.entry,
            rrr: autoCheck.emittedSignal.rrr,
          });
        } catch (err) {
          logger.warn('Gagal mengirim sinyal 3-Tahap ke Telegram', {
            error: getErrorMessage(err),
          });
        }
      } else if (autoCheck.suppressedReason) {
        logger.debug('3-Stage validator hold', { reason: autoCheck.suppressedReason });
      }
    }

    // Sync Live Monitor non-blocking after priority signal checks so slow Telegram edits never delay signals
    dispatchLiveMonitorNonBlocking(liveAdvisory);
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
    while ((pollingInFlight || liveSyncInFlight) && Date.now() < deadline) {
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
