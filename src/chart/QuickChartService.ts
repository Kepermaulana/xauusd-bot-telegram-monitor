import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { detectH4H1SupportResistance } from '../indicators/srDetector.js';
import {
  calculateATR,
  calculateEMA,
  detectSupportResistance,
  getLatestDefined,
} from '../indicators/technical.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  roundPrice,
  TIMEFRAME_MS,
  Timeframe,
} from '../providers/IMarketDataProvider.js';
import { formatWibShort } from '../utils/time.js';

export interface ChartTradeLevels {
  side: 'BUY' | 'SELL';
  entry: number;
  stopLoss: number;
  takeProfit1: number;
}

export interface ChartPayloadOptions {
  symbol: string;
  timeframe: Timeframe;
  candles: Candle[];
  h4Candles?: Candle[];
  h1Candles?: Candle[];
  nowMs?: number;
  digits?: number;
  referencePrice?: number;
  nearestSupport?: number | null;
  nearestResistance?: number | null;
  tradeLevels?: ChartTradeLevels | null;
  displayCount?: number;
}

export class QuickChartService {
  private readonly baseUrl: string;

  constructor(baseUrl = 'https://quickchart.io/chart') {
    this.baseUrl = baseUrl;
  }

  /**
   * Builds Chart.js configuration rendered cleanly by QuickChart.io without headless browsers.
   */
  public buildChartConfig(options: ChartPayloadOptions): Record<string, unknown> {
    const displayCount = options.displayCount ?? STRATEGY_CONFIG.operations.quickChartDisplayCandles;
    const digits = options.digits ?? 2;
    const rawCandles = options.candles;
    if (rawCandles.length === 0) {
      throw new Error('Tidak ada data candle untuk membuat chart');
    }
    const closedCandidate = getClosedCandlesForTimeframe(
      rawCandles,
      TIMEFRAME_MS[options.timeframe],
      options.nowMs
    );
    const allCandles = closedCandidate.length > 0 ? closedCandidate : rawCandles;

    const closes = allCandles.map((c) => c.close);
    const ema50All = calculateEMA(closes, 50);
    const ema200All = calculateEMA(closes, 200);
    const closedH4 =
      options.h4Candles && options.h4Candles.length > 0
        ? getClosedCandlesForTimeframe(options.h4Candles, TIMEFRAME_MS.H4, options.nowMs)
        : [];
    const closedH1 =
      options.h1Candles && options.h1Candles.length > 0
        ? getClosedCandlesForTimeframe(options.h1Candles, TIMEFRAME_MS.H1, options.nowMs)
        : [];
    const atr14 = roundPrice(
      getLatestDefined(calculateATR(allCandles, STRATEGY_CONFIG.indicators.atrPeriod)) ??
        (closedH1.length > 0
          ? getLatestDefined(calculateATR(closedH1, STRATEGY_CONFIG.indicators.atrPeriod))
          : null) ??
        2.0,
      2
    );

    let nearestSupport = options.nearestSupport;
    let nearestResistance = options.nearestResistance;
    if (nearestSupport === undefined && nearestResistance === undefined) {
      if (closedH4.length > 0 || closedH1.length > 0) {
        const h4h1Sr = detectH4H1SupportResistance({
          h4Candles: closedH4,
          h1Candles: closedH1,
          referencePrice: options.referencePrice ?? closes[closes.length - 1],
          atr14,
        });
        const tfFallback =
          h4h1Sr.supports.length === 0 && h4h1Sr.resistances.length === 0
            ? detectSupportResistance(allCandles)
            : null;
        nearestSupport = h4h1Sr.nearestSupport ?? tfFallback?.nearestSupport ?? null;
        nearestResistance = h4h1Sr.nearestResistance ?? tfFallback?.nearestResistance ?? null;
      } else {
        const tfSr = detectSupportResistance(allCandles);
        nearestSupport = tfSr.nearestSupport;
        nearestResistance = tfSr.nearestResistance;
      }
    }

    const startIdx = Math.max(0, allCandles.length - displayCount);
    const visible = allCandles.slice(startIdx);
    const ema50 = ema50All.slice(startIdx).map((v) => (v !== null ? roundPrice(v, digits) : null));
    const ema200 = ema200All.slice(startIdx).map((v) => (v !== null ? roundPrice(v, digits) : null));

    const labels = visible.map((c) => formatWibShort(c.timeMs));
    const wicks = visible.map((c) => [c.low, c.high]);
    const bodies = visible.map((c) => {
      const lowBody = Math.min(c.open, c.close);
      const highBody = Math.max(c.open, c.close);
      // Ensure visible sliver for doji candles
      return highBody - lowBody < 0.05
        ? [lowBody, roundPrice(lowBody + 0.05, digits)]
        : [lowBody, highBody];
    });
    const bodyColors = visible.map((c) =>
      c.close >= c.open ? 'rgba(16, 185, 129, 0.95)' : 'rgba(239, 68, 68, 0.95)'
    );
    const wickColors = visible.map((c) =>
      c.close >= c.open ? 'rgba(16, 185, 129, 0.7)' : 'rgba(239, 68, 68, 0.7)'
    );

    const datasets: Record<string, unknown>[] = [
      {
        type: 'bar',
        label: 'Wick',
        data: wicks,
        backgroundColor: wickColors,
        borderWidth: 0,
        barThickness: 2,
        grouped: false,
        order: 4,
      },
      {
        type: 'bar',
        label: `${options.symbol} ${options.timeframe}`,
        data: bodies,
        backgroundColor: bodyColors,
        borderWidth: 0,
        barPercentage: 0.7,
        categoryPercentage: 0.85,
        grouped: false,
        order: 3,
      },
      {
        type: 'line',
        label: 'EMA 50',
        data: ema50,
        borderColor: '#f59e0b',
        borderWidth: 2,
        pointRadius: 0,
        tension: 0.15,
        fill: false,
        order: 2,
      },
      {
        type: 'line',
        label: 'EMA 200',
        data: ema200,
        borderColor: '#38bdf8',
        borderWidth: 2,
        pointRadius: 0,
        tension: 0.15,
        fill: false,
        order: 1,
      },
    ];

    if (nearestSupport !== null && nearestSupport !== undefined) {
      const roundedSup = roundPrice(nearestSupport, digits);
      datasets.push({
        type: 'line',
        label: `Support H4/H1 (${roundedSup.toFixed(digits)})`,
        data: new Array(visible.length).fill(roundedSup),
        borderColor: '#22c55e',
        borderWidth: 1.5,
        borderDash: [6, 4],
        pointRadius: 0,
        fill: false,
        order: 0,
      });
    }

    if (nearestResistance !== null && nearestResistance !== undefined) {
      const roundedRes = roundPrice(nearestResistance, digits);
      datasets.push({
        type: 'line',
        label: `Resistance H4/H1 (${roundedRes.toFixed(digits)})`,
        data: new Array(visible.length).fill(roundedRes),
        borderColor: '#f43f5e',
        borderWidth: 1.5,
        borderDash: [6, 4],
        pointRadius: 0,
        fill: false,
        order: 0,
      });
    }

    if (options.tradeLevels) {
      const tl = options.tradeLevels;
      datasets.push(
        {
          type: 'line',
          label: `Entry ${tl.side} (${tl.entry.toFixed(digits)})`,
          data: new Array(visible.length).fill(tl.entry),
          borderColor: '#a855f7',
          borderWidth: 1.8,
          borderDash: [3, 3],
          pointRadius: 0,
          fill: false,
          order: 0,
        },
        {
          type: 'line',
          label: `SL (${tl.stopLoss.toFixed(digits)})`,
          data: new Array(visible.length).fill(tl.stopLoss),
          borderColor: '#ef4444',
          borderWidth: 1.8,
          borderDash: [4, 2],
          pointRadius: 0,
          fill: false,
          order: 0,
        },
        {
          type: 'line',
          label: `TP1 (${tl.takeProfit1.toFixed(digits)})`,
          data: new Array(visible.length).fill(tl.takeProfit1),
          borderColor: '#10b981',
          borderWidth: 1.8,
          borderDash: [4, 2],
          pointRadius: 0,
          fill: false,
          order: 0,
        }
      );
    }

    const extraLevels = [
      ...(options.tradeLevels
        ? [
            options.tradeLevels.entry,
            options.tradeLevels.stopLoss,
            options.tradeLevels.takeProfit1,
          ]
        : []),
    ];
    const minLow = Math.min(...visible.map((c) => c.low), ...extraLevels);
    const maxHigh = Math.max(...visible.map((c) => c.high), ...extraLevels);
    const padding = Math.max((maxHigh - minLow) * 0.12, 1.5);

    return {
      type: 'bar',
      data: {
        labels,
        datasets,
      },
      options: {
        responsive: false,
        plugins: {
          title: {
            display: true,
            text: `${options.symbol} (${options.timeframe}) — EMA 50 / EMA 200 / S&R H4-H1 [WIB]`,
            color: '#f8fafc',
            font: { size: 15, weight: 'bold' },
          },
          legend: {
            labels: {
              color: '#cbd5e1',
              filter: (item: { text: string }) => item.text !== 'Wick',
            },
          },
        },
        scales: {
          x: {
            ticks: {
              color: '#94a3b8',
              maxTicksLimit: 10,
            },
            grid: {
              color: 'rgba(148, 163, 184, 0.12)',
            },
          },
          y: {
            position: 'right',
            min: roundPrice(minLow - padding, digits),
            max: roundPrice(maxHigh + padding, digits),
            ticks: {
              color: '#cbd5e1',
            },
            grid: {
              color: 'rgba(148, 163, 184, 0.12)',
            },
          },
        },
      },
    };
  }

  /**
   * Renders chart PNG buffer via QuickChart.io POST endpoint.
   */
  public async renderCandlestickPng(options: ChartPayloadOptions): Promise<Buffer> {
    const chartConfig = this.buildChartConfig(options);
    const response = await fetch(this.baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(STRATEGY_CONFIG.operations.quickChartTimeoutMs),
      body: JSON.stringify({
        version: '4',
        width: 960,
        height: 520,
        backgroundColor: '#0f172a',
        format: 'png',
        chart: chartConfig,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      throw new Error(`QuickChart gagal (${response.status}): ${errorText.slice(0, 200)}`);
    }

    const arrayBuffer = await response.arrayBuffer();
    return Buffer.from(arrayBuffer);
  }
}
