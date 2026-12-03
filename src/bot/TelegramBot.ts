import { Bot, Context, InlineKeyboard, InputFile } from 'grammy';
import { QuickChartService } from '../chart/QuickChartService.js';
import { AppConfig } from '../config/env.js';
import { AlertManager, TriggeredAlert } from '../engine/AlertManager.js';
import {
  createSimulated3StageDecision,
  DecisionValidationResult,
  DecisionValidator,
} from '../engine/decisionValidator.js';
import { EconomicCalendarService } from '../engine/economicCalendar.js';
import { evaluateFundamental } from '../engine/fundamentalAnalyzer.js';
import { FedStance, MacroContextStore, SafeHavenRisk } from '../engine/macroContextStore.js';
import { calculateLotSize } from '../engine/RiskCalculator.js';
import {
  buildLiveAdvisory,
  buildMarketOverview,
  LiveAdvisory,
} from '../engine/SignalEngine.js';
import { StrategyMode, StrategyModeStore } from '../engine/strategyModeStore.js';
import { SignalDispatcher, TradeSignal } from '../engine/TradeSignal.js';
import { calculateATR, detectSupportResistance, getLatestDefined } from '../indicators/technical.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { FeedHealthMonitor } from '../providers/feedHealthMonitor.js';
import { IMarketDataProvider, SymbolSpecification, Timeframe } from '../providers/IMarketDataProvider.js';
import { createDefaultXauSpecification } from '../providers/symbolResolver.js';
import { createLogger } from '../utils/logger.js';
import { formatWibTimestamp } from '../utils/time.js';
import {
  format3StageSignalNotification,
  formatAlertsList,
  formatAnalisaMessage,
  formatFeedBadgeLine,
  formatFeedStatusMessage,
  formatLiveMonitorMessage,
  formatMacroMessage,
  formatModeMessage,
  formatNewsMessage,
  formatPriceMessage,
  formatRiskMessage,
  formatSignalMessage,
  formatStartMessage,
  formatTriggeredAlertMessage,
} from './formatters.js';

const logger = createLogger('TelegramBot');

export class TelegramTradingBot {
  private readonly bot: Bot;
  private readonly config: AppConfig;
  private readonly provider: IMarketDataProvider;
  private readonly chartService: QuickChartService;
  private readonly alertManager: AlertManager;
  private readonly dispatcher: SignalDispatcher;
  private readonly decisionValidator: DecisionValidator;
  private readonly dxyProvider: DxyProvider;
  private readonly macroStore: MacroContextStore;
  private readonly calendarService: EconomicCalendarService;
  private readonly feedMonitor: FeedHealthMonitor;
  private readonly strategyModeStore: StrategyModeStore;
  private autoSignalEnabled = true;
  private liveMonitorEnabled: boolean;
  private liveMessageId: number | null = null;
  private lastLiveUpdateMs = 0;
  private lastLiveText = '';
  private rateLimitUntilMs = 0;

  constructor(params: {
    config: AppConfig;
    provider: IMarketDataProvider;
    chartService: QuickChartService;
    alertManager: AlertManager;
    dispatcher: SignalDispatcher;
    decisionValidator: DecisionValidator;
    dxyProvider: DxyProvider;
    macroStore: MacroContextStore;
    calendarService: EconomicCalendarService;
    feedMonitor: FeedHealthMonitor;
    strategyModeStore: StrategyModeStore;
  }) {
    this.config = params.config;
    this.provider = params.provider;
    this.chartService = params.chartService;
    this.alertManager = params.alertManager;
    this.dispatcher = params.dispatcher;
    this.decisionValidator = params.decisionValidator;
    this.dxyProvider = params.dxyProvider;
    this.macroStore = params.macroStore;
    this.calendarService = params.calendarService;
    this.feedMonitor = params.feedMonitor;
    this.strategyModeStore = params.strategyModeStore;
    this.liveMonitorEnabled = params.config.liveMonitorEnabled;
    this.bot = new Bot(params.config.telegramBotToken);

    this.registerSecurityMiddleware();
    this.registerCommandsAndCallbacks();
  }

  public isAutoSignalEnabled(): boolean {
    return this.autoSignalEnabled;
  }

  public isLiveMonitorEnabled(): boolean {
    return this.liveMonitorEnabled;
  }

