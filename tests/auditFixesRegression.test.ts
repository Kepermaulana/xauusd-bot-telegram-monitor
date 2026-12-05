import fs from 'node:fs';
import type http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import {
  formatLiveMonitorMessage,
  formatRiskMessage,
  formatSignalMessage,
} from '../src/bot/formatters.js';
import { TelegramTradingBot } from '../src/bot/TelegramBot.js';
import { QuickChartService } from '../src/chart/QuickChartService.js';
import { loadConfig } from '../src/config/env.js';
import { AlertManager } from '../src/engine/AlertManager.js';
import { DecisionValidator } from '../src/engine/decisionValidator.js';
import {
  EconomicCalendarService,
  evaluateBlackoutWindow,
} from '../src/engine/economicCalendar.js';
import { analyzeForensicWindow } from '../src/engine/forensicAnalyzer.js';
import { evaluateFundamental } from '../src/engine/fundamentalAnalyzer.js';
import {
  evaluateEarlyImpulseBreakout,
  evaluateOverextensionGuard,
} from '../src/engine/impulseBreakout.js';
import { buildLiveAdvisoryFromValidation } from '../src/engine/liveAdvisory.js';
import { MacroContextStore } from '../src/engine/macroContextStore.js';
import { evaluatePreNewsPositioning } from '../src/engine/preNewsPositioning.js';
import { calculateLotSize } from '../src/engine/RiskCalculator.js';
import { validateTradeRisk } from '../src/engine/riskEngine.js';
import { evaluateTradingSession } from '../src/engine/sessionFilter.js';
import { StrategyModeStore } from '../src/engine/strategyModeStore.js';
import { analyzeTechnicalStage } from '../src/engine/technicalAnalyzer.js';
import { TickMicrostructureAnalyzer } from '../src/engine/tickMicrostructureAnalyzer.js';
import { SignalDispatcher } from '../src/engine/TradeSignal.js';
import { computeIntradayVwapContext, getServerTradingDayKey } from '../src/indicators/vwapCalculator.js';
import { DxyProvider } from '../src/providers/dxyProvider.js';
import { FeedHealthMonitor } from '../src/providers/feedHealthMonitor.js';
import {
  Candle,
  getClosedCandlesForTimeframe,
  MarketTick,
  TIMEFRAME_MS,
} from '../src/providers/IMarketDataProvider.js';
import { MockMarketDataProvider } from '../src/providers/MockMarketDataProvider.js';
import { Mt5BridgeMarketDataProvider } from '../src/providers/Mt5BridgeMarketDataProvider.js';
import { SqliteStateStore } from '../src/storage/SqliteStateStore.js';
import {
  getMt5ServerClockParts,
  getMt5ServerUtcOffsetHours,
} from '../src/utils/timeNormalizer.js';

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

