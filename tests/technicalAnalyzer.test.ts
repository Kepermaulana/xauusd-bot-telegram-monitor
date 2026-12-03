import { describe, expect, it } from 'vitest';
import {
  analyzeTechnicalStage,
  classifyMarketStructure,
  isRsiValidForBuy,
  isRsiValidForSell,
} from '../src/engine/technicalAnalyzer.js';
import { detectH4H1SupportResistance } from '../src/indicators/srDetector.js';
import { detectPriceAction } from '../src/indicators/technical.js';
import { Candle, TIMEFRAME_MS } from '../src/providers/IMarketDataProvider.js';

function makeSwingWave(
  count: number,
  startPrice: number,
  trendPerBar: number,
  tfMs: number,
  amplitude = 6
): Candle[] {
  const base = 1_760_000_000_000;
  return Array.from({ length: count }, (_, i) => {
    // 10-bar sine wave creates clear 5-bar fractal swing highs and lows
    const wave = Math.sin((i / 10) * Math.PI * 2) * amplitude;
    const prevWave = Math.sin(((i - 1) / 10) * Math.PI * 2) * amplitude;
    const open = startPrice + i * trendPerBar + prevWave;
    const close = startPrice + i * trendPerBar + wave;
    return {
      timeMs: base + i * tfMs,
      open,
      high: Math.max(open, close) + 1.5,
      low: Math.min(open, close) - 1.5,
      close,
      volume: 500,
    };
  });
}

describe('Stage 1 — Technical Analyzer & S/R Detector', () => {
  it('classifies UPTREND (HH/HL) and DOWNTREND (LH/LL) from swing points', () => {
    const upCandles = makeSwingWave(60, 2500, 1.5, TIMEFRAME_MS.H4, 8);
    const downCandles = makeSwingWave(60, 2800, -1.5, TIMEFRAME_MS.H4, 8);

    expect(classifyMarketStructure(upCandles).trend).toBe('UPTREND');
    expect(classifyMarketStructure(downCandles).trend).toBe('DOWNTREND');
  });

  it('marks STRUCTURE_UNCLEAR when D1 and H4 structures diverge', () => {
    const d1Up = makeSwingWave(50, 2400, 3.0, TIMEFRAME_MS.D1, 10);
    const h4Down = makeSwingWave(60, 2750, -1.5, TIMEFRAME_MS.H4, 8);
    const h1 = makeSwingWave(80, 2650, -0.4, TIMEFRAME_MS.H1, 3);
    const m15 = makeSwingWave(80, 2650, -0.2, TIMEFRAME_MS.M15, 1.5);

    const res = analyzeTechnicalStage({
      d1Candles: d1Up,
      h4Candles: h4Down,
      h1Candles: h1,
      m15Candles: m15,
      currentPrice: 2650,
    });

    expect(res.overallStructure).toBe('STRUCTURE_UNCLEAR');
    expect(res.passed).toBe(false);
    expect(res.failedReasons[0]).toMatch(/STRUCTURE_UNCLEAR/);
  });

  it('detects H4/H1 Support & Resistance clusters with ATR*0.35 zone tolerance', () => {
    const h4 = makeSwingWave(60, 2600, 0.8, TIMEFRAME_MS.H4, 8);
    const h1 = makeSwingWave(80, 2620, 0.4, TIMEFRAME_MS.H1, 4);
    const lastPrice = h1[h1.length - 1].close;

    const sr = detectH4H1SupportResistance({
      h4Candles: h4,
      h1Candles: h1,
      referencePrice: lastPrice,
      atr14: 4.0, // tolerance = 1.40
    });

    expect(sr.zoneTolerance).toBeCloseTo(1.4, 2);
    expect(sr.supports.length).toBeGreaterThan(0);
    expect(sr.resistances.length).toBeGreaterThan(0);
  });

  it('detects Bullish Engulfing and Shooting Star candlestick patterns', () => {
    const prevBear: Candle = { timeMs: 1, open: 2652, high: 2653, low: 2649, close: 2650, volume: 100 };
    const currBullEngulf: Candle = { timeMs: 2, open: 2649.5, high: 2654, low: 2649, close: 2653.5, volume: 200 };
    expect(detectPriceAction(prevBear, currBullEngulf).bullishEngulfing).toBe(true);

    const prevBull: Candle = { timeMs: 3, open: 2660, high: 2662, low: 2659, close: 2661.5, volume: 100 };
    const shootingStar: Candle = { timeMs: 4, open: 2661.5, high: 2669, low: 2661, close: 2661.2, volume: 200 };
    expect(detectPriceAction(prevBull, shootingStar).shootingStar).toBe(true);
  });

  it('enforces RSI(14) filters for BUY and SELL', () => {
    expect(isRsiValidForBuy(72, 68)).toBe(false); // Overbought > 70 rejected
    expect(isRsiValidForBuy(45, 42)).toBe(true); // Healthy pullback 35-55
    expect(isRsiValidForBuy(32, 29)).toBe(true); // Exiting oversold < 35

    expect(isRsiValidForSell(28, 31)).toBe(false); // Oversold < 30 rejected
    expect(isRsiValidForSell(55, 58)).toBe(true); // Healthy pullback 45-65
    expect(isRsiValidForSell(68, 71)).toBe(true); // Exiting overbought > 65
  });
});
