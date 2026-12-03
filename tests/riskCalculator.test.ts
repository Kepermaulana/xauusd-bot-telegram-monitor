import { describe, expect, it } from 'vitest';
import { calculateLotSize, calculateTradePlan } from '../src/engine/RiskCalculator.js';
import { validateTradeRisk } from '../src/engine/riskEngine.js';

describe('XAU/USD Risk & Trade Plan Calculator', () => {
  it('computes exact lot size using 100 oz contract size', () => {
    // Equity $1000, risk 1% = $10. SL distance = $5.00.
    // 1.00 lot = $100 per $1 move -> $500 risk per 1.00 lot -> 10 / 500 = 0.02 lot
    const result = calculateLotSize({
      equityUsd: 1000,
      riskPercent: 1,
      slDistancePrice: 5.0,
    });

    expect(result.riskUsd).toBe(10);
    expect(result.recommendedLot).toBe(0.02);
  });

  it('clamps to minimum 0.01 lot when equity is small', () => {
    const result = calculateLotSize({
      equityUsd: 200,
      riskPercent: 1,
      slDistancePrice: 8.0,
    });

    expect(result.recommendedLot).toBe(0.01);
  });

  it('builds BUY trade plan using max(ATR*1.5, SwingDistance) and RRR 1:1.5 / 1:2.5', () => {
    const plan = calculateTradePlan({
      side: 'BUY',
      entry: 2650.0,
      atr: 4.0, // 1.5x ATR = 6.0
      swingPrice: 2642.0, // SwingDistance = 8.0 (> 6.0)
      equityUsd: 2000,
      riskPercent: 1,
      pointSize: 0.01,
    });

    expect(plan.slDistancePrice).toBe(8.0);
    expect(plan.stopLoss).toBe(2642.0);
    expect(plan.takeProfit1).toBe(2662.0); // 2650 + 8 * 1.5
    expect(plan.takeProfit2).toBe(2670.0); // 2650 + 8 * 2.5
    expect(plan.rrr).toBe(1.5);
    expect(plan.slPoints).toBe(800);
    expect(plan.recommendedLot).toBe(0.02); // $20 / ($8 * 100) = 0.025 -> floor 0.02
  });

  it('builds SELL trade plan correctly when ATR*1.5 exceeds SwingDistance', () => {
    const plan = calculateTradePlan({
      side: 'SELL',
      entry: 2660.0,
      atr: 4.0, // 1.5x ATR = 6.0
      swingPrice: 2663.0, // SwingDistance = 3.0 (< 6.0)
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
    });

    expect(plan.slDistancePrice).toBe(6.0);
    expect(plan.stopLoss).toBe(2666.0);
    expect(plan.takeProfit1).toBe(2651.0); // 2660 - 6 * 1.5
    expect(plan.takeProfit2).toBe(2645.0); // 2660 - 6 * 2.5
  });

  it('adapts lot calculation dynamically for FBS Standard (100 oz) vs Cent (1 oz / 10 oz)', () => {
    // Equity $1000, 1% risk = $10, SL = $5.00
    const standardLot = calculateLotSize({
      equityUsd: 1000,
      riskPercent: 1,
      slDistancePrice: 5.0,
      contractSize: 100,
      minLot: 0.01,
      lotStep: 0.01,
    });
    expect(standardLot.recommendedLot).toBe(0.02);

    // FBS Cent (contractSize = 1 oz/lot): $10 / ($5 * 1) = 2.00 lots
    const centLot = calculateLotSize({
      equityUsd: 1000,
      riskPercent: 1,
      slDistancePrice: 5.0,
      contractSize: 1,
      minLot: 0.01,
      lotStep: 0.01,
    });
    expect(centLot.recommendedLot).toBe(2.0);

    // Also verify validateTradeRisk propagates dynamic contractSize
    const riskCent = validateTradeRisk({
      side: 'BUY',
      bid: 3720.0,
      ask: 3720.2,
      spreadPoints: 20,
      maxSpreadPoints: 45,
      atr14: 4.0,
      supportLevel: 3717.2, // SL = 3715.2 -> SL dist = 5.0
      resistanceLevel: 3760.0,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.01,
      contractSize: 1,
    });
    expect(riskCent.passed).toBe(true);
    expect(riskCent.contractSize).toBe(1);
    expect(riskCent.recommendedLot).toBe(2.0);
  });
});