describe('Audit Fixes Regression Suite', () => {
  it('auto-normalizes legacy server-time MT5 Bridge candles to UTC without double-shifting utcNormalized payloads', async () => {
    const bridge = new Mt5BridgeMarketDataProvider({
      host: '127.0.0.1',
      port: 0,
      apiKey: 'secret-key',
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
    });
    const internalHandle = (
      bridge as unknown as {
        handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void>;
      }
    ).handleRequest.bind(bridge);

    const nowMs = Date.now();
    const serverOffsetMs = 2 * 3600_000;

    // 1. Legacy uncompiled EA tick & M15 bar in GMT+2 server time
    const tickRes = createMockHttpRes();
    await internalHandle(
      createMockHttpReq({
        method: 'POST',
        url: '/api/mt5/tick',
        headers: { 'x-api-key': 'secret-key' },
        body: JSON.stringify({
          symbol: 'XAUUSD',
          bid: 3750.0,
          ask: 3750.25,
          spreadPoints: 25,
          serverTimeMs: nowMs + serverOffsetMs,
          equity: 1500,
        }),
      }),
      tickRes.res
    );
    expect(tickRes.getResult().statusCode).toBe(200);

    const closedBarUtcMs = Math.floor((nowMs - TIMEFRAME_MS.M15) / TIMEFRAME_MS.M15) * TIMEFRAME_MS.M15;
    const legacyCandleRes = createMockHttpRes();
    await internalHandle(
      createMockHttpReq({
        method: 'POST',
        url: '/api/mt5/candles',
        headers: { 'x-api-key': 'secret-key' },
        body: JSON.stringify({
          symbol: 'XAUUSD',
          timeframe: 'M15',
          candles: [
            {
              timeMs: closedBarUtcMs + serverOffsetMs,
              open: 3748,
              high: 3751,
              low: 3747,
              close: 3750.5,
              volume: 700,
            },
          ],
        }),
      }),
      legacyCandleRes.res
    );
    expect(legacyCandleRes.getResult().statusCode).toBe(200);
    const m15Stored = await bridge.getCandles('M15', 10);
    expect(m15Stored[0].timeMs).toBe(closedBarUtcMs);

    // 2. Recompiled EA sending utcNormalized: true must NEVER double-shift
    const h1BarUtcMs = Math.floor((nowMs - TIMEFRAME_MS.H1) / TIMEFRAME_MS.H1) * TIMEFRAME_MS.H1;
    const utcCandleRes = createMockHttpRes();
    await internalHandle(
      createMockHttpReq({
        method: 'POST',
        url: '/api/mt5/candles',
        headers: { 'x-api-key': 'secret-key' },
        body: JSON.stringify({
          symbol: 'XAUUSD',
          timeframe: 'H1',
          utcNormalized: true,
          utcOffsetSec: 7200,
          candles: [
            {
              timeMs: h1BarUtcMs,
              open: 3745,
              high: 3752,
              low: 3744,
              close: 3750,
              volume: 1200,
            },
          ],
        }),
      }),
      utcCandleRes.res
    );
    expect(utcCandleRes.getResult().statusCode).toBe(200);
    const h1Stored = await bridge.getCandles('H1', 10);
    expect(h1Stored[0].timeMs).toBe(h1BarUtcMs);
    expect(getClosedCandlesForTimeframe(m15Stored, TIMEFRAME_MS.M15, nowMs)).toHaveLength(1);
  });

  it('handles DST GMT+2 winter vs GMT+3 summer server rollover and selects exact completed D1 bar for PDH/PDL even on Shift-1 feeds', () => {
    const winterMs = Date.parse('2026-12-04T12:00:00Z');
    const summerMs = Date.parse('2026-07-15T12:00:00Z');
    expect(getMt5ServerUtcOffsetHours(winterMs)).toBe(2);
    expect(getMt5ServerUtcOffsetHours(summerMs)).toBe(3);

    // 2026-07-14T21:15:00Z = 00:15 MT5 (GMT+3 DST) on 2026-07-15 (04:15 WIB)
    const summerRolloverMs = Date.parse('2026-07-14T21:15:00Z');
    expect(getMt5ServerClockParts(summerRolloverMs).dateKey).toBe('2026-07-15');
    expect(getServerTradingDayKey(summerRolloverMs)).toBe('2026-07-15');

    // Shift-1 MT5 Bridge D1 array has ONLY completed bars [day - 2, day - 1] (no today bar)
    const todayStartUtcMs = Date.parse('2026-07-14T21:00:00Z');
    const nowSummer = Date.parse('2026-07-15T08:10:00Z');
    const d1Shift1Only: Candle[] = [
      {
        timeMs: todayStartUtcMs - 2 * TIMEFRAME_MS.D1,
        open: 3690,
        high: 3710,
        low: 3680,
        close: 3705,
        volume: 1000,
      },
      {
        timeMs: todayStartUtcMs - TIMEFRAME_MS.D1, // Yesterday completed D1 bar (PDH=3777, PDL=3722)
        open: 3705,
        high: 3777.5,
        low: 3722.25,
        close: 3750,
        volume: 1500,
      },
    ];
    const m15Summer: Candle[] = [
      {
        timeMs: todayStartUtcMs + TIMEFRAME_MS.M15,
        open: 3750,
        high: 3755,
        low: 3749,
        close: 3754,
        volume: 500,
      },
    ];

    const vwapCtx = computeIntradayVwapContext({
      m15Candles: m15Summer,
      d1Candles: d1Shift1Only,
      currentPrice: 3754,
      nowMs: nowSummer,
    });
    expect(vwapCtx.pdh).toBe(3777.5);
    expect(vwapCtx.pdl).toBe(3722.25);
  });

  it('prevents counter-trend M15 sharpBearish from flipping h4H1Bullish tier2Direction to SELL and uses VWAP sweep anchor', async () => {
    const nowMs = Date.parse('2026-12-04T08:30:05Z'); // London Killzone
    const d1 = makeSwingWaveAnchored(50, 3550, 2.5, TIMEFRAME_MS.D1, 8, nowMs);
    const h4 = makeSwingWaveAnchored(60, 3600, 1.5, TIMEFRAME_MS.H4, 6, nowMs);
    const h1 = makeSwingWaveAnchored(80, 3650, 0.5, TIMEFRAME_MS.H1, 3, nowMs);

    // M15 drops sharply on one recent bar (sharpBearish) despite H4+H1 UPTREND
    const m15 = makeSwingWaveAnchored(80, 3700, 0.1, TIMEFRAME_MS.M15, 1.0, nowMs);
    m15[76] = { timeMs: m15[76].timeMs, open: 3710, high: 3718, low: 3709, close: 3717, volume: 600 };
    m15[77] = { timeMs: m15[77].timeMs, open: 3717, high: 3717.5, low: 3707, close: 3708, volume: 700 };
    m15[78] = { timeMs: m15[78].timeMs, open: 3708, high: 3709, low: 3703, close: 3704, volume: 800 };
    m15[79] = { timeMs: m15[79].timeMs, open: 3704, high: 3705, low: 3703.5, close: 3704.2, volume: 100 };

    const tech = analyzeTechnicalStage({
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      currentPrice: 3704.2,
      nowMs,
    });
    expect(tech.h4Structure.trend).toBe('UPTREND');
    expect(tech.h1Structure.trend).toBe('UPTREND');
    expect(tech.tier2Direction).not.toBe('SELL');
    expect(tech.tier2Direction).toBe('BUY');

    // Also verify VWAP Sweep + Reversal BUY uses swept VWAP level as anchor (not rejected as overextended against far H4 support)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-vwap-anchor-'));
    const macroStore = new MacroContextStore(path.join(tmpDir, 'macro.json'));
    macroStore.setFedStance('DOVISH');
    const modeStore = new StrategyModeStore(path.join(tmpDir, 'mode.json'));
    modeStore.setMode('balanced');

    const t0500Wib = Date.parse('2026-12-03T22:00:00Z');
    const m15Vwap: Candle[] = Array.from({ length: 80 }, (_, i) => {
      const idxTime = Math.floor(nowMs / TIMEFRAME_MS.M15) * TIMEFRAME_MS.M15 - (79 - i) * TIMEFRAME_MS.M15;
      const isToday = idxTime >= t0500Wib;
      const up = i % 2 === 0;
      return {
        timeMs: idxTime,
        open: isToday ? (up ? 3719.0 : 3721.0) : 3705.0,
        high: isToday ? 3722.0 : 3708.0,
        low: isToday ? 3718.0 : 3702.0,
        close: isToday ? (up ? 3721.0 : 3719.0) : 3706.0,
        volume: 500,
      };
    });
    // Far H1/H4 support around ~3693-3705 (pure HH/HL uptrend, far below 3722.2)
    const h4Far = makeSwingWaveAnchored(60, 3680, 0.35, TIMEFRAME_MS.H4, 5, nowMs);
    const h1FarSupport = makeSwingWaveAnchored(80, 3680, 0.25, TIMEFRAME_MS.H1, 3, nowMs);
    h1FarSupport[72] = {
      timeMs: h1FarSupport[72].timeMs,
      open: 3698,
      high: 3699,
      low: 3693.0,
      close: 3696.0,
      volume: 500,
    };
    const d1Side = makeSwingWaveAnchored(50, 3800, -1.5, TIMEFRAME_MS.D1, 8, nowMs); // D1 downtrend -> forces Tier 2 path
    // Bar 78 sweeps below Intraday VWAP (~3720.0) down to 3718.6 (-$1.40) and closes Bullish Engulfing at 3722.1
    m15Vwap[77] = {
      timeMs: m15Vwap[77].timeMs,
      open: 3722.0,
      high: 3722.2,
      low: 3719.8,
      close: 3720.1,
      volume: 600,
    };
    m15Vwap[78] = {
      timeMs: m15Vwap[78].timeMs,
      open: 3720.0,
      high: 3722.4,
      low: 3718.6,
      close: 3722.1,
      volume: 1100,
    };

    const validator = new DecisionValidator({
      dxyProvider: new DxyProvider({ dataProviderType: 'mock' }),
      macroStore,
      calendarService: new EconomicCalendarService({ injectedEvents: [] }),
      strategyModeStore: modeStore,
      cooldownMinutes: 30,
    });
    const sweepRes = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 3722.0, ask: 3722.2, spreadPoints: 20, timestampMs: nowMs },
      d1Candles: d1Side,
      h4Candles: h4Far,
      h1Candles: h1FarSupport,
      m15Candles: m15Vwap,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs,
    });

    expect(sweepRes.technical.liquiditySweep.confirmed).toBe(true);
    expect(sweepRes.technical.liquiditySweep.side).toBe('BUY');
    expect(sweepRes.decision).toBe('BUY');
    expect(sweepRes.signal).not.toBeNull();
    // Strict consistency: WAIT & SEE must never appear with all 4 gates marked PASSED
    const tier1Check = await validator.validate({
      symbol: 'XAUUSD',
      tick: { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: nowMs },
      d1Candles: makeSwingWaveAnchored(50, 2400, 3.0, TIMEFRAME_MS.D1, 10, nowMs),
      h4Candles: makeSwingWaveAnchored(60, 2540, 1.8, TIMEFRAME_MS.H4, 8, nowMs),
      h1Candles: makeSwingWaveAnchored(80, 2610, 0.5, TIMEFRAME_MS.H1, 4, nowMs),
      m15Candles: makeSwingWaveAnchored(80, 2645, 0.05, TIMEFRAME_MS.M15, 1.0, nowMs),
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      strategyMode: 'strict',
      nowMs,
    });
    if (tier1Check.decision === 'WAIT_AND_SEE') {
      const allGreen =
        tier1Check.gate1Calendar.passed &&
        tier1Check.gate2TrendAndMacro.passed &&
        tier1Check.gate3EntryPoint.passed &&
        tier1Check.gate4Risk.passed;
      expect(allGreen).toBe(false);
    }

    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('detects Early Impulse tick velocity under steady 5-second periodic polling and aligns preNews VWAP boundary / NFP priority', () => {
    const analyzer = new TickMicrostructureAnalyzer(300);
    const nowMs = Date.parse('2026-12-04T08:25:05Z');

    // Feed 15 minutes of strictly constant 5-second periodic polling (12 ticks/min constantly)
    // Quiet first 14 mins (+-0.05 noise), then sharp $3.60 breakout surge during last 60s
    for (let secAgo = 900; secAgo > 60; secAgo -= 5) {
      const jitter = ((secAgo / 5) % 2 === 0 ? 1 : -1) * 0.04;
      analyzer.recordTick({
        bid: 3700.0 + jitter,
        ask: 3700.2 + jitter,
        spreadPoints: 20,
        timestampMs: nowMs - secAgo * 1000,
      });
    }
    for (let secAgo = 60; secAgo >= 0; secAgo -= 5) {
      const surge = ((60 - secAgo) / 60) * 3.6;
      analyzer.recordTick({
        bid: 3700.0 + surge,
        ask: 3700.2 + surge,
        spreadPoints: 20,
        timestampMs: nowMs - secAgo * 1000,
      });
    }

    const snap = analyzer.analyze({ maxSpreadPoints: 45, nowMs });
    expect(snap.ticksLast60s).toBeGreaterThanOrEqual(12);
    // Old frequency-only ratio would be 1.00; price displacement speed velocity triggers Aktif!
    expect(snap.velocityRatio).toBeGreaterThanOrEqual(1.2);
    expect(snap.velocityLabel).toBe('Aktif');

    // Also verify NFP beats Average Hourly Earnings when released simultaneously at 20:30 WIB
    const nfpTime = Date.parse('2026-12-04T13:30:00Z');
    const cal = evaluateBlackoutWindow(
      [
        {
          id: 'ahe',
          title: 'Average Hourly Earnings m/m',
          country: 'USD',
          impact: 'High',
          timeMs: nfpTime,
          timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
        },
        {
          id: 'nfp',
          title: 'Non-Farm Employment Change',
          country: 'USD',
          impact: 'High',
          timeMs: nfpTime,
          timeWib: '2026-12-04 20:30:00 WIB (15:30 MT5)',
        },
      ],
      nfpTime - 90 * 60_000
    );
    expect(cal.activePreNewsPositioningEvents[0].title).toBe('Non-Farm Employment Change');

    // Verify Early Impulse also handles M5 volume expansion cleanly when tick buffer has < 3 samples
    const m5Start = Date.parse('2026-12-04T08:20:00Z') - 25 * TIMEFRAME_MS.M5;
    const m5: Candle[] = Array.from({ length: 25 }, (_, i) => ({
      timeMs: m5Start + i * TIMEFRAME_MS.M5,
      open: 3640,
      high: i >= 20 ? 3640.5 : 3641.2,
      low: i >= 20 ? 3639.5 : 3638.8,
      close: 3640.1,
      volume: 400,
    }));
    m5.push({
      timeMs: Date.parse('2026-12-04T08:20:00Z'),
      open: 3640.2,
      high: 3643.8,
      low: 3640.0,
      close: 3643.4,
      volume: 1200, // 3x avg volume
    });
    const earlyRes = evaluateEarlyImpulseBreakout({
      tick: { symbol: 'XAUUSD', bid: 3643.4, ask: 3643.6, spreadPoints: 20, timestampMs: nowMs },
      m5Candles: m5,
      m15Candles: makeSwingWaveAnchored(30, 3638, 0.05, TIMEFRAME_MS.M15, 0.5, nowMs),
      h1Candles: makeSwingWaveAnchored(60, 3630, 0.2, TIMEFRAME_MS.H1, 2.5, nowMs),
      vwapContext: {
        vwap: 3640.0,
        distanceFromVwapUsd: 3.4,
        pricePosition: 'ABOVE',
        pdh: 3660,
        pdl: 3620,
        asianHigh: 3642.0,
        asianLow: 3638.0,
        candlesUsedForVwap: 20,
      },
      sr: {
        zoneTolerance: 1.4,
        supports: [3636],
        resistances: [3642.0],
        nearestSupport: 3636,
        nearestResistance: 3642.0,
        isAtSupport: false,
        isAtResistance: false,
      },
      liquiditySweep: { confirmed: false, side: null, sweptLevel: null, penetrationUsd: 0, detail: '' },
      tickMicrostructure: new TickMicrostructureAnalyzer().analyze({ maxSpreadPoints: 45, nowMs }),
      fundamental: evaluateFundamental({ price: 100, previousClose: 100, changePercent: 0, trend: 'NEUTRAL', source: 'mock', fetchedAtMs: nowMs }, { fedStance: 'NEUTRAL', safeHavenRisk: 'NORMAL', updatedAtWib: '' }),
      session: evaluateTradingSession(nowMs),
      overextension: evaluateOverextensionGuard({
        price: 3643.4,
        h1Candles: makeSwingWaveAnchored(60, 3630, 0.2, TIMEFRAME_MS.H1, 2.5, nowMs),
        m15Candles: makeSwingWaveAnchored(30, 3638, 0.05, TIMEFRAME_MS.M15, 0.5, nowMs),
        vwapContext: {
          vwap: 3640.0,
          distanceFromVwapUsd: 3.4,
          pricePosition: 'ABOVE',
          pdh: 3660,
          pdl: 3620,
          asianHigh: 3642.0,
          asianLow: 3638.0,
          candlesUsedForVwap: 20,
        },
        session: evaluateTradingSession(nowMs),
        nowMs,
      }),
      maxSpreadPoints: 45,
      nowMs,
    });
    expect(earlyRes.triggered).toBe(true);
    expect(earlyRes.side).toBe('BUY');

    // Verify preNewsPositioning accepts bid === vwap boundary
    const preNewsTech = analyzeTechnicalStage({
      d1Candles: makeSwingWaveAnchored(50, 3550, 2.5, TIMEFRAME_MS.D1, 8, nowMs),
      h4Candles: makeSwingWaveAnchored(60, 3600, 1.5, TIMEFRAME_MS.H4, 6, nowMs),
      h1Candles: makeSwingWaveAnchored(80, 3620, 0.6, TIMEFRAME_MS.H1, 3, nowMs),
      m15Candles: makeSwingWaveAnchored(80, 3640, 0.1, TIMEFRAME_MS.M15, 1, nowMs),
      currentPrice: 3645,
      nowMs,
    });
    if (preNewsTech.vwapContext.vwap !== null) {
      const eqRes = evaluatePreNewsPositioning({
        activePreNewsEvents: [
          {
            id: 'cpi',
            title: 'CPI m/m',
            country: 'USD',
            impact: 'High',
            timeMs: nowMs + 90 * 60_000,
            timeWib: '2026-12-04 17:00:00 WIB (12:00 MT5)',
          },
        ],
        tick: {
          symbol: 'XAUUSD',
          bid: preNewsTech.vwapContext.vwap,
          ask: preNewsTech.vwapContext.vwap + 0.2,
          spreadPoints: 20,
          timestampMs: nowMs,
        },
        technical: preNewsTech,
        tickMicrostructure: snap,
        overextension: {
          isOverextended: false,
          blockedSide: null,
          h1Atr14: 5,
          vwapAtrDistance: 0,
          sessionOpenPrice: null,
          sessionOpenAtrDistance: 0,
          maxDirectionalAtr: 0,
          banner: null,
        },
        vwapEvaluation: null,
        microCheck: null,
        maxSpreadPoints: 45,
        nowMs,
      });
      expect(eqRes.rejectReason ?? '').not.toMatch(/sisi yang salah terhadap VWAP/);
    }
  });

  it('normalizes 3-decimal XAUUSD brokers (pointSize=0.001) and flags minLot risk clamp clearly', () => {
    // 3-decimal broker: bid 3750.123, ask 3750.373 -> spread $0.25 = 250 raw pts = 25 standard pts (<= 45)
    const micro3Dec = new TickMicrostructureAnalyzer();
    const nowMs = Date.now();
    micro3Dec.recordTick(
      { bid: 3750.123, ask: 3750.373, spreadPoints: 250, timestampMs: nowMs },
      0.001
    );
    const snap3Dec = micro3Dec.analyze({ maxSpreadPoints: 45, pointSize: 0.001, nowMs });
    expect(snap3Dec.currentSpreadPoints).toBe(25);
    expect(snap3Dec.isSpreadAnomaly).toBe(false);

    const risk3Dec = validateTradeRisk({
      side: 'BUY',
      bid: 3750.123,
      ask: 3750.373,
      spreadPoints: 250,
      maxSpreadPoints: 45,
      atr14: 3.5,
      supportLevel: 3746.125,
      resistanceLevel: 3790.0,
      equityUsd: 1000,
      riskPercent: 1,
      pointSize: 0.001,
      digits: 3,
    });
    expect(risk3Dec.passed).toBe(true);
    expect(risk3Dec.spreadPoints).toBe(25);
    expect(risk3Dec.entry).toBe(3750.373);
    expect(risk3Dec.digits).toBe(3);

    // Small account $150, 0.5% risk ($0.75) on $6 SL -> rawLot = 0.00125 -> clamped to 0.01 ($6 risk = 4.0%)
    const clampedLot = calculateLotSize({
      equityUsd: 150,
      riskPercent: 0.5,
      slDistancePrice: 6.0,
    });
    expect(clampedLot.recommendedLot).toBe(0.01);
    expect(clampedLot.minLotClamped).toBe(true);
    expect(clampedLot.actualRiskPercent).toBe(4);

    const riskMsg = formatRiskMessage(150, 0.5, 4.0, 0.01, clampedLot);
    expect(riskMsg).toContain('risiko aktual');
    expect(riskMsg).toContain('4.00%');
  });

  it('synchronizes /live with DecisionValidator, deduplicates identical status, recovers from Telegram 48h edit error, syncs /chart H4/H1 + levels, and fixes /forensic upper bound & TP2 label', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'live-sync-test-'));
    const dbPath = path.join(tmpDir, 'bot.db');
    const store = new SqliteStateStore(dbPath);
    const config = {
      ...loadConfig({
        BOT_MODE: 'READ_ONLY',
        DATA_PROVIDER: 'mock',
        TELEGRAM_BOT_TOKEN: '123456:TEST_TOKEN',
        ALLOWED_TELEGRAM_CHAT_ID: '999999',
        LIVE_MONITOR_ENABLED: 'true',
        LIVE_UPDATE_INTERVAL_MS: '3000',
      }),
      liveUpdateIntervalMs: 0,
    };

    const provider = new MockMarketDataProvider({
      symbol: 'XAUUSD',
      pointSize: 0.01,
      defaultEquityUsd: 1000,
    });
    const macroStore = new MacroContextStore(undefined, store);
    macroStore.setFedStance('DOVISH');
    const modeStore = new StrategyModeStore(undefined, store);
    const calendarService = new EconomicCalendarService({ injectedEvents: [] });
    const dxyProvider = new DxyProvider({ dataProviderType: 'mock' });
    const validator = new DecisionValidator({
      dxyProvider,
      macroStore,
      calendarService,
      strategyModeStore: modeStore,
      stateStore: store,
      cooldownMinutes: 30,
    });

    const nowMs = Date.parse('2026-12-04T08:35:05Z');
    const d1 = makeSwingWaveAnchored(50, 2400, 3.0, TIMEFRAME_MS.D1, 10, nowMs);
    const h4 = makeSwingWaveAnchored(60, 2540, 1.8, TIMEFRAME_MS.H4, 8, nowMs);
    const h1 = makeSwingWaveAnchored(80, 2610, 0.5, TIMEFRAME_MS.H1, 4, nowMs);
    h1[72] = { timeMs: h1[72].timeMs, open: 2646.5, high: 2647, low: 2645.0, close: 2646.0, volume: 500 };
    const m15 = makeSwingWaveAnchored(80, 2658, -0.15, TIMEFRAME_MS.M15, 1.2, nowMs);
    m15[77] = { timeMs: m15[77].timeMs, open: 2648.0, high: 2648.5, low: 2645.2, close: 2645.6, volume: 600 };
    m15[78] = { timeMs: m15[78].timeMs, open: 2645.3, high: 2649.5, low: 2645.0, close: 2649.0, volume: 900 };
    m15[79] = { timeMs: m15[79].timeMs, open: 2649.0, high: 2649.5, low: 2648.5, close: 2649.1, volume: 100 };

    const tick: MarketTick = { symbol: 'XAUUSD', bid: 2649.0, ask: 2649.2, spreadPoints: 20, timestampMs: nowMs };
    const validation = await validator.validate({
      symbol: 'XAUUSD',
      tick,
      d1Candles: d1,
      h4Candles: h4,
      h1Candles: h1,
      m15Candles: m15,
      equityUsd: 1000,
      riskPercent: 1.0,
      pointSize: 0.01,
      maxSpreadPoints: 45,
      nowMs,
    });

    const advisory = buildLiveAdvisoryFromValidation(validation, {
      m15Candles: m15,
      pointSize: 0.01,
      digits: 2,
    });
    expect(advisory.overview.nearestSupport).toBe(validation.technical.sr.nearestSupport);
    expect(advisory.overview.nearestResistance).toBe(validation.technical.sr.nearestResistance);
    expect(advisory.quantMeta?.confluenceScore).toBe(validation.confluenceScore.total);
    const liveHtml = formatLiveMonitorMessage(advisory, 5);
    expect(liveHtml).toContain(`Confluence Score: <b>${validation.confluenceScore.total}/100</b>`);

    // Verify TelegramTradingBot syncLiveMonitor dedup & 48h "message can't be edited" recovery
    const feedMonitor = new FeedHealthMonitor({ providerName: 'mock', symbol: 'XAUUSD', stateStore: store });
    const bot = new TelegramTradingBot({
      config,
      provider,
      chartService: new QuickChartService(),
      alertManager: new AlertManager(store),
      dispatcher: new SignalDispatcher(),
      decisionValidator: validator,
      dxyProvider,
      macroStore,
      calendarService,
      feedMonitor,
      strategyModeStore: modeStore,
      stateStore: store,
    });

    const apiCalls: Array<{ method: string }> = [];
    let simulateEditTooOld = false;
    let msgCounter = 100;
    bot.getGrammyBot().api.config.use(async (_prev, method) => {
      apiCalls.push({ method });
      if (method === 'editMessageText' && simulateEditTooOld) {
        throw new Error("400: Bad Request: message can't be edited");
      }
      msgCounter += 1;
      return { ok: true, result: { message_id: msgCounter } } as never;
    });

    // First send creates message
    await bot.syncLiveMonitor(advisory);
    expect(apiCalls.map((c) => c.method)).toEqual(['sendMessage']);

    // Identical price/status with changed timestamp clock must NOT emit redundant editMessageText
    const advisoryLaterClock: typeof advisory = {
      ...advisory,
      overview: {
        ...advisory.overview,
        timestampWib: '2026-12-04 15:36:10 WIB (10:36 MT5)',
      },
    };
    await bot.syncLiveMonitor(advisoryLaterClock);
    expect(apiCalls.map((c) => c.method)).toEqual(['sendMessage']);

    // Price change after 48h edit expiration triggers automatic recovery sendMessage
    simulateEditTooOld = true;
    const advisoryMovedPrice: typeof advisory = {
      ...advisory,
      overview: { ...advisory.overview, bid: 2650.0, ask: 2650.2 },
    };
    await bot.syncLiveMonitor(advisoryMovedPrice);
    expect(apiCalls.map((c) => c.method)).toEqual([
      'sendMessage',
      'editMessageText',
      'sendMessage',
    ]);

    // QuickChartService uses H4/H1 S/R & plots Entry/SL/TP1 lines
    const chartSvc = new QuickChartService();
    const chartCfg = chartSvc.buildChartConfig({
      symbol: 'XAUUSD',
      timeframe: 'M15',
      candles: m15,
      h4Candles: h4,
      h1Candles: h1,
      nowMs,
      digits: 2,
      tradeLevels: { side: 'BUY', entry: 2649.2, stopLoss: 2643.5, takeProfit1: 2660.6 },
    }) as { data: { datasets: Array<{ label: string }> } };
    const labels = chartCfg.data.datasets.map((d) => d.label);
    expect(labels.some((l) => l.startsWith('Support H4/H1'))).toBe(true);
    expect(labels.some((l) => l.startsWith('Entry BUY'))).toBe(true);
    expect(labels.some((l) => l.startsWith('SL'))).toBe(true);
    expect(labels.some((l) => l.startsWith('TP1'))).toBe(true);

    // Forensic window 20:20-20:40 must EXCLUDE M5 bar starting strictly AT 20:40:00 WIB
    const t2020 = Date.parse('2026-12-04T13:20:00Z');
    const forensicM5: Candle[] = [
      { timeMs: t2020, open: 3700, high: 3705, low: 3699, close: 3704, volume: 800 },
      { timeMs: t2020 + 3 * TIMEFRAME_MS.M5, open: 3704, high: 3710, low: 3703, close: 3709, volume: 900 },
      // Starts at 20:40:00 WIB (20:40-20:45 outside 20:20-20:40) with fake extreme high 3999!
      { timeMs: t2020 + 4 * TIMEFRAME_MS.M5, open: 3709, high: 3999, low: 3708, close: 3710, volume: 5000 },
    ];
    const forensicReport = analyzeForensicWindow({
      symbol: 'XAUUSD',
      windowInput: '20:20-20:40',
      m1Candles: [],
      m5Candles: forensicM5,
      m15Candles: makeSwingWaveAnchored(30, 3695, 0.2, TIMEFRAME_MS.M15, 2, t2020),
      h1Candles: makeSwingWaveAnchored(30, 3690, 0.3, TIMEFRAME_MS.H1, 3, t2020),
    });
    expect(forensicReport.available).toBe(true);
    expect(forensicReport.candlesAnalyzed).toBe(2);
    expect(forensicReport.anatomy.windowHigh).toBe(3710);

    // formatSignalMessage displays TP2 1:3.0 accurately instead of hardcoded 1:2.5
    const formattedLegacySig = formatSignalMessage(
      {
        symbol: 'XAUUSD',
        timeframe: 'M15',
        side: 'BUY',
        entry: 3700,
        stopLoss: 3695,
        takeProfit1: 3710,
        takeProfit2: 3715,
        rrr: 2.0,
        recommendedLot: 0.02,
        spread: 20,
        reasons: ['Confluence'],
        timestampWib: '2026-12-04 20:25:00 WIB',
        candleTimeMs: t2020,
      },
      0.01
    );
    expect(formattedLegacySig).toContain('TP2 1:3.0');

    await bot.stop();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
});
