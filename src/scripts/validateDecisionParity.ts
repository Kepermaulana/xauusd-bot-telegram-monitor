import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  formatAnalisaMessage,
  formatLiveMonitorMessage,
  formatPriceMessage,
  formatRiskMessage,
} from '../bot/formatters.js';
import { QuickChartService } from '../chart/QuickChartService.js';
import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import {
  DecisionInput,
  DecisionValidationResult,
  DecisionValidator,
  DecisionVerdict,
} from '../engine/decisionValidator.js';
import { EconomicCalendarService, EconomicEvent } from '../engine/economicCalendar.js';
import {
  buildLiveAdvisoryFromValidation,
  buildMarketOverview,
  LiveAdvisory,
} from '../engine/liveAdvisory.js';
import { FedStance, MacroContextStore, SafeHavenRisk } from '../engine/macroContextStore.js';
import { dispatchPendingPreNewsReminders } from '../engine/preNewsPositioning.js';
import { calculateLotSize } from '../engine/RiskCalculator.js';
import { evaluateTradingSession } from '../engine/sessionFilter.js';
import { StrategyMode, StrategyModeStore } from '../engine/strategyModeStore.js';
import { TickMicrostructureAnalyzer } from '../engine/tickMicrostructureAnalyzer.js';
import { calculateATR, getLatestDefined } from '../indicators/technical.js';
import { computeIntradayVwapContext } from '../indicators/vwapCalculator.js';
import { DxyProvider } from '../providers/dxyProvider.js';
import { FeedHealthMonitor } from '../providers/feedHealthMonitor.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  MarketTick,
  roundPrice,
  TIMEFRAME_MS,
} from '../providers/IMarketDataProvider.js';
import { Mt5BridgeMarketDataProvider } from '../providers/Mt5BridgeMarketDataProvider.js';
import { SqliteStateStore } from '../storage/SqliteStateStore.js';
import { getMt5ServerUtcOffsetHours } from '../utils/timeNormalizer.js';

export interface ParityCheckAssertion {
  name: string;
  passed: boolean;
  detail: string;
}

export interface ScenarioParityReport {
  id: string;
  title: string;
  passed: boolean;
  autoDecision: DecisionVerdict;
  analisaDecision: DecisionVerdict;
  liveAction: LiveAdvisory['action'];
  expectedDecision: DecisionVerdict;
  decisionLabel: string;
  supportAnalisa: number | null;
  supportLive: number | null;
  supportPrice: number | null;
  supportChart: number | null;
  resistanceAnalisa: number | null;
  resistanceLive: number | null;
  resistancePrice: number | null;
  resistanceChart: number | null;
  assertions: ParityCheckAssertion[];
  summaryReason: string;
}

export interface ParityAuditSuiteReport {
  generatedAtIso: string;
  totalPassed: number;
  totalChecks: number;
  allPassed: boolean;
  scenarios: ScenarioParityReport[];
  antiRepainting: {
    passed: boolean;
    baselineDecision: DecisionVerdict;
    mutatedFormingDecisionSameTick: DecisionVerdict;
    mutatedFormingDecisionLowerTick: DecisionVerdict;
    technicalFieldsIdentical: boolean;
    detail: string;
  };
}

function makeSwingWaveAnchored(
  count: number,
  startPrice: number,
  trendPerBar: number,
  tfMs: number,
  amplitude: number,
  nowMs: number
): Candle[] {
  const base = Math.floor(nowMs / tfMs) * tfMs - (count - 1) * tfMs;
  return Array.from({ length: count }, (_, i) => {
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

function createMockHttpReq(params: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = new Readable({
    read() {
      if (params.body !== undefined) {
        this.push(Buffer.from(params.body, 'utf8'));
      }
      this.push(null);
    },
  });
  return Object.assign(stream, {
    method: params.method,
    url: params.url,
    headers: params.headers ?? {},
  }) as unknown as http.IncomingMessage;
}

function createMockHttpRes(): {
  res: http.ServerResponse;
  getResult: () => { statusCode: number; body: string };
} {
  let statusCode = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += chunk.toString();
      }
      return res;
    },
  } as unknown as http.ServerResponse;
  return { res, getResult: () => ({ statusCode, body }) };
}

function toChartLabelNumber(datasets: Array<{ label?: string }>, prefix: string): number | null {
  const found = datasets.find((d) => typeof d.label === 'string' && d.label.startsWith(prefix));
  if (!found?.label) {
    return null;
  }
  const match = /\(([-+]?\d+(?:\.\d+)?)\)/.exec(found.label);
  return match ? Number(match[1]) : null;
}

interface SnapshotScenarioConfig {
  id: string;
  title: string;
  nowMs: number;
  tick: MarketTick;
  d1: Candle[];
  h4: Candle[];
  h1: Candle[];
  m15: Candle[];
  m5?: Candle[];
  equityUsd?: number;
  riskPercent?: number;
  pointSize?: number;
  digits?: number;
  maxSpreadPoints?: number;
  strategyMode?: StrategyMode;
  fedStance?: FedStance;
  safeHavenRisk?: SafeHavenRisk;
  calendarEvents?: EconomicEvent[];
  tickAnalyzer?: TickMicrostructureAnalyzer;
  stateStore?: SqliteStateStore;
  expectedDecision: DecisionVerdict;
  expectedLabelIncludes?: string;
  expectedGuardTag?: string;
  expectedRiskPercent?: number;
  extraAssertions?: (ctx: {
    analisa: DecisionValidationResult;
    live: LiveAdvisory;
    analisaHtml: string;
    liveHtml: string;
    priceHtml: string;
    riskHtml: string;
  }) => ParityCheckAssertion[];
}

