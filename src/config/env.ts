import 'dotenv/config';
import { z } from 'zod';
import { STRATEGY_CONFIG } from './strategyConfig.js';

export type DataProviderType = 'mock' | 'metaapi' | 'mt5_bridge';
export type TelegramTransportType = 'polling' | 'webhook';

export interface AppConfig {
  botMode: 'READ_ONLY';
  dataProvider: DataProviderType;
  telegramBotToken: string;
  allowedTelegramChatId: string;
  telegramTransport: TelegramTransportType;
  webhookHost: string;
  webhookPort: number;
  webhookPath: string;
  webhookSecretToken?: string;
  mt5WebTerminalUrl: string;
  mt5Symbol: string;
  symbolPoint: number;
  defaultEquityUsd: number;
  defaultRiskPercent: number;
  maxSpreadPoints: number;
  signalCooldownMinutes: number;
  pollIntervalMs: number;
  liveMonitorEnabled: boolean;
  liveUpdateIntervalMs: number;
  sessionRemindersEnabled: boolean;
  feedStaleSeconds: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  metaApiToken?: string;
  metaApiAccountId?: string;
  bridgeHost: string;
  bridgePort: number;
  bridgeApiKey?: string;
  quickChartBaseUrl: string;
  newsBlackoutMinutes: number;
  preNewsStartMinutes: number;
  preNewsCutoffMinutes: number;
  preNewsRiskPercent: number;
  dxyCacheMinutes: number;
  economicCalendarUrl: string;
}

const envSchema = z.object({
  BOT_MODE: z.string().default('READ_ONLY'),
  DATA_PROVIDER: z.enum(['mock', 'metaapi', 'mt5_bridge']).default('mock'),
  TELEGRAM_BOT_TOKEN: z.string().min(1, 'TELEGRAM_BOT_TOKEN wajib diisi'),
  ALLOWED_TELEGRAM_CHAT_ID: z.string().min(1, 'ALLOWED_TELEGRAM_CHAT_ID wajib diisi'),
  TELEGRAM_TRANSPORT: z.enum(['polling', 'webhook']).default('polling'),
  WEBHOOK_HOST: z.string().default('127.0.0.1'),
  WEBHOOK_PORT: z.coerce.number().int().min(1).max(65535).default(8443),
  WEBHOOK_PATH: z.string().min(1).default('/telegram/webhook'),
  WEBHOOK_SECRET_TOKEN: z.string().optional(),
  MT5_WEB_TERMINAL_URL: z
    .string()
    .url()
    .default('https://web.metatrader.app/terminal'),
  MT5_SYMBOL: z.string().min(1).default('XAUUSD'),
  SYMBOL_POINT: z.coerce.number().positive().default(0.01),
  DEFAULT_EQUITY_USD: z.coerce.number().positive().default(1000),
  DEFAULT_RISK_PERCENT: z.coerce.number().positive().max(10).default(1.0),
  MAX_SPREAD_POINTS: z.coerce.number().nonnegative().default(45),
  SIGNAL_COOLDOWN_MINUTES: z.coerce.number().nonnegative().default(30),
  POLL_INTERVAL_MS: z.coerce.number().int().min(1000).default(5000),
  LIVE_MONITOR_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  LIVE_UPDATE_INTERVAL_MS: z.coerce.number().int().min(3000).default(5000),
  SESSION_REMINDERS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
  FEED_STALE_SECONDS: z.coerce.number().int().min(10).max(3600).default(60),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  METAAPI_TOKEN: z.string().optional(),
  METAAPI_ACCOUNT_ID: z.string().optional(),
  BRIDGE_HOST: z.string().default('127.0.0.1'),
  BRIDGE_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  BRIDGE_API_KEY: z.string().optional(),
  QUICKCHART_BASE_URL: z.string().url().default('https://quickchart.io/chart'),
  NEWS_BLACKOUT_MINUTES: z.coerce.number().int().min(5).max(120).default(30),
  PRE_NEWS_START_MINUTES: z.coerce
    .number()
    .int()
    .min(60)
    .max(360)
    .default(STRATEGY_CONFIG.newsGuard.preNewsStartMinutes),
  PRE_NEWS_CUTOFF_MINUTES: z.coerce
    .number()
    .int()
    .min(15)
    .max(180)
    .default(STRATEGY_CONFIG.newsGuard.preNewsCutoffMinutes),
  PRE_NEWS_RISK_PERCENT: z.coerce
    .number()
    .positive()
    .max(5)
    .default(STRATEGY_CONFIG.newsGuard.preNewsRiskPercent),
  DXY_CACHE_MINUTES: z.coerce.number().int().min(1).max(120).default(15),
  ECONOMIC_CALENDAR_URL: z
    .string()
    .url()
    .default('https://nfs.faireconomy.media/ff_calendar_thisweek.json'),
});

