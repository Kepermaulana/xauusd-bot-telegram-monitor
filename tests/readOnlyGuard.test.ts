import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config/env.js';
import { ReadOnlyNoOpExecutor } from '../src/execution/ReadOnlyNoOpExecutor.js';

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  /\bOrderSend\b/i,
  /\bOrderSendAsync\b/i,
  /Trade\.mqh/i,
  /\bcreateMarketBuyOrder\b/,
  /\bcreateMarketSellOrder\b/,
  /\bcreateLimitBuyOrder\b/,
  /\bcreateLimitSellOrder\b/,
  /\bcreateStopBuyOrder\b/,
  /\bcreateStopSellOrder\b/,
  /\bclosePosition\b/,
  /\bmodifyPosition\b/,
  /\bcancelOrder\b/,
  /\bpuppeteer\b/i,
  /\bplaywright\b/i,
  /\bselenium\b/i,
];

function collectFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectFiles(fullPath));
    } else if (entry.isFile()) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('Strict Read-Only Security Audit (v1)', () => {
  const rootDir = path.resolve(process.cwd());
  const srcFiles = collectFiles(path.join(rootDir, 'src'));
  const mql5Files = collectFiles(path.join(rootDir, 'mql5'));
  const allAuditedFiles = [...srcFiles, ...mql5Files];

  it('audits non-empty src/ and mql5/ directories', () => {
    expect(srcFiles.length).toBeGreaterThan(0);
    expect(mql5Files.length).toBeGreaterThan(0);
  });

  it('contains zero forbidden order execution or browser scraping keywords in src/ and mql5/', () => {
    const violations: string[] = [];

    for (const filePath of allAuditedFiles) {
      const content = fs.readFileSync(filePath, 'utf8');
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${path.relative(rootDir, filePath)} matched ${pattern}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('does not include browser scraping packages in package.json', () => {
    const pkgRaw = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
    const pkg = JSON.parse(pkgRaw) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const allDeps = {
      ...(pkg.dependencies ?? {}),
      ...(pkg.devDependencies ?? {}),
    };

    expect(allDeps).not.toHaveProperty('puppeteer');
    expect(allDeps).not.toHaveProperty('playwright');
    expect(allDeps).not.toHaveProperty('selenium-webdriver');
  });

  it('fails fast at startup if BOT_MODE is set to anything other than READ_ONLY', () => {
    expect(() =>
      loadConfig({
        BOT_MODE: 'AUTO_EXECUTE',
        DATA_PROVIDER: 'mock',
        TELEGRAM_BOT_TOKEN: 'dummy-token',
        ALLOWED_TELEGRAM_CHAT_ID: '12345',
      })
    ).toThrow(/READ_ONLY/);
  });

  it('ReadOnlyNoOpExecutor always rejects order execution', async () => {
    const executor = new ReadOnlyNoOpExecutor();
    const receipt = await executor.execute({
      symbol: 'XAUUSD',
      timeframe: 'M15',
      side: 'BUY',
      entry: 2650,
      stopLoss: 2645,
      takeProfit1: 2657.5,
      takeProfit2: 2662.5,
      rrr: 1.5,
      recommendedLot: 0.02,
      spread: 25,
      reasons: ['Audit test'],
      timestampWib: '2026-12-03 11:00:00 WIB',
      candleTimeMs: Date.now(),
    });

    expect(receipt.executed).toBe(false);
    expect(receipt.mode).toBe('READ_ONLY');
  });
});
