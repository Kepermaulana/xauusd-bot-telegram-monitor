import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateFundamental } from '../src/engine/fundamentalAnalyzer.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { classifyDxySeries, DxySnapshot } from '../src/providers/dxyProvider.js';

describe('Stage 2 — Fundamental Analyzer, DXY & Macro Store', () => {
  it('scores inverse DXY, Fed Stance, and Safe Haven from -3 to +3', () => {
    const weakDxy: DxySnapshot = {
      trend: 'WEAKENING',
      price: 103.5,
      changePercent: -0.35,
      source: 'mock',
      updatedAtWib: '2026-12-03 17:00:00 WIB',
    };

    const bullResult = evaluateFundamental(weakDxy, {
      fedStance: 'DOVISH',
      safeHavenRisk: 'ELEVATED',
      updatedAtWib: '2026-12-03 17:00:00 WIB',
    });
    expect(bullResult.score).toBe(3);
    expect(bullResult.bias).toBe('BULLISH');

    const strongDxy: DxySnapshot = { ...weakDxy, trend: 'STRENGTHENING', price: 105.2 };
    const bearResult = evaluateFundamental(strongDxy, {
      fedStance: 'HAWKISH',
      safeHavenRisk: 'NORMAL',
      updatedAtWib: '2026-12-03 17:00:00 WIB',
    });
    expect(bearResult.score).toBe(-2);
    expect(bearResult.bias).toBe('BEARISH');
  });

  it('classifies DXY series strengthening vs weakening correctly', () => {
    const risingDxy = Array.from({ length: 24 }, (_, i) => 103.0 + i * 0.08);
    const fallingDxy = Array.from({ length: 24 }, (_, i) => 105.0 - i * 0.08);

    expect(classifyDxySeries(risingDxy).trend).toBe('STRENGTHENING');
    expect(classifyDxySeries(fallingDxy).trend).toBe('WEAKENING');
  });

  it('persists macro state to disk across MacroContextStore instances', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'macro-store-'));
    const storePath = path.join(tmpDir, 'macro-state.json');

    const store1 = new MacroContextStore(storePath);
    store1.setFedStance('DOVISH');
    store1.setSafeHavenRisk('ELEVATED');

    const store2 = new MacroContextStore(storePath);
    expect(store2.getState().fedStance).toBe('DOVISH');
    expect(store2.getState().safeHavenRisk).toBe('ELEVATED');

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
