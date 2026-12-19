import { AppConfig } from '../config/env.js';
import type { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { CTraderMarketDataProvider } from './CTraderMarketDataProvider.js';
import { DerivMarketDataProvider } from './DerivMarketDataProvider.js';
import { IMarketDataProvider } from './IMarketDataProvider.js';
import { MetaApiMarketDataProvider } from './MetaApiMarketDataProvider.js';
import { MockMarketDataProvider } from './MockMarketDataProvider.js';
import { Mt5BridgeMarketDataProvider } from './Mt5BridgeMarketDataProvider.js';

export function createMarketDataProvider(
  config: AppConfig,
  stateStore?: SqliteStateStore
): IMarketDataProvider {
  switch (config.dataProvider) {
    case 'mock':
      return new MockMarketDataProvider({
        symbol: config.mt5Symbol,
        pointSize: config.symbolPoint,
        defaultEquityUsd: config.defaultEquityUsd,
      });

    case 'mt5_bridge':
      return new Mt5BridgeMarketDataProvider({
        host: config.bridgeHost,
        port: config.bridgePort,
        apiKey: config.bridgeApiKey ?? '',
        symbol: config.mt5Symbol,
        pointSize: config.symbolPoint,
        defaultEquityUsd: config.defaultEquityUsd,
        staleSeconds: config.feedStaleSeconds,
      });

    case 'metaapi':
      return new MetaApiMarketDataProvider({
        token: config.metaApiToken ?? '',
        accountId: config.metaApiAccountId ?? '',
        symbol: config.mt5Symbol,
        pointSize: config.symbolPoint,
        defaultEquityUsd: config.defaultEquityUsd,
        preferStreaming: config.metaApiUseStreaming,
        quoteIntervalMs: config.metaApiQuoteIntervalMs,
        maxRestCallsPerMinute: config.metaApiMaxRestCallsPerMinute,
        maxRestCallsPerHour: config.metaApiMaxRestCallsPerHour,
        maxRestCallsPerDay: config.metaApiMaxRestCallsPerDay,
        minRequestGapMs: config.metaApiMinRequestGapMs,
        accountInfoCacheTtlMs: config.metaApiAccountCacheSeconds * 1000,
        rpcTickMinIntervalMs: config.pollIntervalMs,
        autoDeploy: config.metaApiAutoDeploy,
        undeployOnWeekend: config.metaApiUndeployOnWeekend,
      });

    case 'ctrader':
      return new CTraderMarketDataProvider({
        clientId: config.ctraderClientId ?? '',
        clientSecret: config.ctraderClientSecret ?? '',
        accessToken: config.ctraderAccessToken ?? '',
        refreshToken: config.ctraderRefreshToken,
        accountId: config.ctraderAccountId,
        environment: config.ctraderEnvironment,
        wsUrl: config.ctraderWsUrl,
        symbol: config.mt5Symbol,
        pointSize: config.symbolPoint,
        defaultEquityUsd: config.defaultEquityUsd,
        useDefaultEquity: config.ctraderUseDefaultEquity,
        stateStore,
      });

    case 'deriv':
      return new DerivMarketDataProvider({
        appId: config.derivAppId,
        symbol: config.derivSymbol,
        requestedSymbol: config.mt5Symbol,
        wsUrl: config.derivWsUrl,
        pointSize: config.symbolPoint,
        defaultEquityUsd: config.defaultEquityUsd,
      });
  }
}