export async function runCrossCommandParityScenario(
  cfg: SnapshotScenarioConfig
): Promise<ScenarioParityReport> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `parity-${cfg.id}-`));
  const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
  macroStore.setFedStance(cfg.fedStance ?? 'NEUTRAL');
  macroStore.setSafeHavenRisk(cfg.safeHavenRisk ?? 'NORMAL');

  const modeStore = new StrategyModeStore(path.join(tmpDir, 'mode.json'));
  modeStore.setMode(cfg.strategyMode ?? 'balanced');

  const calendarService = new EconomicCalendarService({
    injectedEvents: cfg.calendarEvents ?? [],
  });
  const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
  const tickAnalyzer = cfg.tickAnalyzer ?? new TickMicrostructureAnalyzer();
  const pointSize = cfg.pointSize ?? 0.01;
  const digits = cfg.digits ?? (pointSize <= 0.0015 ? 3 : 2);
  const maxSpreadPoints = cfg.maxSpreadPoints ?? 45;
  const equityUsd = cfg.equityUsd ?? 1000;
  const riskPercent = cfg.riskPercent ?? 1.0;

  // Two fresh validator instances sharing identical state ensure Auto-Signal cooldown never suppresses Analisa or vice versa
  const autoValidator = new DecisionValidator({
    dxyProvider,
    macroStore,
    calendarService,
    strategyModeStore: modeStore,
    tickAnalyzer,
    stateStore: cfg.stateStore,
    cooldownMinutes: 30,
  });
  const onDemandValidator = new DecisionValidator({
    dxyProvider,
    macroStore,
    calendarService,
    strategyModeStore: modeStore,
    tickAnalyzer,
    cooldownMinutes: 30,
  });

  const decisionInput: DecisionInput = {
    symbol: cfg.tick.symbol,
    tick: cfg.tick,
    d1Candles: cfg.d1,
    h4Candles: cfg.h4,
    h1Candles: cfg.h1,
    m15Candles: cfg.m15,
    m5Candles: cfg.m5,
    equityUsd,
    riskPercent,
    pointSize,
    digits,
    maxSpreadPoints,
    nowMs: cfg.nowMs,
  };

  // 1. Auto-Signal & 2. /analisa
  const autoCheck = await autoValidator.evaluateForAutoSignal(decisionInput);
  const analisa = await onDemandValidator.validate(decisionInput);
  const feedSnapshot = new FeedHealthMonitor({
    providerName: 'mt5_bridge',
    symbol: cfg.tick.symbol,
    startedAtMs: cfg.nowMs,
  }).getSnapshot();
  const analisaHtml = formatAnalisaMessage(analisa, pointSize, feedSnapshot, maxSpreadPoints);

  // 3. /live (Single Source of Truth)
  const live = buildLiveAdvisoryFromValidation(analisa, {
    m15Candles: cfg.m15,
    pointSize,
    digits,
  });
  const liveHtml = formatLiveMonitorMessage(live, 5, feedSnapshot, cfg.nowMs);

  // 4. /price (Unified H4/H1 S/R + VWAP on closed candles)
  const priceOverview = buildMarketOverview(cfg.tick, cfg.m15, cfg.h1, cfg.h4, {
    nowMs: cfg.nowMs,
    digits,
    pointSize,
  });
  const vwapCtx = computeIntradayVwapContext({
    m15Candles: cfg.m15,
    d1Candles: cfg.d1,
    currentPrice: cfg.tick.bid,
    nowMs: cfg.nowMs,
    digits,
  });
  const priceHtml = formatPriceMessage(priceOverview, feedSnapshot, cfg.nowMs, {
    session: evaluateTradingSession(cfg.nowMs),
    vwapContext: vwapCtx,
    tickMicrostructure: tickAnalyzer.analyze({
      maxSpreadPoints,
      fallbackSpreadPoints: cfg.tick.spreadPoints,
      pointSize,
      nowMs: cfg.nowMs,
    }),
  });

  // 5. /chart (QuickChart payload using H4/H1 S/R & active trade levels)
  const chartTradeLevels =
    (analisa.decision === 'BUY' || analisa.decision === 'SELL') && analisa.signal
      ? {
          side: analisa.signal.side,
          entry: analisa.signal.entry,
          stopLoss: analisa.signal.stopLoss,
          takeProfit1: analisa.signal.takeProfit1,
        }
      : analisa.decision === 'WAIT_RETEST' && analisa.retestPlan
        ? {
            side: analisa.retestPlan.side,
            entry: analisa.retestPlan.idealEntry,
            stopLoss: analisa.retestPlan.stopLoss,
            takeProfit1: analisa.retestPlan.takeProfit1,
          }
        : null;

  const chartService = new QuickChartService();
  const chartCfg = chartService.buildChartConfig({
    symbol: cfg.tick.symbol,
    timeframe: 'M15',
    candles: cfg.m15,
    h4Candles: cfg.h4,
    h1Candles: cfg.h1,
    nowMs: cfg.nowMs,
    digits,
    referencePrice: cfg.tick.bid,
    nearestSupport: analisa.technical.sr.nearestSupport,
    nearestResistance: analisa.technical.sr.nearestResistance,
    tradeLevels: chartTradeLevels,
  }) as { data: { datasets: Array<{ label?: string }> } };

  const chartCfgAutoSr = chartService.buildChartConfig({
    symbol: cfg.tick.symbol,
    timeframe: 'M15',
    candles: cfg.m15,
    h4Candles: cfg.h4,
    h1Candles: cfg.h1,
    nowMs: cfg.nowMs,
    digits,
    referencePrice: cfg.tick.bid,
  }) as { data: { datasets: Array<{ label?: string }> } };

  const chartSupport = toChartLabelNumber(chartCfgAutoSr.data.datasets, 'Support H4/H1');
  const chartResistance = toChartLabelNumber(chartCfgAutoSr.data.datasets, 'Resistance H4/H1');
  const chartEntry = toChartLabelNumber(chartCfg.data.datasets, 'Entry ');
  const chartSl = toChartLabelNumber(chartCfg.data.datasets, 'SL ');
  const chartTp1 = toChartLabelNumber(chartCfg.data.datasets, 'TP1 ');

  // 6. /risk calculator consistency check (closed M15 candles)
  const closedM15ForRisk = getClosedCandlesForTimeframe(cfg.m15, TIMEFRAME_MS.M15, cfg.nowMs);
  const atrForRisk =
    getLatestDefined(calculateATR(closedM15ForRisk, STRATEGY_CONFIG.indicators.atrPeriod)) ??
    STRATEGY_CONFIG.risk.slFallbackMinUsd;
  const riskCalc = calculateLotSize({
    equityUsd,
    riskPercent,
    slDistancePrice: atrForRisk * STRATEGY_CONFIG.risk.slFallbackAtrMultiplier,
    contractSize: 100,
    minLot: 0.01,
    maxLot: 50,
    lotStep: 0.01,
  });
  const riskHtml = formatRiskMessage(equityUsd, riskPercent, atrForRisk, pointSize, riskCalc);

  const autoVerdict = autoCheck.validation.decision;
  const analisaVerdict = analisa.decision;
  const liveExpectedAction: LiveAdvisory['action'] =
    analisaVerdict === 'BUY' ? 'BUY' : analisaVerdict === 'SELL' ? 'SELL' : 'WAIT';

  const assertions: ParityCheckAssertion[] = [];

  assertions.push({
    name: 'Direction Parity (Auto-Signal === /analisa === /live)',
    passed: autoVerdict === analisaVerdict && live.action === liveExpectedAction,
    detail: `Auto=${autoVerdict}, /analisa=${analisaVerdict}, /live=${live.action}`,
  });

  assertions.push({
    name: 'Expected Scenario Verdict',
    passed: analisaVerdict === cfg.expectedDecision,
    detail: `Expected=${cfg.expectedDecision}, Actual=${analisaVerdict} (${analisa.decisionLabel})`,
  });

  if (cfg.expectedLabelIncludes) {
    assertions.push({
      name: 'Expected Decision Label & /live Sync',
      passed:
        analisa.decisionLabel.includes(cfg.expectedLabelIncludes) &&
        (liveHtml.includes(cfg.expectedLabelIncludes) ||
          analisaHtml.includes(cfg.expectedLabelIncludes)),
      detail: `Label="${analisa.decisionLabel}", expected substring="${cfg.expectedLabelIncludes}"`,
    });
  }

  if (cfg.expectedGuardTag) {
    assertions.push({
      name: 'Live Guardrail Tag Parity',
      passed: live.quantMeta?.guardTag === cfg.expectedGuardTag,
      detail: `Expected=${cfg.expectedGuardTag}, Actual=${live.quantMeta?.guardTag ?? 'NONE'}`,
    });
  }

  if (cfg.expectedRiskPercent !== undefined) {
    assertions.push({
      name: 'Effective Risk % Parity',
      passed: analisa.effectiveRiskPercent === cfg.expectedRiskPercent,
      detail: `Expected=${cfg.expectedRiskPercent}%, Actual=${analisa.effectiveRiskPercent}%`,
    });
  }

  const allGatesGreen =
    analisa.gate1Calendar.passed &&
    analisa.gate2TrendAndMacro.passed &&
    analisa.gate3EntryPoint.passed &&
    analisa.gate4Risk.passed;
  assertions.push({
    name: '4-Gate Coherence (never 4 green gates with WAIT_AND_SEE)',
    passed: analisaVerdict !== 'WAIT_AND_SEE' || !allGatesGreen,
    detail: `Verdict=${analisaVerdict}, Gates=[${analisa.gate1Calendar.passed},${analisa.gate2TrendAndMacro.passed},${analisa.gate3EntryPoint.passed},${analisa.gate4Risk.passed}]`,
  });

  const supA = analisa.technical.sr.nearestSupport;
  const supL = live.overview.nearestSupport;
  const supP = priceOverview.nearestSupport;
  const resA = analisa.technical.sr.nearestResistance;
  const resL = live.overview.nearestResistance;
  const resP = priceOverview.nearestResistance;

  const roundNullable = (v: number | null) => (v !== null ? roundPrice(v, 2) : null);
  assertions.push({
    name: 'S/R Parity (/analisa === /live === /price === /chart)',
    passed:
      roundNullable(supA) === roundNullable(supL) &&
      roundNullable(supA) === roundNullable(supP) &&
      roundNullable(supA) === roundNullable(chartSupport) &&
      roundNullable(resA) === roundNullable(resL) &&
      roundNullable(resA) === roundNullable(resP) &&
      roundNullable(resA) === roundNullable(chartResistance),
    detail: `Sup=[${supA}/${supL}/${supP}/${chartSupport}] Res=[${resA}/${resL}/${resP}/${chartResistance}]`,
  });

  if ((analisaVerdict === 'BUY' || analisaVerdict === 'SELL') && analisa.signal && analisa.risk) {
    const tradeParityOk =
      live.plan !== null &&
      live.plan.entry === analisa.signal.entry &&
      live.plan.stopLoss === analisa.signal.stopLoss &&
      live.plan.takeProfit1 === analisa.signal.takeProfit1 &&
      live.plan.rrr === analisa.signal.rrr &&
      chartEntry === analisa.signal.entry &&
      chartSl === analisa.signal.stopLoss &&
      chartTp1 === analisa.signal.takeProfit1 &&
      analisaHtml.includes(analisa.signal.entry.toFixed(digits)) &&
      liveHtml.includes(live.plan.entry.toFixed(digits));

    assertions.push({
      name: 'Trade Plan Parity (Entry/SL/TP1/RRR across Auto, /analisa, /live, /chart)',
      passed: tradeParityOk,
      detail: `Entry=${analisa.signal.entry}/${live.plan?.entry}/${chartEntry}, SL=${analisa.signal.stopLoss}/${live.plan?.stopLoss}/${chartSl}, TP1=${analisa.signal.takeProfit1}/${live.plan?.takeProfit1}/${chartTp1}`,
    });
  }

  assertions.push({
    name: '/risk Output Integrity (Valid Lot & RRR)',
    passed: riskCalc.recommendedLot >= 0.01 && riskHtml.includes('Rekomendasi Lot'),
    detail: `CalcLot=${riskCalc.recommendedLot.toFixed(2)}`,
  });

  if (cfg.extraAssertions) {
    assertions.push(
      ...cfg.extraAssertions({
        analisa,
        live,
        analisaHtml,
        liveHtml,
        priceHtml,
        riskHtml,
      })
    );
  }

  fs.rmSync(tmpDir, { recursive: true, force: true });

  const failedAssertions = assertions.filter((a) => !a.passed);
  const allPassed = failedAssertions.length === 0;
  const summaryReason = allPassed
    ? `${analisa.decisionLabel} (Score ${analisa.confluenceScore.total}/100, Risk ${analisa.effectiveRiskPercent}%)`
    : failedAssertions.map((f) => `${f.name}: ${f.detail}`).join(' | ');

  return {
    id: cfg.id,
    title: cfg.title,
    passed: allPassed,
    autoDecision: autoVerdict,
    analisaDecision: analisaVerdict,
    liveAction: live.action,
    expectedDecision: cfg.expectedDecision,
    decisionLabel: analisa.decisionLabel,
    supportAnalisa: supA,
    supportLive: supL,
    supportPrice: supP,
    supportChart: chartSupport,
    resistanceAnalisa: resA,
    resistanceLive: resL,
    resistancePrice: resP,
    resistanceChart: chartResistance,
    assertions,
    summaryReason,
  };
}