  public async start(): Promise<void> {
    this.bot.catch((err) => {
      logger.error('Grammy unhandled error', { message: err.message });
    });

    await this.bot.api.setMyCommands([
      { command: 'start', description: 'Menu interaktif & pintasan MT5 Web' },
      { command: 'analisa', description: 'Analisa 2-Tier + Rapor 4 Syarat & Skor' },
      { command: 'mode', description: 'Mode strategi: strict | balanced' },
      { command: 'feed', description: 'Status koneksi akun Real FBS, latency & kontrak' },
      { command: 'live', description: 'Live monitor real-time + saran BUY/SELL (on|off)' },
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

    logger.info('Memulai Telegram Bot dengan mode Long Polling...');
    // bot.start runs long polling asynchronously
    void this.bot.start({
      onStart: async (botInfo) => {
        logger.info(`Telegram Bot @${botInfo.username} aktif (Long Polling)`);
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
              reply_markup: this.buildMainKeyboard(),
            }
          );
          if (this.liveMonitorEnabled) {
            await this.triggerFreshLiveMessage();
          }
        } catch (error) {
          logger.warn('Gagal mengirim pesan menu awal ke Telegram', {
            error: (error as Error).message,
          });
        }
      },
    });
  }

  public async stop(): Promise<void> {
    await this.bot.stop();
    logger.info('Telegram Bot dihentikan');
  }

  public async sendTradeSignal(signal: TradeSignal): Promise<void> {
    const spec = this.getBrokerSpec();
    const text = formatSignalMessage(signal, spec.pointSize, this.feedMonitor.getSnapshot());
    const kb = new InlineKeyboard().url(
      '🌐 Buka MT5 Web Terminal',
      this.config.mt5WebTerminalUrl
    );

    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async send3StageDecision(result: DecisionValidationResult): Promise<void> {
    const spec = this.getBrokerSpec();
    const text = format3StageSignalNotification(
      result,
      spec.pointSize,
      this.feedMonitor.getSnapshot(),
      this.config.maxSpreadPoints
    );
    const kb = new InlineKeyboard().url(
      '🌐 Buka MT5 Web Terminal',
      this.config.mt5WebTerminalUrl
    );

    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async sendFeedAlert(htmlText: string): Promise<void> {
    const kb = new InlineKeyboard()
      .text('🔌 Cek Status Feed', 'cb:feed')
      .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);

    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async sendVolatilityAlert(htmlText: string): Promise<void> {
    const kb = new InlineKeyboard().url(
      '🌐 Buka MT5 Web Terminal',
      this.config.mt5WebTerminalUrl
    );
    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, htmlText, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async sendTriggeredAlert(triggered: TriggeredAlert): Promise<void> {
    const text = formatTriggeredAlertMessage(triggered);
    const kb = new InlineKeyboard().url(
      '🌐 Buka MT5 Web Terminal',
      this.config.mt5WebTerminalUrl
    );

    await this.bot.api.sendMessage(this.config.allowedTelegramChatId, text, {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  public async syncLiveMonitor(advisory: LiveAdvisory, forceNewMessage = false): Promise<void> {
    if (!this.liveMonitorEnabled && !forceNewMessage) {
      return;
    }

    const nowMs = Date.now();
    if (!forceNewMessage) {
      if (nowMs < this.rateLimitUntilMs) {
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

    const kb = this.buildLiveKeyboard();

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
    } catch (error) {
      const msg = (error as Error).message;
      if (msg.includes('message is not modified')) {
        return;
      }
      if (msg.includes('message to edit not found')) {
        this.liveMessageId = null;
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
          reply_markup: this.buildMainKeyboard(),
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
      await this.handleAnalisa(ctx);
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
        await ctx.reply('⏸️ Live Monitor Real-Time <b>DINONAKTIFKAN</b>.', {
          parse_mode: 'HTML',
        });
        return;
      }
      if (sub === 'on' || sub === '') {
        this.liveMonitorEnabled = true;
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
      await this.handleChart(ctx, tf);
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

      const tick = await this.provider.getTick();
      const alert = this.alertManager.addAlert(targetPrice, tick.bid);
      await ctx.reply(
        `✅ Alert <b>#${alert.id}</b> dipasang di harga <b>${alert.targetPrice.toFixed(2)}</b> (${alert.direction}).\n🕒 ${alert.createdAtWib}`,
        { parse_mode: 'HTML' }
      );
    });

    this.bot.command('alerts', async (ctx) => {
      const alerts = this.alertManager.listAlerts();
      await ctx.reply(formatAlertsList(alerts), { parse_mode: 'HTML' });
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
      const parts = (ctx.match ?? '').trim().split(/\s+/).filter(Boolean);
      const equityUsd = Number(parts[0]);
      const riskPercent = parts[1] !== undefined ? Number(parts[1]) : this.config.defaultRiskPercent;

      if (!Number.isFinite(equityUsd) || equityUsd <= 0 || !Number.isFinite(riskPercent) || riskPercent <= 0) {
        await ctx.reply(
          'Format: <code>/risk &lt;modal_usd&gt; [risk_persen]</code>\nContoh: <code>/risk 1000 1</code>',
          { parse_mode: 'HTML' }
        );
        return;
      }

      const m15 = await this.provider.getCandles('M15', 80);
      const atr = getLatestDefined(calculateATR(m15, 14)) ?? 2.0;
      const slDistance = atr * 1.5;
      const spec = this.getBrokerSpec();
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
    });

    this.bot.command('signal', async (ctx) => {
      const sub = (ctx.match ?? '').trim().toLowerCase();
      if (sub === 'on') {
        this.autoSignalEnabled = true;
        await ctx.reply('🟢 Auto Signal Monitoring M15 <b>DIAKTIFKAN</b>.', {
          parse_mode: 'HTML',
        });
        return;
      }
      if (sub === 'off') {
        this.autoSignalEnabled = false;
        await ctx.reply('⚪ Auto Signal Monitoring M15 <b>DINONAKTIFKAN</b>.', {
          parse_mode: 'HTML',
        });
        return;
      }
      if (sub === 'test') {
        const tick = await this.fetchTrackedTick();
        const m15 = await this.provider.getCandles('M15', 60);
        const atr = getLatestDefined(calculateATR(m15, 14)) ?? 2.2;
        const account = await this.provider.getAccountInfo();
        const spec = this.getBrokerSpec();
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
        return;
      }

      await ctx.reply(
        `Status Auto Signal: <b>${this.autoSignalEnabled ? 'ON' : 'OFF'}</b>\nGunakan: <code>/signal on</code>, <code>/signal off</code>, atau <code>/signal test</code>`,
        { parse_mode: 'HTML' }
      );
    });

    // Safe read-only inline callbacks (NO trading execution callbacks)
    this.bot.callbackQuery('cb:feed', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Memeriksa status feed...' });
      await this.handleFeed(ctx);
    });

    this.bot.callbackQuery('cb:analisa', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Menjalankan analisa 3 tahap...' });
      await this.handleAnalisa(ctx);
    });

    this.bot.callbackQuery('cb:mode:toggle', async (ctx) => {
      const current = this.strategyModeStore.getMode();
      const next: StrategyMode = current === 'balanced' ? 'strict' : 'balanced';
      const state = this.strategyModeStore.setMode(next);
      await ctx.answerCallbackQuery({ text: `Mode diubah ke ${next.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: this.buildMainKeyboard(),
      });
    });

    this.bot.callbackQuery(/^cb:mode:(strict|balanced)$/, async (ctx) => {
      const target = ctx.match[1] as StrategyMode;
      const state = this.strategyModeStore.setMode(target);
      await ctx.answerCallbackQuery({ text: `Mode aktif: ${target.toUpperCase()}` });
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: this.buildMainKeyboard(),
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
      await this.triggerFreshLiveMessage();
    });

    this.bot.callbackQuery('cb:live:off', async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Live Monitor dimatikan' });
      this.liveMonitorEnabled = false;
      await ctx.reply('⏸️ Live Monitor Real-Time dihentikan. Kirim <code>/live on</code> untuk menyalakan lagi.', {
        parse_mode: 'HTML',
      });
    });

    this.bot.callbackQuery('cb:price', async (ctx) => {
      await ctx.answerCallbackQuery();
      await this.handlePrice(ctx);
    });

    this.bot.callbackQuery(/^cb:chart:(M15|H1|H4)$/, async (ctx) => {
      await ctx.answerCallbackQuery({ text: 'Menyiapkan chart...' });
      const tf = ctx.match[1] as Timeframe;
      await this.handleChart(ctx, tf);
    });

    this.bot.callbackQuery('cb:alerts', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(formatAlertsList(this.alertManager.listAlerts()), {
        parse_mode: 'HTML',
      });
    });

    this.bot.callbackQuery('cb:risk_help', async (ctx) => {
      await ctx.answerCallbackQuery();
      await ctx.reply(
        '🧮 Gunakan perintah:\n<code>/risk &lt;modal_usd&gt; [risk_persen]</code>\nContoh: <code>/risk 1000 1</code> (default risk 1%, Contract Size 100 oz/lot)',
        { parse_mode: 'HTML' }
      );
    });
  }

  private buildMainKeyboard(): InlineKeyboard {
    const modeLabel =
      this.strategyModeStore.getMode() === 'balanced'
        ? '⚖️ Mode: BALANCED'
        : '🔒 Mode: STRICT';

    return new InlineKeyboard()
      .text('📊 Analisa', 'cb:analisa')
      .text(modeLabel, 'cb:mode:toggle')
      .text('📡 Live', 'cb:live:on')
      .row()
      .text('🔌 Status Feed', 'cb:feed')
      .text('📅 News USD', 'cb:news')
      .text('🌍 Macro', 'cb:macro')
      .row()
      .text('📊 Cek Harga', 'cb:price')
      .text('📈 Chart M15', 'cb:chart:M15')
      .text('📈 Chart H1', 'cb:chart:H1')
      .row()
      .text('🔔 Daftar Alert', 'cb:alerts')
      .text('🧮 Hitung Lot', 'cb:risk_help')
      .row()
      .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);
  }

  private async handleMode(ctx: Context, rawArg: string): Promise<void> {
    const arg = rawArg.toLowerCase();
    if (arg === 'strict' || arg === 'balanced') {
      const state = this.strategyModeStore.setMode(arg);
      const kb = new InlineKeyboard()
        .text('📊 Jalankan /analisa', 'cb:analisa')
        .text(arg === 'balanced' ? '🔒 Pindah ke STRICT' : '⚖️ Pindah ke BALANCED', 'cb:mode:toggle');
      await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
        parse_mode: 'HTML',
        reply_markup: kb,
      });
      return;
    }

    if (arg !== '') {
      await ctx.reply('Format salah. Gunakan: <code>/mode strict</code> atau <code>/mode balanced</code>', {
        parse_mode: 'HTML',
      });
      return;
    }

    const state = this.strategyModeStore.getState();
    const kb = new InlineKeyboard()
      .text('🔒 Set STRICT', 'cb:mode:strict')
      .text('⚖️ Set BALANCED', 'cb:mode:balanced');
    await ctx.reply(formatModeMessage(state.mode, state.updatedAtWib), {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  private buildLiveKeyboard(): InlineKeyboard {
    return new InlineKeyboard()
      .text('📊 Analisa 3 Tahap', 'cb:analisa')
      .text('🔌 Feed', 'cb:feed')
      .text('📈 Chart M15', 'cb:chart:M15')
      .text('⏸️ Stop Live', 'cb:live:off')
      .row()
      .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);
  }

  private getBrokerSpec(): SymbolSpecification {
    const activeSym = this.provider.getActiveSymbol?.() ?? this.config.mt5Symbol;
    return (
      this.provider.getSymbolSpecification?.() ??
      createDefaultXauSpecification(activeSym, this.config.symbolPoint)
    );
  }

  private async fetchTrackedTick() {
    const started = Date.now();
    try {
      const tick = await this.provider.getTick();
      const spec = this.getBrokerSpec();
      this.feedMonitor.recordTick({
        timestampMs: tick.timestampMs,
        symbol: tick.symbol,
        spec,
        latencyMs: Date.now() - started,
      });
      return tick;
    } catch (error) {
      this.feedMonitor.recordFailure((error as Error).message);
      throw error;
    }
  }

  private async handleFeed(ctx: Context): Promise<void> {
    const account = await this.provider.getAccountInfo().catch(() => undefined);
    const snapshot = this.feedMonitor.getSnapshot();
    const kb = new InlineKeyboard()
      .text('🔄 Refresh Feed', 'cb:feed')
      .text('📊 Cek Harga', 'cb:price')
      .row()
      .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);

    await ctx.reply(formatFeedStatusMessage(snapshot, account), {
      parse_mode: 'HTML',
      reply_markup: kb,
    });
  }

  private async triggerFreshLiveMessage(): Promise<void> {
    try {
      const [tick, m15, h1, h4, account] = await Promise.all([
        this.fetchTrackedTick(),
        this.provider.getCandles('M15', 220),
        this.provider.getCandles('H1', 220),
        this.provider.getCandles('H4', 220),
        this.provider.getAccountInfo(),
      ]);
      const spec = this.getBrokerSpec();
      const equityUsd = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
      const advisory = buildLiveAdvisory({
        tick,
        m15Candles: m15,
        h1Candles: h1,
        h4Candles: h4,
        equityUsd,
        riskPercent: this.config.defaultRiskPercent,
        pointSize: spec.pointSize,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: spec.contractSize,
        minLot: spec.minVolume,
        maxLot: spec.maxVolume,
        lotStep: spec.volumeStep,
      });
      await this.syncLiveMonitor(advisory, true);
    } catch (error) {
      logger.error('Gagal memicu Live Monitor', { error: (error as Error).message });
    }
  }

  private async handleAnalisa(ctx: Context): Promise<void> {
    try {
      const [tick, d1, h4, h1, m15, account] = await Promise.all([
        this.fetchTrackedTick(),
        this.provider.getCandles('D1', 120),
        this.provider.getCandles('H4', 240),
        this.provider.getCandles('H1', 240),
        this.provider.getCandles('M15', 240),
        this.provider.getAccountInfo(),
      ]);

      const spec = this.getBrokerSpec();
      const equityUsd = account.equity > 0 ? account.equity : this.config.defaultEquityUsd;
      const result = await this.decisionValidator.validate({
        symbol: spec.symbol,
        tick,
        d1Candles: d1,
        h4Candles: h4,
        h1Candles: h1,
        m15Candles: m15,
        equityUsd,
        riskPercent: this.config.defaultRiskPercent,
        pointSize: spec.pointSize,
        maxSpreadPoints: this.config.maxSpreadPoints,
        contractSize: spec.contractSize,
        minLot: spec.minVolume,
        maxLot: spec.maxVolume,
        lotStep: spec.volumeStep,
      });

      const kb = new InlineKeyboard()
        .text('📈 Lihat Chart M15', 'cb:chart:M15')
        .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);

      await ctx.reply(
        formatAnalisaMessage(
          result,
          spec.pointSize,
          this.feedMonitor.getSnapshot(),
          this.config.maxSpreadPoints
        ),
        {
          parse_mode: 'HTML',
          reply_markup: kb,
        }
      );
    } catch (error) {
      logger.error('Gagal menjalankan /analisa', { error: (error as Error).message });
      await ctx.reply(`⚠️ Gagal menjalankan analisa 3 tahap: ${(error as Error).message}`);
    }
  }

  private async handleNews(ctx: Context): Promise<void> {
    try {
      const calendar = await this.calendarService.checkCalendar();
      await ctx.reply(formatNewsMessage(calendar, formatWibTimestamp(new Date())), {
        parse_mode: 'HTML',
      });
    } catch (error) {
      logger.error('Gagal mengambil kalender ekonomi', { error: (error as Error).message });
      await ctx.reply(`⚠️ Gagal membaca kalender ekonomi: ${(error as Error).message}`);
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
      const [tick, m15, h1, h4] = await Promise.all([
        this.fetchTrackedTick(),
        this.provider.getCandles('M15', 220),
        this.provider.getCandles('H1', 220),
        this.provider.getCandles('H4', 220),
      ]);

      const overview = buildMarketOverview(tick, m15, h1, h4);
      const kb = new InlineKeyboard()
        .text('📈 Lihat Chart', 'cb:chart:M15')
        .url('🌐 Buka MT5 Web Terminal', this.config.mt5WebTerminalUrl);

      await ctx.reply(
        formatPriceMessage(overview, this.feedMonitor.getSnapshot(), tick.timestampMs),
        {
          parse_mode: 'HTML',
          reply_markup: kb,
        }
      );
    } catch (error) {
      logger.error('Gagal mengambil data /price', { error: (error as Error).message });
      await ctx.reply(`⚠️ Gagal membaca harga market: ${(error as Error).message}`);
    }
  }

  private async handleChart(ctx: Context, timeframe: Timeframe): Promise<void> {
    try {
      const [tick, candles] = await Promise.all([
        this.fetchTrackedTick(),
        this.provider.getCandles(timeframe, 240),
      ]);

      const spec = this.getBrokerSpec();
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

      const kb = new InlineKeyboard().url(
        '🌐 Buka MT5 Web Terminal',
        this.config.mt5WebTerminalUrl
      );

      await ctx.replyWithPhoto(new InputFile(pngBuffer, `xauusd-${timeframe}.png`), {
        caption,
        parse_mode: 'HTML',
        reply_markup: kb,
      });
    } catch (error) {
      logger.error('Gagal generate chart', { error: (error as Error).message });
      await ctx.reply(`⚠️ Gagal membuat chart ${timeframe}: ${(error as Error).message}`);
    }
  }
}