/**
 * Validates and loads runtime configuration.
 * Fails fast if BOT_MODE is anything other than READ_ONLY in v1.
 */
export function loadConfig(rawEnv: NodeJS.ProcessEnv = process.env): AppConfig {
  const botModeRaw = (rawEnv.BOT_MODE ?? 'READ_ONLY').trim();
  if (botModeRaw !== 'READ_ONLY') {
    throw new Error(
      `FATAL SECURITY VIOLATION: BOT_MODE="${botModeRaw}" tidak diizinkan pada v1. Hanya BOT_MODE=READ_ONLY yang didukung.`
    );
  }

  const parsed = envSchema.parse(rawEnv);

  if (parsed.DATA_PROVIDER === 'metaapi') {
    if (!parsed.METAAPI_TOKEN || !parsed.METAAPI_ACCOUNT_ID) {
      throw new Error(
        'DATA_PROVIDER=metaapi membutuhkan METAAPI_TOKEN dan METAAPI_ACCOUNT_ID (gunakan Investor Password pada akun MetaApi).'
      );
    }
  }

  if (parsed.DATA_PROVIDER === 'mt5_bridge') {
    if (!parsed.BRIDGE_API_KEY || parsed.BRIDGE_API_KEY.length < 8) {
      throw new Error(
        'DATA_PROVIDER=mt5_bridge membutuhkan BRIDGE_API_KEY minimal 8 karakter.'
      );
    }
  }

  if (parsed.TELEGRAM_TRANSPORT === 'webhook') {
    if (!parsed.WEBHOOK_SECRET_TOKEN || parsed.WEBHOOK_SECRET_TOKEN.length < 8) {
      throw new Error(
        'TELEGRAM_TRANSPORT=webhook membutuhkan WEBHOOK_SECRET_TOKEN minimal 8 karakter.'
      );
    }
  }

  const webhookPath = parsed.WEBHOOK_PATH.startsWith('/')
    ? parsed.WEBHOOK_PATH
    : `/${parsed.WEBHOOK_PATH}`;

  return {
    botMode: 'READ_ONLY',
    dataProvider: parsed.DATA_PROVIDER,
    telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
    allowedTelegramChatId: parsed.ALLOWED_TELEGRAM_CHAT_ID.trim(),
    telegramTransport: parsed.TELEGRAM_TRANSPORT,
    webhookHost: parsed.WEBHOOK_HOST,
    webhookPort: parsed.WEBHOOK_PORT,
    webhookPath,
    webhookSecretToken: parsed.WEBHOOK_SECRET_TOKEN,
    mt5WebTerminalUrl: parsed.MT5_WEB_TERMINAL_URL,
    mt5Symbol: parsed.MT5_SYMBOL,
    symbolPoint: parsed.SYMBOL_POINT,
    defaultEquityUsd: parsed.DEFAULT_EQUITY_USD,
    defaultRiskPercent: parsed.DEFAULT_RISK_PERCENT,
    maxSpreadPoints: parsed.MAX_SPREAD_POINTS,
    signalCooldownMinutes: parsed.SIGNAL_COOLDOWN_MINUTES,
    pollIntervalMs: parsed.POLL_INTERVAL_MS,
    liveMonitorEnabled: parsed.LIVE_MONITOR_ENABLED,
    liveUpdateIntervalMs: parsed.LIVE_UPDATE_INTERVAL_MS,
    sessionRemindersEnabled: parsed.SESSION_REMINDERS_ENABLED,
    feedStaleSeconds: parsed.FEED_STALE_SECONDS,
    logLevel: parsed.LOG_LEVEL,
    metaApiToken: parsed.METAAPI_TOKEN,
    metaApiAccountId: parsed.METAAPI_ACCOUNT_ID,
    bridgeHost: parsed.BRIDGE_HOST,
    bridgePort: parsed.BRIDGE_PORT,
    bridgeApiKey: parsed.BRIDGE_API_KEY,
    quickChartBaseUrl: parsed.QUICKCHART_BASE_URL,
    newsBlackoutMinutes: parsed.NEWS_BLACKOUT_MINUTES,
    preNewsStartMinutes: parsed.PRE_NEWS_START_MINUTES,
    preNewsCutoffMinutes: parsed.PRE_NEWS_CUTOFF_MINUTES,
    preNewsRiskPercent: parsed.PRE_NEWS_RISK_PERCENT,
    dxyCacheMinutes: parsed.DXY_CACHE_MINUTES,
    economicCalendarUrl: parsed.ECONOMIC_CALENDAR_URL,
  };
}
