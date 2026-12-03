import {
  formatFeedRecoveredAlertMessage,
  formatFeedStaleAlertMessage,
} from './bot/formatters.js';
import { TelegramTradingBot } from './bot/TelegramBot.js';
import { QuickChartService } from './chart/QuickChartService.js';
import { loadConfig } from './config/env.js';
import { AlertManager } from './engine/AlertManager.js';
import { DecisionValidator } from './engine/decisionValidator.js';
import { EconomicCalendarService } from './engine/economicCalendar.js';
import { MacroContextStore } from './engine/macroContextStore.js';
import { buildLiveAdvisory } from './engine/SignalEngine.js';
import { StrategyModeStore } from './engine/strategyModeStore.js';
import { SignalDispatcher } from './engine/TradeSignal.js';
import { ReadOnlyNoOpExecutor } from './execution/ReadOnlyNoOpExecutor.js';
import { createMarketDataProvider } from './providers/createMarketDataProvider.js';
import { DxyProvider } from './providers/dxyProvider.js';
import { FeedHealthMonitor } from './providers/feedHealthMonitor.js';
import { MarketTick } from './providers/IMarketDataProvider.js';
import { createDefaultXauSpecification } from './providers/symbolResolver.js';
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

  const executor = new ReadOnlyNoOpExecutor();
  const provider = createMarketDataProvider(config);
  const chartService = new QuickChartService(config.quickChartBaseUrl);
  const alertManager = new AlertManager();
  const dxyProvider = new DxyProvider({
    marketProvider: provider,
    dataProviderType: config.dataProvider,
    cacheTtlMs: config.dxyCacheMinutes * 60 * 1000,
  });
  const macroStore = new MacroContextStore();
  const strategyModeStore = new StrategyModeStore();
  const calendarService = new EconomicCalendarService({
    feedUrl: config.economicCalendarUrl,
    blackoutMinutes: config.newsBlackoutMinutes,
  });
  const decisionValidator = new DecisionValidator({
    dxyProvider,
    macroStore,
    calendarService,
    strategyModeStore,
    cooldownMinutes: config.signalCooldownMinutes,
  });
  const dispatcher = new SignalDispatcher();
  const feedMonitor = new FeedHealthMonitor({
    providerName: config.dataProvider,
    symbol: config.mt5Symbol,
    staleSeconds: config.feedStaleSeconds,
    alertCooldownMinutes: 15,
  });

  const bot = new TelegramTradingBot({
    config,
    provider,
    chartService,
    alertManager,
    dispatcher,
    decisionValidator,
    dxyProvider,
    macroStore,
    calendarService,
    feedMonitor,
    strategyModeStore,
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
  const pollTimer = setInterval(() => {
    if (pollingInFlight) {
      return;
    }
    pollingInFlight = true;

    void (async () => {
      try {
        let tick: MarketTick | null = null;
        if (provider.isHealthy()) {
          const startedAt = Date.now();
          try {
            tick = await provider.getTick();
            feedMonitor.recordTick({
              timestampMs: tick.timestampMs,
              symbol: tick.symbol,
              spec: provider.getSymbolSpecification?.(),
              latencyMs: Date.now() - startedAt,
            });
          } catch (err) {
            feedMonitor.recordFailure((err as Error).message);
            logger.warn('Gagal mengambil tick live', { error: (err as Error).message });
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

        const [d1, h4, h1, m15, account] = await Promise.all([
          provider.getCandles('D1', 120),
          provider.getCandles('H4', 240),
          provider.getCandles('H1', 240),
          provider.getCandles('M15', 240),
          provider.getAccountInfo(),
        ]);

        const spec =
          provider.getSymbolSpecification?.() ??
          createDefaultXauSpecification(
            provider.getActiveSymbol?.() ?? config.mt5Symbol,
            config.symbolPoint
          );
        const equityUsd = account.equity > 0 ? account.equity : config.defaultEquityUsd;

        if (bot.isLiveMonitorEnabled()) {
          const advisory = buildLiveAdvisory({
            tick,
            m15Candles: m15,
            h1Candles: h1,
            h4Candles: h4,
            equityUsd,
            riskPercent: config.defaultRiskPercent,
            pointSize: spec.pointSize,
            maxSpreadPoints: config.maxSpreadPoints,
            contractSize: spec.contractSize,
            minLot: spec.minVolume,
            maxLot: spec.maxVolume,
            lotStep: spec.volumeStep,
          });
          await bot.syncLiveMonitor(advisory);
        }

        if (!bot.isAutoSignalEnabled()) {
          return;
        }

        if (feedEval.signalBlocked) {
          logger.debug('Auto signal diblokir oleh FeedHealthMonitor', {
            status: feedEval.status,
            reason: feedEval.blockReason,
          });
          return;
        }

        const autoCheck = await decisionValidator.evaluateForAutoSignal({
          symbol: spec.symbol,
          tick,
          d1Candles: d1,
          h4Candles: h4,
          h1Candles: h1,
          m15Candles: m15,
          equityUsd,
          riskPercent: config.defaultRiskPercent,
          pointSize: spec.pointSize,
          maxSpreadPoints: config.maxSpreadPoints,
          contractSize: spec.contractSize,
          minLot: spec.minVolume,
          maxLot: spec.maxVolume,
          lotStep: spec.volumeStep,
        });

        if (autoCheck.blackoutAlertMessage) {
          await bot.sendVolatilityAlert(autoCheck.blackoutAlertMessage);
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
      } catch (error) {
        logger.warn('Polling cycle error', { error: (error as Error).message });
      } finally {
        pollingInFlight = false;
      }
    })();
  }, config.pollIntervalMs);

  const shutdown = async (sig: string) => {
    logger.info(`Menerima ${sig}, mematikan layanan dengan aman...`);
    clearInterval(pollTimer);
    await bot.stop();
    await provider.disconnect();
    process.exit(0);
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

bootstrap().catch((error: unknown) => {
  logger.error('Startup gagal', { error: (error as Error).message });
  process.exit(1);
});