function buildCleanBullishFixtures(nowMs: number) {
  const d1 = makeSwingWaveAnchored(50, 2400, 3.0, TIMEFRAME_MS.D1, 10, nowMs);
  const h4 = makeSwingWaveAnchored(60, 2540, 1.8, TIMEFRAME_MS.H4, 8, nowMs);
  const h1 = makeSwingWaveAnchored(80, 2610, 0.5, TIMEFRAME_MS.H1, 4, nowMs);
  h1[70] = { timeMs: h1[70].timeMs, open: 2648, high: 2649, low: 2647, close: 2647.5, volume: 400 };
  h1[71] = { timeMs: h1[71].timeMs, open: 2647.5, high: 2648, low: 2646, close: 2646.5, volume: 400 };
  h1[72] = { timeMs: h1[72].timeMs, open: 2646.5, high: 2647, low: 2645.0, close: 2646.0, volume: 500 };
  h1[73] = { timeMs: h1[73].timeMs, open: 2646.0, high: 2649, low: 2646.0, close: 2648.5, volume: 450 };
  h1[74] = { timeMs: h1[74].timeMs, open: 2648.5, high: 2651, low: 2648.0, close: 2650.0, volume: 450 };

  const m15 = makeSwingWaveAnchored(80, 2658, -0.15, TIMEFRAME_MS.M15, 1.2, nowMs);
  m15[77] = { timeMs: m15[77].timeMs, open: 2648.0, high: 2648.5, low: 2645.2, close: 2645.6, volume: 600 };
  m15[78] = { timeMs: m15[78].timeMs, open: 2645.3, high: 2649.5, low: 2645.0, close: 2649.0, volume: 900 };
  m15[79] = { timeMs: m15[79].timeMs, open: 2649.0, high: 2649.5, low: 2648.5, close: 2649.1, volume: 100 };

  return { d1, h4, h1, m15 };
}

