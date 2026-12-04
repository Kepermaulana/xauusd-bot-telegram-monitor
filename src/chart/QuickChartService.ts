import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  calculateEMA,
  detectSupportResistance,
} from '../indicators/technical.js';
import { Candle, Timeframe, roundPrice } from '../providers/IMarketDataProvider.js';
import { formatWibShort } from '../utils/time.js';

export interface ChartPayloadOptions {
  symbol: string;
  timeframe: Timeframe;
  candles: Candle[];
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
    const allCandles = options.candles;
    if (allCandles.length === 0) {
      throw new Error('Tidak ada data candle untuk membuat chart');
    }

    const closes = allCandles.map((c) => c.close);
    const ema50All = calculateEMA(closes, 50);
    const ema200All = calculateEMA(closes, 200);
    const sr = detectSupportResistance(allCandles);

    const startIdx = Math.max(0, allCandles.length - displayCount);
    const visible = allCandles.slice(startIdx);
    const ema50 = ema50All.slice(startIdx).map((v) => (v !== null ? roundPrice(v, 2) : null));
    const ema200 = ema200All.slice(startIdx).map((v) => (v !== null ? roundPrice(v, 2) : null));

    const labels = visible.map((c) => formatWibShort(c.timeMs));
    const wicks = visible.map((c) => [c.low, c.high]);
    const bodies = visible.map((c) => {
      const lowBody = Math.min(c.open, c.close);
      const highBody = Math.max(c.open, c.close);
      // Ensure visible sliver for doji candles
      return highBody - lowBody < 0.05 ? [lowBody, roundPrice(lowBody + 0.05, 2)] : [lowBody, highBody];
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

    if (sr.nearestSupport !== null) {
      datasets.push({
        type: 'line',
        label: `Support (${sr.nearestSupport})`,
        data: new Array(visible.length).fill(sr.nearestSupport),
        borderColor: '#22c55e',
        borderWidth: 1.5,
        borderDash: [6, 4],
        pointRadius: 0,
        fill: false,
        order: 0,
      });
    }

    if (sr.nearestResistance !== null) {
      datasets.push({
        type: 'line',
        label: `Resistance (${sr.nearestResistance})`,
        data: new Array(visible.length).fill(sr.nearestResistance),
        borderColor: '#f43f5e',
        borderWidth: 1.5,
        borderDash: [6, 4],
        pointRadius: 0,
        fill: false,
        order: 0,
      });
    }

    const minLow = Math.min(...visible.map((c) => c.low));
    const maxHigh = Math.max(...visible.map((c) => c.high));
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
            text: `${options.symbol} (${options.timeframe}) — EMA 50 / EMA 200 / S&R [WIB]`,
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
            min: roundPrice(minLow - padding, 2),
            max: roundPrice(maxHigh + padding, 2),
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
