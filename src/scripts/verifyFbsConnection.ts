import { loadConfig } from '../config/env.js';
import { createMarketDataProvider } from '../providers/createMarketDataProvider.js';
import { isGoldMarketClosedWib } from '../providers/feedHealthMonitor.js';
import { IMarketDataProvider, Timeframe } from '../providers/IMarketDataProvider.js';
import { createDefaultXauSpecification } from '../providers/symbolResolver.js';
import { formatWibTimestamp } from '../utils/time.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForMt5BridgePush(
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

function explainConnectionError(providerName: string, message: string): string[] {
  const hints: string[] = [];
  if (providerName === 'metaapi') {
    hints.push('Pastikan METAAPI_TOKEN dan METAAPI_ACCOUNT_ID valid di .env.');
    hints.push('Pastikan akun MT5 FBS ditambahkan di MetaApi memakai INVESTOR PASSWORD (Read-Only).');
    hints.push('Cek apakah status akun di dashboard MetaApi sudah DEPLOYED dan CONNECTED.');
  } else if (providerName === 'mt5_bridge') {
    hints.push('Pastikan aplikasi MT5 Desktop terbuka & login ke akun FBS (Investor Password).');
    hints.push('Pastikan EA mql5/XAU_MonitorBridge.mq5 terpasang di chart XAU/USD & AutoTrading/WebRequest aktif.');
    hints.push('Pastikan BRIDGE_API_KEY di .env sama persis dengan InpApiKey di MT5, dan URL http://127.0.0.1:8787 sudah diizinkan.');
  } else if (providerName === 'ctrader') {
    hints.push('Pastikan CTRADER_CLIENT_ID, CTRADER_CLIENT_SECRET, dan CTRADER_ACCESS_TOKEN valid di .env.');
    hints.push('Pastikan Anda sudah memiliki minimal 1 akun Demo/Live cTrader yang sesuai dengan CTRADER_ENVIRONMENT (demo/live).');
    hints.push('Jika token expired, generate ulang Access Token & Refresh Token lewat Playground di https://openapi.ctrader.com/.');
  } else if (providerName === 'deriv') {
    hints.push('Pastikan koneksi internet dapat menjangkau wss://api.derivws.com/trading/v1/options/ws/public.');
    hints.push('Pastikan DERIV_APP_ID (default 1089) dan DERIV_SYMBOL (default frxXAUUSD) valid.');
  }
  if (message) {
    hints.push(`Detail error: ${message}`);
  }
  return hints;
}

async function main(): Promise<void> {
  const config = loadConfig();
  const provider = createMarketDataProvider(config);

  console.log('====================================================================');
  console.log('  DIAGNOSTIK KONEKSI LIVE MT5 FBS (READ-ONLY / INVESTOR PASSWORD)');
  console.log('====================================================================');
  console.log(`Mode Keamanan : ${config.botMode} (Strict Read-Only Lock)`);
  console.log(`Provider      : ${config.dataProvider}`);
  console.log(`Status Market : ${isGoldMarketClosedWib() ? 'TUTUP (Akhir Pekan)' : 'BUKA'}`);
  console.log('Menghubungkan ke sumber data...\n');

  try {
    await provider.connect();

    if (config.dataProvider === 'mt5_bridge') {
      console.log('Menunggu push telemetry dari EA XAU_MonitorBridge.mq5 (maks 15 detik)...');
      const ready = await waitForMt5BridgePush(provider, 15_000);
      if (!ready) {
        throw new Error(
          'Timeout menunggu data tick dari EA XAU_MonitorBridge.mq5 di port bridge lokal.'
        );
      }
    }

    const t0 = Date.now();
    const tick = await provider.getTick();
    const latencyMs = Date.now() - t0;
    const account = await provider.getAccountInfo();
    const spec =
      provider.getSymbolSpecification?.() ??
      createDefaultXauSpecification(
        provider.getActiveSymbol?.() ?? tick.symbol,
        config.symbolPoint
      );

    const timeframes: Timeframe[] = ['M1', 'M5', 'M15', 'H1', 'H4', 'D1'];
    const candleCounts: Record<Timeframe, number> = {
      M1: 0,
      M5: 0,
      M15: 0,
      H1: 0,
      H4: 0,
      D1: 0,
    };

    for (const tf of timeframes) {
      try {
        const list = await provider.getCandles(tf, 240);
        candleCounts[tf] = list.length;
      } catch {
        candleCounts[tf] = 0;
      }
    }

    console.log('1. Status Koneksi      : CONNECTED');
    console.log(`   Provider Aktif      : ${provider.name}`);
    console.log(`2. Server MT5 / Broker : ${account.server ?? 'N/A'} (${account.broker ?? 'N/A'})`);
    console.log(`   Tipe Akun           : ${account.accountType ?? 'N/A'} (Login: ${account.login ?? 'N/A'})`);
    console.log(
      `   Konfirmasi Mode     : READ-ONLY (${account.investorMode === false ? 'Perhatian: gunakan Investor Password!' : 'Investor Password / Read-Only Safe'})`
    );
    console.log(
      `   Balance / Equity    : $${account.balance.toFixed(2)} / $${account.equity.toFixed(2)} ${account.currency}`
    );
    console.log(`3. Simbol Terdeteksi   : ${spec.symbol}`);
    console.log(
      `   Contract Spec       : Contract Size = ${spec.contractSize} oz | Min Lot = ${spec.minVolume} | Step = ${spec.volumeStep} | Digits = ${spec.digits}`
    );
    console.log('4. Harga Live XAU/USD  :');
    console.log(`   Bid / Ask           : ${tick.bid.toFixed(spec.digits)} / ${tick.ask.toFixed(spec.digits)}`);
    console.log(`   Spread              : ${tick.spreadPoints} points`);
    console.log(`   Latency / Waktu     : ${latencyMs} ms | ${formatWibTimestamp(tick.timestampMs)}`);
    console.log('5. Candle Historis     :');
    console.log(
      `   M15: ${candleCounts.M15} bars | H1: ${candleCounts.H1} bars | H4: ${candleCounts.H4} bars | D1: ${candleCounts.D1} bars`
    );
    const usage = provider.getResourceUsage?.();
    if (usage) {
      const dayCap = usage.maxCallsPerDay > 0 ? String(usage.maxCallsPerDay) : 'unlimited';
      console.log('6. Pemakaian Resource  :');
      console.log(
        `   Mode: ${usage.mode} | Calls: ${usage.callsLastMinute}/${usage.maxCallsPerMinute}/m, ${usage.callsLastHour}/${usage.maxCallsPerHour}/h, ${usage.callsToday}/${dayCap}/day | Cache Hits: ${usage.cacheHits}`
      );
    }
    console.log('--------------------------------------------------------------------');
    console.log('Cocokkan harga Bid/Ask di atas dengan MT5 Web Terminal:');
    console.log(`  ${config.mt5WebTerminalUrl}`);
    console.log('====================================================================');

    await provider.disconnect();
    process.exit(0);
  } catch (error) {
    const errMsg = (error as Error).message;
    console.error('1. Status Koneksi      : ERROR / GAGAL TERHUBUNG');
    console.error(`   Provider            : ${config.dataProvider}`);
    console.error('\nKemungkinan Penyebab & Solusi:');
    for (const hint of explainConnectionError(config.dataProvider, errMsg)) {
      console.error(` - ${hint}`);
    }
    console.error('====================================================================');
    await provider.disconnect().catch(() => undefined);
    process.exit(1);
  }
}

void main();