function buildCleanBearishFixtures(nowMs: number) {
  const d1 = makeSwingWaveAnchored(50, 2850, -3.0, TIMEFRAME_MS.D1, 10, nowMs);
  const h4 = makeSwingWaveAnchored(60, 2760, -1.8, TIMEFRAME_MS.H4, 8, nowMs);
  const h1 = makeSwingWaveAnchored(80, 2685, -0.5, TIMEFRAME_MS.H1, 4, nowMs);
  h1[70] = { timeMs: h1[70].timeMs, open: 2649.0, high: 2650.0, low: 2648.0, close: 2649.5, volume: 400 };
  h1[71] = { timeMs: h1[71].timeMs, open: 2649.5, high: 2651.5, low: 2649.0, close: 2651.0, volume: 400 };
  h1[72] = { timeMs: h1[72].timeMs, open: 2651.0, high: 2653.0, low: 2650.5, close: 2651.5, volume: 500 }; // Pivot High 2653.0
  h1[73] = { timeMs: h1[73].timeMs, open: 2651.5, high: 2651.8, low: 2648.5, close: 2649.0, volume: 450 };
  h1[74] = { timeMs: h1[74].timeMs, open: 2649.0, high: 2649.5, low: 2647.0, close: 2647.5, volume: 450 };

  const m15 = makeSwingWaveAnchored(80, 2640, 0.15, TIMEFRAME_MS.M15, 1.2, nowMs);
  m15[77] = { timeMs: m15[77].timeMs, open: 2649.2, high: 2652.8, low: 2649.0, close: 2652.4, volume: 600 };
  m15[78] = { timeMs: m15[78].timeMs, open: 2652.6, high: 2653.0, low: 2648.2, close: 2648.6, volume: 950 };
  m15[79] = { timeMs: m15[79].timeMs, open: 2648.6, high: 2649.0, low: 2648.2, close: 2648.7, volume: 100 };

  return { d1, h4, h1, m15 };
}

