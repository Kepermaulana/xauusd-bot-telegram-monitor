import { AppConfig } from '../config/env.js';
import { IMarketDataProvider } from './IMarketDataProvider.js';
import { MetaApiMarketDataProvider } from './MetaApiMarketDataProvider.js';
import { MockMarketDataProvider } from './MockMarketDataProvider.js';
import { Mt5BridgeMarketDataProvider } from './Mt5BridgeMarketDataProvider.js';

export function createMarketDataProvider(config: AppConfig): IMarketDataProvider {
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
      });
  }
}
