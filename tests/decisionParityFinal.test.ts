import { describe, expect, it } from 'vitest';
import {
  formatParityAuditTable,
  runDecisionParitySuite,
} from '../src/scripts/validateDecisionParity.js';

describe('Final Decision Parity & Quantitative QA Audit Suite', () => {
  it('verifies Cross-Command Parity (Auto-Signal, /live, /analisa, /price, /chart, /risk), 8 Live Market Scenarios, and Anti-Repainting Stability', async () => {
    const report = await runDecisionParitySuite();
    const table = formatParityAuditTable(report);

    expect(table).toContain('XAU/USD BOT FINAL PARITY');
    expect(report.scenarios.length).toBeGreaterThanOrEqual(11);

    for (const scenario of report.scenarios) {
      const failed = scenario.assertions.filter((a) => !a.passed);
      expect(
        failed,
        `Scenario ${scenario.id} failed assertions: ${failed
          .map((f) => `${f.name} (${f.detail})`)
          .join('; ')}`
      ).toHaveLength(0);

      expect(scenario.autoDecision).toBe(scenario.analisaDecision);
      expect(scenario.supportAnalisa).toBe(scenario.supportLive);
      expect(scenario.supportAnalisa).toBe(scenario.supportPrice);
      expect(scenario.supportAnalisa).toBe(scenario.supportChart);
      expect(scenario.resistanceAnalisa).toBe(scenario.resistanceLive);
      expect(scenario.resistanceAnalisa).toBe(scenario.resistancePrice);
      expect(scenario.resistanceAnalisa).toBe(scenario.resistanceChart);
    }

    expect(report.antiRepainting.technicalFieldsIdentical).toBe(true);
    expect(report.antiRepainting.baselineDecision).toBe('BUY');
    expect(report.antiRepainting.mutatedFormingDecisionSameTick).toBe('BUY');
    expect(report.antiRepainting.mutatedFormingDecisionLowerTick).not.toBe('SELL');
    expect(report.antiRepainting.passed).toBe(true);
    expect(report.allPassed).toBe(true);
  });
});