export async function runDecisionParitySuite(): Promise<ParityAuditSuiteReport> {
  const scenarios: ScenarioParityReport[] = [];

  // SKENARIO 1: Clean Bullish Pullback (London Killzone 15:25 WIB)
  const t1525Wib = Date.parse('2026-12-04T08:25:05Z');
  const bull1 = buildCleanBullishFixtures(t1525Wib);
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S1_CLEAN_BULLISH',
      title: '1. Clean Bullish Pullback (London Killzone)',
      nowMs: t1525Wib,
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t1525Wib },
      d1: bull1.d1,
      h4: bull1.h4,
      h1: bull1.h1,
      m15: bull1.m15,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      expectedDecision: 'BUY',
      expectedRiskPercent: 1,
    })
  );

  // SKENARIO 2: Clean Bearish Pullback (NY Overlap 20:25 WIB)
  const t2025Wib = Date.parse('2026-12-04T13:25:05Z');
  const bear2 = buildCleanBearishFixtures(t2025Wib);
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S2_CLEAN_BEARISH',
      title: '2. Clean Bearish Pullback (NY Overlap Killzone)',
      nowMs: t2025Wib,
      tick: { symbol: 'XAUUSD', bid: 2648.7, ask: 2648.92, spreadPoints: 22, timestampMs: t2025Wib },
      d1: bear2.d1,
      h4: bear2.h4,
      h1: bear2.h1,
      m15: bear2.m15,
      fedStance: 'HAWKISH',
      strategyMode: 'balanced',
      expectedDecision: 'SELL',
      expectedRiskPercent: 1,
    })
  );

  // SKENARIO 3: Liquidity Sweep PDL + Reversal BUY (far H4/H1 S/R at ~3693 must NOT falsely mark overextended)
  const tSweepMs = Date.parse('2026-12-04T08:30:05Z');
  const t0500Wib = Date.parse('2026-12-03T22:00:00Z');
  const pdlSweepLevel = 3720.0;
  const m15Sweep: Candle[] = Array.from({ length: 80 }, (_, i) => {
    const idxTime =
      Math.floor(tSweepMs / TIMEFRAME_MS.M15) * TIMEFRAME_MS.M15 - (79 - i) * TIMEFRAME_MS.M15;
    const isToday = idxTime >= t0500Wib;
    const up = i % 2 === 0;
    return {
      timeMs: idxTime,
      open: isToday ? (up ? 3719.2 : 3721.2) : 3705.0,
      high: isToday ? 3722.2 : 3708.0,
      low: isToday ? 3718.5 : 3702.0,
      close: isToday ? (up ? 3721.2 : 3719.2) : 3706.0,
      volume: 500,
    };
  });
  m15Sweep[77] = { timeMs: m15Sweep[77].timeMs, open: 3722.0, high: 3722.2, low: 3719.8, close: 3720.1, volume: 600 };
  m15Sweep[78] = { timeMs: m15Sweep[78].timeMs, open: 3720.0, high: 3722.5, low: 3718.6, close: 3722.1, volume: 1100 };
  const d1Sweep = makeSwingWaveAnchored(50, 3800, -1.5, TIMEFRAME_MS.D1, 8, tSweepMs);
  // Anchor completed D1 bar low at exact PDL 3720.0
  const d1TodayKeyStart = t0500Wib;
  for (let i = 0; i < d1Sweep.length; i++) {
    if (d1Sweep[i].timeMs < d1TodayKeyStart && (i + 1 >= d1Sweep.length || d1Sweep[i + 1].timeMs >= d1TodayKeyStart)) {
      d1Sweep[i] = { ...d1Sweep[i], high: 3755.0, low: pdlSweepLevel, close: 3732.0 };
      break;
    }
  }
  const h4Sweep = makeSwingWaveAnchored(60, 3680, 0.35, TIMEFRAME_MS.H4, 5, tSweepMs);
  const h1Sweep = makeSwingWaveAnchored(80, 3680, 0.25, TIMEFRAME_MS.H1, 3, tSweepMs);
  h1Sweep[72] = { timeMs: h1Sweep[72].timeMs, open: 3698, high: 3699, low: 3693.0, close: 3696.0, volume: 500 };

  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S3_LIQUIDITY_SWEEP_PDL',
      title: '3. Liquidity Sweep PDL + Reversal BUY',
      nowMs: tSweepMs,
      tick: { symbol: 'XAUUSD', bid: 3722.0, ask: 3722.2, spreadPoints: 20, timestampMs: tSweepMs },
      d1: d1Sweep,
      h4: h4Sweep,
      h1: h1Sweep,
      m15: m15Sweep,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      expectedDecision: 'BUY',
      expectedRiskPercent: 0.5,
      extraAssertions: ({ analisa }) => [
        {
          name: 'PDL Liquidity Sweep Confirmed & Not Overextended',
          passed:
            analisa.technical.liquiditySweep.confirmed &&
            analisa.technical.liquiditySweep.side === 'BUY' &&
            !analisa.overextension.isOverextended,
          detail: `Sweep=${analisa.technical.liquiditySweep.sweptLevel}, detail=${analisa.technical.liquiditySweep.detail}`,
        },
      ],
    })
  );

  // SKENARIO 4: Early Impulse Expansion (15:25 WIB London Killzone + 5s periodic polling surge)
  const m15Early: Candle[] = [];
  for (let i = 0; i < 38; i++) {
    const t = Date.parse('2026-12-03T23:00:00Z') + i * TIMEFRAME_MS.M15;
    const isAsian = i <= 31;
    m15Early.push({
      timeMs: t,
      open: isAsian ? 3638.5 : 3639.0,
      high: isAsian ? 3642.0 : 3641.2,
      low: isAsian ? 3636.0 : 3637.5,
      close: isAsian ? 3639.2 : 3639.8,
      volume: 500,
    });
  }
  m15Early.push({
    timeMs: Date.parse('2026-12-04T08:15:00Z'),
    open: 3639.8,
    high: 3644.5,
    low: 3639.5,
    close: 3644.2,
    volume: 850,
  });
  const m5Start = Date.parse('2026-12-04T08:20:00Z') - 29 * TIMEFRAME_MS.M5;
  const m5Early: Candle[] = Array.from({ length: 29 }, (_, i) => {
    const inCompression = i >= 23;
    const half = inCompression ? 0.55 : 1.15;
    return {
      timeMs: m5Start + i * TIMEFRAME_MS.M5,
      open: 3639.2,
      high: 3639.2 + half,
      low: i === 22 ? 3635.4 : 3639.2 - half,
      close: 3639.6,
      volume: inCompression ? 400 : 500,
    };
  });
  m5Early.push({
    timeMs: Date.parse('2026-12-04T08:20:00Z'),
    open: 3640.6,
    high: 3643.8,
    low: 3640.2,
    close: 3643.5,
    volume: 1650,
  });
  const earlyTickAnalyzer = new TickMicrostructureAnalyzer(300);
  // Simulate uniform 5-second polling: quiet 14 mins (+-0.03), sharp surge across last 60s
  for (let secAgo = 900; secAgo > 60; secAgo -= 5) {
    const j = ((secAgo / 5) % 2 === 0 ? 1 : -1) * 0.03;
    earlyTickAnalyzer.recordTick({
      bid: 3640.0 + j,
      ask: 3640.2 + j,
      spreadPoints: 20,
      timestampMs: t1525Wib - secAgo * 1000,
    });
  }
  for (let secAgo = 60; secAgo >= 0; secAgo -= 5) {
    const step = ((60 - secAgo) / 60) * 3.5;
    earlyTickAnalyzer.recordTick({
      bid: 3640.0 + step,
      ask: 3640.2 + step,
      spreadPoints: 20,
      timestampMs: t1525Wib - secAgo * 1000,
    });
  }
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S4_EARLY_IMPULSE',
      title: '4. Early Impulse Expansion (15:25 WIB, 5s Poll)',
      nowMs: t1525Wib,
      tick: { symbol: 'XAUUSD', bid: 3643.5, ask: 3643.7, spreadPoints: 20, timestampMs: t1525Wib },
      d1: makeSwingWaveAnchored(40, 3600, 0.8, TIMEFRAME_MS.D1, 8.0, t1525Wib - TIMEFRAME_MS.D1),
      h4: makeSwingWaveAnchored(60, 3620, 0.25, TIMEFRAME_MS.H4, 4.5, t1525Wib - TIMEFRAME_MS.H4),
      h1: makeSwingWaveAnchored(80, 3628, 0.12, TIMEFRAME_MS.H1, 3.2, t1525Wib - TIMEFRAME_MS.H1),
      m15: m15Early,
      m5: m5Early,
      tickAnalyzer: earlyTickAnalyzer,
      strategyMode: 'balanced',
      expectedDecision: 'BUY',
      expectedLabelIncludes: 'EARLY IMPULSE BUY',
      expectedGuardTag: 'EARLY_IMPULSE',
      expectedRiskPercent: 0.5,
    })
  );

  // SKENARIO 5: Overextended Pucuk (+3.0+ ATR above VWAP -> WAIT_AND_SEE / OVEREXTENDED)
  const t1540Wib = Date.parse('2026-12-04T08:40:05Z');
  const m15Ov: Candle[] = Array.from({ length: 38 }, (_, i) => ({
    timeMs: Date.parse('2026-12-03T23:00:00Z') + i * TIMEFRAME_MS.M15,
    open: 3638,
    high: 3641,
    low: 3636,
    close: 3639,
    volume: 500,
  }));
  m15Ov.push({
    timeMs: Date.parse('2026-12-04T08:30:00Z'),
    open: 3642,
    high: 3696,
    low: 3641,
    close: 3695,
    volume: 1800,
  });
  m15Ov.push({
    timeMs: Date.parse('2026-12-04T08:45:00Z'),
    open: 3695,
    high: 3697,
    low: 3694,
    close: 3696,
    volume: 200,
  });
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S5_OVEREXTENDED_PUCUK_STRICT',
      title: '5. Overextended Pucuk (+3+ ATR, Strictly Held)',
      nowMs: t1540Wib,
      tick: { symbol: 'XAUUSD', bid: 3696.0, ask: 3696.2, spreadPoints: 20, timestampMs: t1540Wib },
      d1: makeSwingWaveAnchored(40, 3550, 2.5, TIMEFRAME_MS.D1, 10, t1540Wib),
      h4: makeSwingWaveAnchored(60, 3600, 1.2, TIMEFRAME_MS.H4, 6, t1540Wib),
      h1: makeSwingWaveAnchored(80, 3605, 0.5, TIMEFRAME_MS.H1, 3.6, t1540Wib),
      m15: m15Ov,
      fedStance: 'DOVISH',
      strategyMode: 'strict',
      expectedDecision: 'WAIT_AND_SEE',
      expectedGuardTag: 'OVEREXTENDED',
      extraAssertions: ({ analisa, analisaHtml, liveHtml }) => [
        {
          name: 'Overextension Guard Active (>= 2.5 ATR) across /analisa & /live',
          passed:
            analisa.overextension.isOverextended &&
            analisa.overextension.maxDirectionalAtr >= 2.5 &&
            analisaHtml.includes('OVEREXTENDED') &&
            liveHtml.includes('OVEREXTENDED'),
          detail: `MaxAtr=${analisa.overextension.maxDirectionalAtr}, blocked=${analisa.overextension.blockedSide}`,
        },
      ],
    })
  );
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S5B_OVEREXTENDED_BALANCED_NO_CHASING',
      title: '5B. Overextended Pucuk (Balanced No-Chasing)',
      nowMs: t1540Wib,
      tick: { symbol: 'XAUUSD', bid: 3696.0, ask: 3696.2, spreadPoints: 20, timestampMs: t1540Wib },
      d1: makeSwingWaveAnchored(40, 3550, 2.5, TIMEFRAME_MS.D1, 10, t1540Wib),
      h4: makeSwingWaveAnchored(60, 3600, 1.2, TIMEFRAME_MS.H4, 6, t1540Wib),
      h1: makeSwingWaveAnchored(80, 3605, 0.5, TIMEFRAME_MS.H1, 3.6, t1540Wib),
      m15: m15Ov,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      expectedDecision: 'WAIT_RETEST',
      expectedGuardTag: 'OVEREXTENDED',
      extraAssertions: ({ analisa, live }) => [
        {
          name: 'Balanced Mode Blocks Direct BUY & Forces OVEREXTENDED Guard',
          passed:
            analisa.signal === null &&
            live.action === 'WAIT' &&
            analisa.overextension.isOverextended,
          detail: `Decision=${analisa.decision}, LiveAction=${live.action}`,
        },
      ],
    })
  );

  // SKENARIO 6A & 6B: Rollover Blackout (04:30 WIB) & Dead Market
  const t0430Wib = Date.parse('2026-12-03T21:30:00Z');
  const rollBull = buildCleanBullishFixtures(t0430Wib);
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S6A_ROLLOVER_BLACKOUT',
      title: '6A. Rollover Blackout (04:30 WIB)',
      nowMs: t0430Wib,
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t0430Wib },
      d1: rollBull.d1,
      h4: rollBull.h4,
      h1: rollBull.h1,
      m15: rollBull.m15,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      expectedDecision: 'WAIT_AND_SEE',
      extraAssertions: ({ analisa }) => [
        {
          name: 'Session Rollover Blackout Active',
          passed: analisa.session.session === 'ROLLOVER_BLACKOUT' && analisa.session.isBlackout,
          detail: `Session=${analisa.session.session}`,
        },
      ],
    })
  );

  // Normal ATR (~6.0) on earlier 60 bars, then sudden flat contraction (< 0.5x SMA50 ATR) on recent 20 bars
  const deadM15 = makeSwingWaveAnchored(80, 2650, 0.0, TIMEFRAME_MS.M15, 0.05, t1525Wib).map(
    (c, idx) =>
      idx < 60
        ? { ...c, high: c.open + 3.2, low: c.open - 3.2 }
        : { ...c, high: c.close + 0.08, low: c.close - 0.08 }
  );
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S6B_DEAD_MARKET',
      title: '6B. Dead Market (ATR < Min Threshold)',
      nowMs: t1525Wib,
      tick: { symbol: 'XAUUSD', bid: 2650.0, ask: 2650.2, spreadPoints: 20, timestampMs: t1525Wib },
      d1: bull1.d1,
      h4: bull1.h4,
      h1: bull1.h1,
      m15: deadM15,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      expectedDecision: 'WAIT_AND_SEE',
      extraAssertions: ({ analisa }) => [
        {
          name: 'Dead Market Volatility Regime Blocked',
          passed: analisa.technical.volatilityRegime.isDeadMarket,
          detail: analisa.technical.volatilityRegime.detail,
        },
      ],
    })
  );

  // SKENARIO 7: Full 4-Phase News Timeline around 20:30 WIB (NFP) + T-15m SL+ Reminder Once Across Restart
  const nfpReleaseMs = Date.parse('2026-12-04T13:30:00Z'); // 20:30 WIB
  const nfpEvents: EconomicEvent[] = [
    {
      id: 'nfp-parity-2030',
      title: 'Non-Farm Employment Change (NFP)',
      country: 'USD',
      impact: 'High',
      timeMs: nfpReleaseMs,
      timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
    },
  ];
  const nfpTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-nfp-db-'));
  const nfpDbPath = path.join(nfpTmpDir, 'bot-state.db');
  const nfpStore1 = new SqliteStateStore(nfpDbPath);

  // 7A: 18:30 WIB (T-120m) -> PRE-NEWS POSITIONING BUY (Risk 0.5%) & persisted in SQLite
  const t1830Wib = nfpReleaseMs - 120 * 60_000;
  const f1830 = buildCleanBullishFixtures(t1830Wib);
  // Ensure Intraday VWAP is below 2649.0 on the NFP trading day
  const f1830Vwap = f1830.m15.map((c, idx) =>
    idx < 77 ? { ...c, open: 2645.0, high: 2646.5, low: 2644.0, close: 2645.5 } : c
  );
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S7A_PRE_NEWS_1830',
      title: '7A. News Phase 0 — PRE-NEWS POSITIONING (18:30 WIB)',
      nowMs: t1830Wib,
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t1830Wib },
      d1: f1830.d1,
      h4: f1830.h4,
      h1: f1830.h1,
      m15: f1830Vwap,
      fedStance: 'DOVISH',
      calendarEvents: nfpEvents,
      stateStore: nfpStore1,
      strategyMode: 'balanced',
      expectedDecision: 'BUY',
      expectedLabelIncludes: 'PRE-NEWS POSITIONING BUY',
      expectedGuardTag: 'PRE_NEWS_POSITIONING',
      expectedRiskPercent: 0.5,
      extraAssertions: () => {
        const saved = nfpStore1.listPreNewsSignals();
        return [
          {
            name: 'Pre-News Signal Persisted to SQLite',
            passed: saved.length === 1 && saved[0].direction === 'BUY',
            detail: `StoredCount=${saved.length}`,
          },
        ];
      },
    })
  );

  // 7B: 20:00 WIB (T-30m) -> PRE_NEWS_CUTOFF
  const t2000Wib = nfpReleaseMs - 30 * 60_000;
  const f2000 = buildCleanBullishFixtures(t2000Wib);
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S7B_PRE_NEWS_CUTOFF_2000',
      title: '7B. News Phase 1A — PRE-NEWS CUTOFF (20:00 WIB)',
      nowMs: t2000Wib,
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t2000Wib },
      d1: f2000.d1,
      h4: f2000.h4,
      h1: f2000.h1,
      m15: f2000.m15,
      fedStance: 'DOVISH',
      calendarEvents: nfpEvents,
      strategyMode: 'balanced',
      expectedDecision: 'WAIT_AND_SEE',
      expectedGuardTag: 'PRE_NEWS_CUTOFF',
    })
  );

  // 7C: 20:15 WIB (T-15m) -> NEWS_BLACKOUT + T-15m SL+ Reminder fired exactly 1x even after restart
  const t2015Wib = nfpReleaseMs - 15 * 60_000;
  nfpStore1.close();
  const nfpStoreAfterRestart = new SqliteStateStore(nfpDbPath);
  let reminderSentCount = 0;
  await dispatchPendingPreNewsReminders({
    stateStore: nfpStoreAfterRestart,
    nowMs: t2015Wib,
    tick: { symbol: 'XAUUSD', bid: 2652.0, ask: 2652.2, spreadPoints: 25, timestampMs: t2015Wib },
    sendReminder: async () => {
      reminderSentCount += 1;
    },
  });
  await dispatchPendingPreNewsReminders({
    stateStore: nfpStoreAfterRestart,
    nowMs: t2015Wib + 10_000,
    sendReminder: async () => {
      reminderSentCount += 1;
    },
  });
  const f2015 = buildCleanBullishFixtures(t2015Wib);
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S7C_NEWS_BLACKOUT_2015',
      title: '7C. News Phase 1B — BLACKOUT + T-15m SL+ (20:15 WIB)',
      nowMs: t2015Wib,
      tick: { symbol: 'XAUUSD', bid: 2652.0, ask: 2652.2, spreadPoints: 25, timestampMs: t2015Wib },
      d1: f2015.d1,
      h4: f2015.h4,
      h1: f2015.h1,
      m15: f2015.m15,
      calendarEvents: nfpEvents,
      strategyMode: 'balanced',
      expectedDecision: 'WAIT_AND_SEE',
      expectedGuardTag: 'NEWS_BLACKOUT',
      extraAssertions: () => [
        {
          name: 'T-15m Break-Even Reminder Sent Exactly 1x After Restart',
          passed: reminderSentCount === 1,
          detail: `ReminderCount=${reminderSentCount}`,
        },
      ],
    })
  );
  nfpStoreAfterRestart.close();
  fs.rmSync(nfpTmpDir, { recursive: true, force: true });

  // 7D: 20:38 WIB (T+8m) -> POST-NEWS MOMENTUM BUY (0.5% risk)
  const t2038Wib = nfpReleaseMs + 8 * 60_000;
  const m15Post: Candle[] = Array.from({ length: 32 }, (_, i) => ({
    timeMs: Date.parse('2026-12-04T06:00:00Z') + i * TIMEFRAME_MS.M15,
    open: 3638,
    high: 3641.5,
    low: 3635.5,
    close: 3639.0,
    volume: 500,
  }));
  const m5Post: Candle[] = [
    ...Array.from({ length: 16 }, (_, i) => ({
      timeMs: nfpReleaseMs - (16 - i) * TIMEFRAME_MS.M5,
      open: 3638.5,
      high: 3641.0,
      low: 3636.5,
      close: 3639.0,
      volume: 450,
    })),
    {
      timeMs: nfpReleaseMs,
      open: 3639.2,
      high: 3646.0,
      low: 3639.0,
      close: 3645.2,
      volume: 2100,
    },
  ];
  const postMicro = new TickMicrostructureAnalyzer(300);
  for (let i = 0; i < 6; i++) {
    postMicro.recordTick({
      bid: 3644.8 + i * 0.08,
      ask: 3645.0 + i * 0.08,
      spreadPoints: 20,
      timestampMs: t2038Wib - (6 - i) * 20_000,
    });
  }
  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S7D_POST_NEWS_2038',
      title: '7D. News Phase 2 — POST-NEWS MOMENTUM (20:38 WIB)',
      nowMs: t2038Wib,
      tick: { symbol: 'XAUUSD', bid: 3645.2, ask: 3645.4, spreadPoints: 20, timestampMs: t2038Wib },
      d1: makeSwingWaveAnchored(50, 3550, 1.5, TIMEFRAME_MS.D1, 8, t2038Wib),
      h4: makeSwingWaveAnchored(60, 3600, 0.7, TIMEFRAME_MS.H4, 5, t2038Wib),
      h1: makeSwingWaveAnchored(80, 3610, 0.35, TIMEFRAME_MS.H1, 3.8, t2038Wib),
      m15: m15Post,
      m5: m5Post,
      calendarEvents: nfpEvents,
      tickAnalyzer: postMicro,
      strategyMode: 'balanced',
      expectedDecision: 'BUY',
      expectedLabelIncludes: 'POST-NEWS MOMENTUM BUY',
      expectedGuardTag: 'POST_NEWS_MOMENTUM',
      expectedRiskPercent: 0.5,
    })
  );

  // SKENARIO 8: 3-Decimal Broker Normalization (pointSize=0.001, spread 250 raw pts = $0.25) + MT5 Bridge Offset + DST
  const micro3Dec = new TickMicrostructureAnalyzer(300);
  for (let i = 5; i >= 0; i--) {
    micro3Dec.recordTick(
      {
        bid: 2648.95 + (5 - i) * 0.01,
        ask: 2649.2 + (5 - i) * 0.01,
        spreadPoints: 250,
        timestampMs: t1525Wib - i * 10_000,
      },
      0.001
    );
  }
  const bridge = new Mt5BridgeMarketDataProvider({
    host: '127.0.0.1',
    port: 0,
    apiKey: 'parity-key',
    symbol: 'XAUUSD',
    pointSize: 0.001,
    defaultEquityUsd: 1000,
  });
  const handleReq = (
    bridge as unknown as {
      handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
    }
  ).handleRequest.bind(bridge);
  const nowReal = Date.now();
  const offsetHoursReal = getMt5ServerUtcOffsetHours(nowReal);
  const offsetMsReal = offsetHoursReal * 3600_000;
  const closedM15Utc = Math.floor((nowReal - TIMEFRAME_MS.M15) / TIMEFRAME_MS.M15) * TIMEFRAME_MS.M15;
  await handleReq(
    createMockHttpReq({
      method: 'POST',
      url: '/api/mt5/tick',
      headers: { 'x-api-key': 'parity-key' },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        bid: 2649.005,
        ask: 2649.255,
        spreadPoints: 250,
        pointSize: 0.001,
        digits: 3,
        serverTimeMs: nowReal + offsetMsReal,
      }),
    }),
    createMockHttpRes().res
  );
  await handleReq(
    createMockHttpReq({
      method: 'POST',
      url: '/api/mt5/candles',
      headers: { 'x-api-key': 'parity-key' },
      body: JSON.stringify({
        symbol: 'XAUUSD',
        timeframe: 'M15',
        candles: [
          {
            timeMs: closedM15Utc + offsetMsReal,
            open: 2648.1,
            high: 2649.5,
            low: 2647.9,
            close: 2649.1,
            volume: 600,
          },
        ],
      }),
    }),
    createMockHttpRes().res
  );
  const bridgeCandles = await bridge.getCandles('M15', 5);
  const bridgeClosedCount = getClosedCandlesForTimeframe(
    bridgeCandles,
    TIMEFRAME_MS.M15,
    nowReal
  ).length;
  const decOffsetOk = getMt5ServerUtcOffsetHours(Date.parse('2026-12-04T12:00:00Z')) === 2;
  const julOffsetOk = getMt5ServerUtcOffsetHours(Date.parse('2026-07-15T12:00:00Z')) === 3;

  scenarios.push(
    await runCrossCommandParityScenario({
      id: 'S8_BROKER_3DEC_OFFSET',
      title: '8. Broker 3-Desimal (0.001) + MT5 Offset & DST',
      nowMs: t1525Wib,
      tick: {
        symbol: 'XAUUSD',
        bid: 2649.005,
        ask: 2649.255,
        spreadPoints: 250,
        timestampMs: t1525Wib,
      },
      d1: bull1.d1,
      h4: bull1.h4,
      h1: bull1.h1,
      m15: bull1.m15,
      pointSize: 0.001,
      digits: 3,
      fedStance: 'DOVISH',
      strategyMode: 'balanced',
      tickAnalyzer: micro3Dec,
      expectedDecision: 'BUY',
      expectedRiskPercent: 1,
      extraAssertions: ({ analisa }) => [
        {
          name: '3-Dec Spread Normalized (250 raw -> 25 std pts) & No False Block',
          passed:
            analisa.risk !== null &&
            analisa.risk.spreadPoints === 25 &&
            !analisa.tickMicrostructure.isSpreadAnomaly,
          detail: `StdSpread=${analisa.risk?.spreadPoints ?? 'N/A'}`,
        },
        {
          name: 'MT5 Bridge Offset & Closed-Bar No-Double-Cut & DST',
          passed:
            bridgeCandles[0]?.timeMs === closedM15Utc &&
            bridgeClosedCount === 1 &&
            decOffsetOk &&
            julOffsetOk,
          detail: `BridgeUtcMatch=${bridgeCandles[0]?.timeMs === closedM15Utc}, ClosedKept=${bridgeClosedCount}, Dec=+2:${decOffsetOk}, Jul=+3:${julOffsetOk}`,
        },
      ],
    })
  );

  // PILAR 3: Anti-Repainting Stability (Extreme mutations inside currently forming candle MUST NOT repaint closed indicators or flip BUY -> SELL)
  const tmpRepaintDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parity-repaint-'));
  const repaintMacro = new MacroContextStore(path.join(tmpRepaintDir, 'macro.json'));
  repaintMacro.setFedStance('DOVISH');
  const repaintMode = new StrategyModeStore(path.join(tmpRepaintDir, 'mode.json'));
  repaintMode.setMode('balanced');
  const repaintValidator = new DecisionValidator({
    dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
    macroStore: repaintMacro,
    calendarService: new EconomicCalendarService({ injectedEvents: [] }),
    strategyModeStore: repaintMode,
    cooldownMinutes: 30,
  });

  const baseRes = await repaintValidator.validate({
    symbol: 'XAUUSD',
    tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t1525Wib },
    d1Candles: bull1.d1,
    h4Candles: bull1.h4,
    h1Candles: bull1.h1,
    m15Candles: bull1.m15,
    equityUsd: 1000,
    riskPercent: 1.0,
    pointSize: 0.01,
    maxSpreadPoints: 45,
    nowMs: t1525Wib,
  });

  const extremeRedFormingM15: Candle[] = [
    ...bull1.m15.slice(0, -1),
    {
      timeMs: bull1.m15[bull1.m15.length - 1].timeMs, // Same open forming candle window
      open: 2655.0,
      high: 2665.0,
      low: 2620.0,
      close: 2622.0, // Violent temporary intra-bar drop before close
      volume: 4500,
    },
  ];
  const mutatedSameTick = await repaintValidator.validate({
    symbol: 'XAUUSD',
    tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: t1525Wib + 5000 },
    d1Candles: bull1.d1,
    h4Candles: bull1.h4,
    h1Candles: bull1.h1,
    m15Candles: extremeRedFormingM15,
    equityUsd: 1000,
    riskPercent: 1.0,
    pointSize: 0.01,
    maxSpreadPoints: 45,
    nowMs: t1525Wib + 5000,
  });

  const mutatedLowerTick = await repaintValidator.validate({
    symbol: 'XAUUSD',
    tick: { symbol: 'XAUUSD', bid: 2646.5, ask: 2646.7, spreadPoints: 20, timestampMs: t1525Wib + 8000 },
    d1Candles: bull1.d1,
    h4Candles: bull1.h4,
    h1Candles: bull1.h1,
    m15Candles: extremeRedFormingM15,
    equityUsd: 1000,
    riskPercent: 1.0,
    pointSize: 0.01,
    maxSpreadPoints: 45,
    nowMs: t1525Wib + 8000,
  });

  fs.rmSync(tmpRepaintDir, { recursive: true, force: true });

  const technicalFieldsIdentical =
    baseRes.technical.candidateSide === mutatedSameTick.technical.candidateSide &&
    baseRes.technical.tier2Direction === mutatedSameTick.technical.tier2Direction &&
    baseRes.technical.m15Rsi14 === mutatedSameTick.technical.m15Rsi14 &&
    baseRes.technical.atr14 === mutatedSameTick.technical.atr14 &&
    baseRes.technical.bullishPattern === mutatedSameTick.technical.bullishPattern &&
    baseRes.technical.bearishPattern === mutatedSameTick.technical.bearishPattern &&
    baseRes.technical.vwapContext.vwap === mutatedSameTick.technical.vwapContext.vwap &&
    baseRes.technical.candidateSide === mutatedLowerTick.technical.candidateSide &&
    baseRes.technical.tier2Direction === mutatedLowerTick.technical.tier2Direction;

  const antiRepaintPassed =
    baseRes.decision === 'BUY' &&
    mutatedSameTick.decision === 'BUY' &&
    mutatedLowerTick.decision !== 'SELL' &&
    technicalFieldsIdentical;

  const scenarioPassedCount = scenarios.filter((s) => s.passed).length;
  const totalChecks = scenarios.length + 1;
  const totalPassed = scenarioPassedCount + (antiRepaintPassed ? 1 : 0);

  return {
    generatedAtIso: new Date().toISOString(),
    totalPassed,
    totalChecks,
    allPassed: totalPassed === totalChecks,
    scenarios,
    antiRepainting: {
      passed: antiRepaintPassed,
      baselineDecision: baseRes.decision,
      mutatedFormingDecisionSameTick: mutatedSameTick.decision,
      mutatedFormingDecisionLowerTick: mutatedLowerTick.decision,
      technicalFieldsIdentical,
      detail: `Baseline=${baseRes.decision}, MutatedSameTick=${mutatedSameTick.decision}, MutatedLowerTick=${mutatedLowerTick.decision}, ClosedIndicatorsIdentical=${technicalFieldsIdentical}`,
    },
  };
}

