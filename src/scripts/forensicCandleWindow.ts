import { loadConfig } from '../config/env.js';
import { EconomicCalendarService } from '../engine/economicCalendar.js';
import {
  analyzeForensicWindow,
  formatForensicCliReport,
} from '../engine/forensicAnalyzer.js';
import { createMarketDataProvider } from '../providers/createMarketDataProvider.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { Candle, IMarketDataProvider, Timeframe } from '../providers/IMarketDataProvider.js';
import { getErrorMessage } from '../utils/errors.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function tryFetchFromRunningMt5Bridge(params: {
  host: string;
  port: number;
  apiKey: string;
  timeframe: Timeframe;
  count: number;
}): Promise<Candle[] | null> {
  const url = `http://${params.host}:${params.port}/api/mt5/candles?timeframe=${params.timeframe}&count=${params.count}`;
  const resp = await fetch(url, {
    headers: { 'x-api-key': params.apiKey },
    signal: AbortSignal.timeout(3000),
  });
  if (!resp.ok) {
    return null;
  }
  const body = (await resp.json()) as { candles?: Candle[] };
  return Array.isArray(body.candles) ? body.candles : [];
}

async function isBridgeListening(host: string, port: number): Promise<boolean> {
  try {
    const resp = await fetch(`http://${host}:${port}/health`, {
      signal: AbortSignal.timeout(1500),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

async function waitForMt5BridgeReady(
  provider: IMarketDataProvider,
  timeoutMs = 15_000
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (provider.isHealthy()) {
      return true;
    }
    await sleep(500);
  }
  return provider.isHealthy();
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const forceServerTime = rawArgs.includes('--server-time') || rawArgs.includes('--mt5');
  const positionalArgs = rawArgs.filter((arg) => !arg.startsWith('--'));
  const windowArg = positionalArgs[0];
  const dateArg = positionalArgs[1];
  const config = loadConfig();

  let m1: Candle[] = [];
  let m5: Candle[] = [];
  let m15: Candle[] = [];
  let h1: Candle[] = [];
  let d1: Candle[] = [];
  let symbol = config.mt5Symbol;
  let connectedProvider: IMarketDataProvider | null = null;

  try {
    if (
      config.dataProvider === 'mt5_bridge' &&
      config.bridgeApiKey &&
      (await isBridgeListening(config.bridgeHost, config.bridgePort))
    ) {
      const bridgeParams = {
        host: config.bridgeHost,
        port: config.bridgePort,
        apiKey: config.bridgeApiKey,
      };
      const [m1Res, m5Res, m15Res, h1Res, d1Res] = await Promise.all([
        tryFetchFromRunningMt5Bridge({ ...bridgeParams, timeframe: 'M1', count: 1500 }).catch(() => []),
        tryFetchFromRunningMt5Bridge({ ...bridgeParams, timeframe: 'M5', count: 600 }).catch(() => []),
        tryFetchFromRunningMt5Bridge({ ...bridgeParams, timeframe: 'M15', count: 400 }).catch(() => []),
        tryFetchFromRunningMt5Bridge({ ...bridgeParams, timeframe: 'H1', count: 240 }).catch(() => []),
        tryFetchFromRunningMt5Bridge({ ...bridgeParams, timeframe: 'D1', count: 60 }).catch(() => []),
      ]);
      m1 = m1Res ?? [];
      m5 = m5Res ?? [];
      m15 = m15Res ?? [];
      h1 = h1Res ?? [];
      d1 = d1Res ?? [];
    } else {
      const provider = createMarketDataProvider(config);
      connectedProvider = provider;
      await provider.connect();

      if (config.dataProvider === 'mt5_bridge') {
        await waitForMt5BridgeReady(provider, 15_000);
      }

      symbol = provider.getActiveSymbol?.() ?? config.mt5Symbol;
      [m1, m5, m15, h1, d1] = await Promise.all([
        provider.getCandles('M1', 1500).catch(() => []),
        provider.getCandles('M5', 600).catch(() => []),
        provider.getCandles('M15', 400).catch(() => []),
        provider.getCandles('H1', 240).catch(() => []),
        provider.getCandles('D1', 60).catch(() => []),
      ]);
    }

    const dxyProvider = new DxyProvider({
      marketProvider: connectedProvider ?? undefined,
      dataProviderType: config.dataProvider,
      cacheTtlMs: config.dxyCacheMinutes * 60 * 1000,
    });
    const calendarService = new EconomicCalendarService({
      feedUrl: config.economicCalendarUrl,
      blackoutMinutes: config.newsBlackoutMinutes,
    });

    const [dxy, calendar] = await Promise.all([
      dxyProvider.getDxySnapshot().catch(() => undefined),
      calendarService.checkCalendar().catch(() => undefined),
    ]);

    const report = analyzeForensicWindow({
      symbol,
      windowInput: windowArg,
      forceServerTime,
      m1Candles: m1,
      m5Candles: m5,
      m15Candles: m15,
      h1Candles: h1,
      d1Candles: d1,
      dxy,
      calendarEvents: calendar?.todaysHighImpactUsdEvents,
      targetDateKey: dateArg,
    });

    console.log(formatForensicCliReport(report));
  } catch (error) {
    console.error(`Gagal menjalankan forensic candle analyzer: ${getErrorMessage(error)}`);
    process.exitCode = 1;
  } finally {
    if (connectedProvider) {
      await connectedProvider.disconnect().catch(() => undefined);
    }
  }
}

void main();