export function formatParityAuditTable(report: ParityAuditSuiteReport): string {
  const lines: string[] = [
    '====================================================================================',
    '  XAU/USD BOT FINAL PARITY & QUANTITATIVE VALIDATION SUITE (STRICT READ-ONLY v1)',
    '====================================================================================',
    `Passed: ${report.totalPassed}/${report.totalChecks} checks`,
    '',
    'Status | Scenario                                       | Auto / Analisa / Live | S/R Match | Notes',
    '-------|------------------------------------------------|-----------------------|-----------|------',
  ];

  for (const s of report.scenarios) {
    const status = s.passed ? 'PASS  ' : 'FAIL  ';
    const title = s.title.padEnd(46, ' ').slice(0, 46);
    const dirCol = `${s.autoDecision} / ${s.analisaDecision} / ${s.liveAction}`
      .padEnd(21, ' ')
      .slice(0, 21);
    const srOk = s.assertions.find((a) => a.name.startsWith('S/R Parity'))?.passed ? 'YES      ' : 'NO       ';
    lines.push(`${status} | ${title} | ${dirCol} | ${srOk} | ${s.summaryReason}`);
  }

  lines.push(
    `${report.antiRepainting.passed ? 'PASS  ' : 'FAIL  '} | Pilar 3: Anti-Repainting (Forming Candle)      | Base=${report.antiRepainting.baselineDecision} -> ${report.antiRepainting.mutatedFormingDecisionSameTick}/${report.antiRepainting.mutatedFormingDecisionLowerTick}  | ${report.antiRepainting.technicalFieldsIdentical ? 'IDENTICAL' : 'DRIFT    '} | ${report.antiRepainting.detail}`
  );
  lines.push('====================================================================================');
  return lines.join('\n');
}

async function main(): Promise<void> {
  const report = await runDecisionParitySuite();
  console.log(formatParityAuditTable(report));
  if (!report.allPassed) {
    for (const s of report.scenarios.filter((x) => !x.passed)) {
      console.error(`\n[FAIL] ${s.id}:`);
      for (const a of s.assertions.filter((x) => !x.passed)) {
        console.error(`  - ${a.name}: ${a.detail}`);
      }
    }
    if (!report.antiRepainting.passed) {
      console.error(`\n[FAIL] Anti-Repainting: ${report.antiRepainting.detail}`);
    }
    process.exitCode = 1;
  }
}

const isEntrypoint =
  Boolean(process.argv[1]) &&
  path.basename(process.argv[1]).startsWith('validateDecisionParity');

if (isEntrypoint) {
  void main();
}
