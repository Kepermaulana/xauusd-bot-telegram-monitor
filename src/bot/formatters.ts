import { STRATEGY_CONFIG } from '../config/strategyConfig.js';
import { PriceAlert, TriggeredAlert } from '../engine/AlertManager.js';
import {
  calculateSignalPnlUsd,
  type MonthlySignalReport,
  type ScalpBreakEvenAlert,
} from '../engine/signalReport.js';
import type { AutoModeStatus, DecisionValidationResult } from '../engine/decisionValidator.js';
import {
  CalendarCheckResult,
  EconomicEvent,
  resolveEventTier,
} from '../engine/economicCalendar.js';
import { ForensicReport } from '../engine/forensicAnalyzer.js';
import { FundamentalAnalysisResult } from '../engine/fundamentalAnalyzer.js';
import { LotCalculationResult, XAUUSD_CONTRACT_SIZE_OZ } from '../engine/RiskCalculator.js';
import { LiveAdvisory, MarketOverview } from '../engine/liveAdvisory.js';
import { ScalpingValidationResult } from '../engine/scalpingEngine.js';
import { SessionEvaluation } from '../engine/sessionFilter.js';
import {
  SessionReminderTrigger,
  SessionReminderWindowStatus,
} from '../engine/sessionReminder.js';
import { StrategyMode } from '../engine/strategyModeStore.js';
import { TickMicrostructureSnapshot } from '../engine/tickMicrostructureAnalyzer.js';
import { TradeSignal } from '../engine/TradeSignal.js';
import { IntradayVwapContext } from '../indicators/vwapCalculator.js';
import {
  formatFeedSourceLabel,
  FeedHealthSnapshot,
  isGoldMarketClosedWib,
} from '../providers/feedHealthMonitor.js';
import {
  AccountSnapshot,
  MarketTick,
  normalizeSpreadToStandardPoints,
  ProviderResourceUsage,
  roundPrice,
} from '../providers/IMarketDataProvider.js';
import { deriveDigitsFromPoint } from '../providers/symbolResolver.js';
import type { PreNewsSignalRecord } from '../storage/SqliteStateStore.js';
import { formatWibTimestamp, getWibDateParts } from '../utils/time.js';
import {
  formatDualWibMt5Clock,
  formatDualWibMt5Timestamp,
  getMt5ServerClockParts,
} from '../utils/timeNormalizer.js';

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

export function formatFeedBadgeLine(
  feed?: FeedHealthSnapshot,
  tickTimestampMs?: number,
  nowMs: number = Date.now()
): string {
  if (!feed) {
    return '';
  }

  const effectiveTs = tickTimestampMs ?? feed.lastTickAtMs ?? nowMs;
  const ageSec = Math.max(0, Math.floor((nowMs - effectiveTs) / 1000));
  const dualClock = formatDualWibMt5Clock(effectiveTs);

  const prefix =
    feed.source === 'MOCK'
      ? `⚠️ <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b>`
      : `📡 Sumber: <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b>`;

  const statusSuffix =
    feed.status === 'STALE_DISCONNECTED'
      ? ' | ❌ <b>STALE</b>'
      : feed.status === 'MARKET_CLOSED'
        ? ' | ⏸️ <b>MARKET LIBUR</b>'
        : '';

  return `${prefix} | Simbol: <code>${escapeHtml(feed.symbol)}</code> | Update: ${escapeHtml(dualClock)} (${ageSec} detik lalu)${statusSuffix}`;
}

export function formatStartMessage(
  providerName: string,
  signalEnabled: boolean,
  feed?: FeedHealthSnapshot
): string {
  const statusSignal = signalEnabled ? '🟢 AKTIF' : '⚪ NONAKTIF';
  const sourceBanner = feed
    ? feed.source === 'MOCK'
      ? '⚠️ <b>MODE SIMULASI (MOCK)</b>'
      : `📡 <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b>`
    : `<code>${escapeHtml(providerName)}</code>`;

  return [
    '<b>🤖 XAU/USD Trading Monitor &amp; Signal Bot</b>',
    '<code>[MODE: READ-ONLY ADVISORY v1]</code>',
    '',
    `• Sumber Harga: ${sourceBanner}`,
    `• Simbol Aktif: <code>${escapeHtml(feed?.symbol ?? 'XAUUSD')}</code>`,
    `• Auto Signal M15: ${statusSignal}`,
    '',
    '<b>Perintah Tersedia:</b>',
    '• /analisa — Analisa 2-Tier + Rapor 4 Syarat &amp; Skor Confluence',
    '• /scalp [on|off|set|test] — Analisa &amp; Sinyal Scalping (default TP $12 / SL $12)',
    '• /forensic [HH:MM-HH:MM] — Bedah forensik candle (default 20:20-20:40 WIB / 15:20-15:40 MT5)',
    '• /mode [strict|balanced] — Ganti mode strategi (Strict / Balanced)',
    '• /feed — Cek status koneksi live data feed, latency &amp; kontrak',
    '• /live on | off — Pantauan harga &amp; saran real-time otomatis',
    '• /sesi [on|off|test] — Pengingat Sesi London (14:30–17:00) &amp; Overlap NY (19:30–22:30 WIB)',
    '• /news — Jadwal berita High-Impact USD hari ini (WIB)',
    '• /macro — Lihat/ubah bias The Fed &amp; Safe Haven',
    '• /price atau /xau — Harga live, Spread, Trend H4/H1, RSI, ATR &amp; Bias',
    '• /chart [M1|M5|M15|H1|H4] — Gambar candlestick + EMA &amp; S/R',
    '• /setalert &lt;harga&gt; — Pasang alert harga (contoh: <code>/setalert 2650</code>)',
    '• /alerts — Lihat daftar alert aktif',
    '• /delalert &lt;id&gt; — Hapus alert berdasarkan ID',
    '• /risk &lt;modal_usd&gt; [risk%] — Kalkulator lot XAU/USD berbasis spec broker',
    '• /signal on | off | test — Kontrol notifikasi sinyal otomatis',
  ].join('\n');
}

function formatVwapLine(vwapContext: IntradayVwapContext): string {
  const vwapStr =
    vwapContext.vwap !== null && vwapContext.distanceFromVwapUsd !== null
      ? `${vwapContext.distanceFromVwapUsd >= 0 ? '+' : '-'}$${Math.abs(vwapContext.distanceFromVwapUsd).toFixed(2)} (${vwapContext.pricePosition === 'ABOVE' ? 'Above VWAP' : 'Below VWAP'} @ ${vwapContext.vwap.toFixed(2)})`
      : 'N/A';
  const pdhStr = vwapContext.pdh !== null ? vwapContext.pdh.toFixed(2) : 'N/A';
  const pdlStr = vwapContext.pdl !== null ? vwapContext.pdl.toFixed(2) : 'N/A';
  return `Harga vs VWAP: <b>${vwapStr}</b> | PDH: <code>${pdhStr}</code> | PDL: <code>${pdlStr}</code>`;
}

function formatTickMicroLine(micro: TickMicrostructureSnapshot): string {
  const pressSign = micro.netTickPressure >= 0 ? '+' : '';
  const medianStr = micro.medianSpreadPoints > 0 ? `${micro.medianSpreadPoints} pts` : 'N/A';
  return `Tick Speed: <b>${micro.velocityRatio.toFixed(2)}x (${micro.velocityLabel})</b> | Tick Pressure: <b>${pressSign}${micro.netTickPressure.toFixed(2)} (${micro.pressureLabel})</b> | Spread: <b>${micro.currentSpreadPoints} pts</b> (Median: ${medianStr})`;
}

export function formatPriceMessage(
  overview: MarketOverview,
  feed?: FeedHealthSnapshot,
  tickTimestampMs?: number,
  liveContext?: {
    session?: SessionEvaluation;
    vwapContext?: IntradayVwapContext;
    tickMicrostructure?: TickMicrostructureSnapshot;
  }
): string {
  const dailyStr =
    overview.dailyChangePercent !== undefined
      ? `${overview.dailyChangePercent >= 0 ? '+' : ''}${overview.dailyChangePercent.toFixed(2)}%`
      : 'N/A';

  const biasEmoji =
    overview.bias === 'BULLISH BIAS'
      ? '🟢'
      : overview.bias === 'BEARISH BIAS'
        ? '🔴'
        : '🟡';

  const badge = formatFeedBadgeLine(feed, tickTimestampMs);
  const quantLines: string[] = [];
  if (liveContext?.session) {
    quantLines.push(
      `• Sesi Aktif: <b>${escapeHtml(liveContext.session.displayLabel)} (${escapeHtml(liveContext.session.wibClock)})</b>`
    );
  }
  if (liveContext?.vwapContext) {
    quantLines.push(`• ${formatVwapLine(liveContext.vwapContext)}`);
  }
  if (liveContext?.tickMicrostructure) {
    quantLines.push(`• ${formatTickMicroLine(liveContext.tickMicrostructure)}`);
  }

  const digits = overview.digits ?? 2;
  return [
    `<b>📊 LIVE MARKET — XAU/USD (${escapeHtml(overview.symbol)})</b>`,
    ...(badge ? [badge] : []),
    '',
    `• Bid / Ask: <b>${overview.bid.toFixed(digits)}</b> / <b>${overview.ask.toFixed(digits)}</b>`,
    `• Spread: <b>${overview.spreadPoints} pts</b>`,
    `• Perubahan Hari Ini: <b>${dailyStr}</b>`,
    ...quantLines,
    '',
    `• Trend H4: <b>${overview.h4Trend}</b> (EMA 50 vs 200)`,
    `• Trend H1: <b>${overview.h1Trend}</b> (EMA 50 vs 200)`,
    `• RSI(14) M15: <b>${overview.m15Rsi14.toFixed(1)}</b>`,
    `• ATR(14) M15: <b>$${overview.m15Atr14.toFixed(2)}</b>`,
    `• EMA 50 / 200 M15: <code>${overview.m15Ema50.toFixed(digits)}</code> / <code>${overview.m15Ema200.toFixed(digits)}</code>`,
    `• Support / Resistance: <code>${overview.nearestSupport !== null ? overview.nearestSupport.toFixed(digits) : 'N/A'}</code> / <code>${overview.nearestResistance !== null ? overview.nearestResistance.toFixed(digits) : 'N/A'}</code>`,
    '',
    `${biasEmoji} <b>Bias Singkat: ${overview.bias}</b>`,
    `🕒 ${escapeHtml(overview.timestampWib)}`,
  ].join('\n');
}

export function formatLiveMonitorMessage(
  advisory: LiveAdvisory,
  updateEverySec: number,
  feed?: FeedHealthSnapshot,
  tickTimestampMs?: number
): string {
  const { overview, action, headline, reasons, plan } = advisory;
  const dailyStr =
    overview.dailyChangePercent !== undefined
      ? `${overview.dailyChangePercent >= 0 ? '+' : ''}${overview.dailyChangePercent.toFixed(2)}%`
      : 'N/A';

  const actionBadge =
    advisory.quantMeta?.guardTag === 'NEWS_BLACKOUT'
      ? '🔴 <b>SARAN: NEWS BLACKOUT (TAHAN ENTRY)</b>'
      : advisory.quantMeta?.guardTag === 'PRE_NEWS_CUTOFF'
        ? '⛔ <b>SARAN: PRE-NEWS CUTOFF (TAHAN ENTRY BARU)</b>'
        : advisory.quantMeta?.guardTag === 'OVEREXTENDED'
          ? '🛑 <b>SARAN: OVEREXTENDED (DILARANG KEJAR HARGA)</b>'
          : advisory.quantMeta?.guardTag === 'PRE_NEWS_POSITIONING' && action !== 'WAIT'
            ? `⏳ <b>SARAN: PRE-NEWS EARLY POSITIONING ${action}</b>`
            : advisory.quantMeta?.guardTag === 'EARLY_IMPULSE' && action !== 'WAIT'
              ? `🚀 <b>SARAN: EARLY IMPULSE ${action}</b>`
              : advisory.quantMeta?.guardTag === 'POST_NEWS_MOMENTUM' && action !== 'WAIT'
                ? `⚡ <b>SARAN: POST-NEWS MOMENTUM ${action}</b>`
                : action === 'BUY'
                  ? '🟢 <b>SARAN: BISA BUY</b>'
                  : action === 'SELL'
                    ? '🔴 <b>SARAN: BISA SELL</b>'
                    : '🟡 <b>SARAN: WAIT &amp; SEE</b>';

  const badge = formatFeedBadgeLine(feed, tickTimestampMs);
  const digits = overview.digits ?? 2;
  const quantLines: string[] = [];
  if (advisory.quantMeta) {
    const qm = advisory.quantMeta;
    const vwapStr =
      qm.vwapContext.vwap !== null ? qm.vwapContext.vwap.toFixed(digits) : 'N/A';
    const vwapAtrStr =
      qm.overextension.vwapAtrDistance !== null
        ? ` (${qm.overextension.vwapAtrDistance >= 0 ? '+' : ''}${qm.overextension.vwapAtrDistance.toFixed(1)} ATR H1)`
        : '';
    const newsTag =
      qm.calendarStatus === 'NEWS_BLACKOUT'
        ? '🔴 BLACKOUT'
        : qm.calendarStatus === 'PRE_NEWS_CUTOFF'
          ? '⛔ CUTOFF'
          : qm.calendarStatus === 'POST_NEWS_MOMENTUM'
            ? '⚡ POST-NEWS'
            : qm.calendarStatus === 'PRE_NEWS_POSITIONING'
              ? '⏳ PRE-NEWS'
              : '🟢 NORMAL';
    const ovTag = qm.overextension.isOverextended ? '🛑 OVEREXTENDED' : '✅ Normal';
    quantLines.push(
      `🕒 Sesi: <b>${escapeHtml(qm.session.displayLabel)}</b> | News: <b>${newsTag}</b>`,
      `📐 VWAP: <code>${vwapStr}</code>${escapeHtml(vwapAtrStr)} | Guard: <b>${ovTag}</b>`
    );
    if (qm.confluenceScore !== undefined && qm.strategyMode) {
      quantLines.push(
        `🎯 Mode: <b>${qm.strategyMode.toUpperCase()}</b> | Confluence Score: <b>${qm.confluenceScore}/100</b>`
      );
    }
    if (qm.liquiditySweepDetail) {
      quantLines.push(`🌊 Sweep: <i>${escapeHtml(qm.liquiditySweepDetail)}</i>`);
    }
  }

  const lines = [
    `<b>📡 LIVE MONITOR REAL-TIME — XAU/USD (${escapeHtml(overview.symbol)})</b>`,
    `<code>[AUTO-UPDATE SETIAP ${updateEverySec} DETIK • READ-ONLY]</code>`,
    ...(badge ? [badge] : []),
    '',
    `💵 Bid / Ask: <b>${overview.bid.toFixed(digits)}</b> / <b>${overview.ask.toFixed(digits)}</b>`,
    `📏 Spread: <b>${overview.spreadPoints} pts</b>  |  Harian: <b>${dailyStr}</b>`,
    `📈 Trend H4 / H1: <b>${overview.h4Trend}</b> / <b>${overview.h1Trend}</b>`,
    `📊 RSI(14): <b>${overview.m15Rsi14.toFixed(1)}</b>  |  ATR(14): <b>$${overview.m15Atr14.toFixed(2)}</b>`,
    `🧱 S / R (H4/H1): <code>${overview.nearestSupport !== null ? overview.nearestSupport.toFixed(digits) : 'N/A'}</code> / <code>${overview.nearestResistance !== null ? overview.nearestResistance.toFixed(digits) : 'N/A'}</code>`,
    ...quantLines,
    '',
    actionBadge,
    `📌 ${escapeHtml(headline)}`,
    ...reasons.map((r) => `  • ${escapeHtml(r)}`),
  ];

  if (plan) {
    lines.push(
      '',
      '<b>🎯 Referensi Level Saat Ini:</b>',
      `  • Entry: <code>${plan.entry.toFixed(digits)}</code> | SL: <code>${plan.stopLoss.toFixed(digits)}</code> (${plan.slPoints} pts)`,
      `  • TP1: <code>${plan.takeProfit1.toFixed(digits)}</code> | TP2: <code>${plan.takeProfit2.toFixed(digits)}</code>`,
      `  • Lot Saran: <code>${plan.recommendedLot.toFixed(2)} lot</code> (RRR 1:${plan.rrr.toFixed(1)})`
    );
    if (advisory.minLotWarning) {
      lines.push(`  • ${escapeHtml(advisory.minLotWarning)}`);
    }
  }

  lines.push('', `🕒 Update terakhir: ${escapeHtml(overview.timestampWib)}`);
  return lines.join('\n');
}

export function formatSignalMessage(
  signal: TradeSignal,
  pointSize: number,
  feed?: FeedHealthSnapshot
): string {
  const header =
    signal.side === 'BUY'
      ? '🟢 <b>REKOMENDASI BUY — XAU/USD</b>'
      : '🔴 <b>REKOMENDASI SELL — XAU/USD</b>';

  const digits = deriveDigitsFromPoint(pointSize);
  const slDiff = Math.abs(signal.entry - signal.stopLoss);
  const slPoints = pointSize > 0 ? Math.round(slDiff / pointSize) : 0;
  const tp1Diff = Math.abs(signal.takeProfit1 - signal.entry);
  const tp2Diff = Math.abs(signal.takeProfit2 - signal.entry);
  const tp2Ratio = slDiff > 0 ? roundPrice(tp2Diff / slDiff, 1) : 3.0;

  const reasonLines = signal.reasons.map((r) => `  • ${escapeHtml(r)}`).join('\n');
  const badge = formatFeedBadgeLine(feed);

  return [
    header,
    `<code>[MODE: READ-ONLY ADVISORY]</code>`,
    ...(badge ? [badge] : []),
    '',
    `• Timeframe: <b>${signal.timeframe}</b> (Closed Candle Confluence)`,
    `• Entry: <b>${signal.entry.toFixed(digits)}</b>`,
    `• Stop Loss (SL): <b>${signal.stopLoss.toFixed(digits)}</b> (-$${roundPrice(slDiff, 2).toFixed(2)} / ${slPoints} pts)`,
    `• Take Profit 1 (TP1): <b>${signal.takeProfit1.toFixed(digits)}</b> (+$${roundPrice(tp1Diff, 2).toFixed(2)})`,
    `• Take Profit 2 (TP2): <b>${signal.takeProfit2.toFixed(digits)}</b> (+$${roundPrice(tp2Diff, 2).toFixed(2)})`,
    `• RRR: <b>1 : ${signal.rrr.toFixed(1)}</b> (TP2 1:${tp2Ratio.toFixed(1)})`,
    `• Rekomendasi Lot: <b>${signal.recommendedLot.toFixed(2)} lot</b>`,
    `• Spread Saat Ini: <b>${signal.spread} pts</b>`,
    '',
    '<b>Alasan Teknikal:</b>',
    reasonLines,
    '',
    `🕒 ${escapeHtml(signal.timestampWib)}`,
  ].join('\n');
}

export function formatTriggeredAlertMessage(item: TriggeredAlert): string {
  const dirLabel = item.alert.direction === 'ABOVE' ? 'naik menyentuh' : 'turun menyentuh';
  return [
    '🔔 <b>PRICE ALERT TERPICU — XAU/USD</b>',
    '',
    `• Alert ID: <code>#${item.alert.id}</code>`,
    `• Target Harga: <b>${item.alert.targetPrice.toFixed(2)}</b>`,
    `• Kondisi: Harga ${dirLabel} level target`,
    `• Harga Saat Ini: <b>${item.triggeredPrice.toFixed(2)}</b>`,
    '',
    `🕒 ${escapeHtml(item.triggeredAtWib)}`,
  ].join('\n');
}

export function formatAlertsList(alerts: PriceAlert[]): string {
  if (alerts.length === 0) {
    return '🔔 Belum ada price alert aktif.\nGunakan <code>/setalert 2650</code> untuk menambah alert.';
  }

  const rows = alerts.map(
    (a) =>
      `• <b>#${a.id}</b> — Target <code>${a.targetPrice.toFixed(2)}</code> (${a.direction}) | ${escapeHtml(a.createdAtWib)}`
  );

  return ['<b>🔔 Daftar Price Alert Aktif</b>', '', ...rows, '', 'Hapus: <code>/delalert &lt;id&gt;</code>'].join('\n');
}

export function formatRiskMessage(
  equityUsd: number,
  riskPercent: number,
  atr: number,
  pointSize: number,
  calc: LotCalculationResult,
  contractSize: number = XAUUSD_CONTRACT_SIZE_OZ,
  symbol = 'XAUUSD'
): string {
  const slPoints = pointSize > 0 ? Math.round(calc.slDistancePrice / pointSize) : 0;
  return [
    `<b>🧮 KALKULATOR RISIKO LOT — ${escapeHtml(symbol)}</b>`,
    '',
    `• Modal: <b>$${equityUsd.toFixed(2)}</b>`,
    `• Risiko: <b>${riskPercent.toFixed(2)}%</b> ($${calc.riskUsd.toFixed(2)})`,
    `• ATR(14) M15 Saat Ini: <b>$${atr.toFixed(2)}</b>`,
    `• Jarak SL (1.5x ATR): <b>$${calc.slDistancePrice.toFixed(2)}</b> (${slPoints} pts)`,
    `• Contract Size: <b>${contractSize} oz / 1.00 lot</b>`,
    '',
    `✅ <b>Rekomendasi Lot: ${calc.recommendedLot.toFixed(2)} lot</b>`,
    ...(calc.minLotClamped && calc.actualRiskPercent !== undefined
      ? [
          `⚠️ <i>Lot disesuaikan ke batas minimum broker; risiko aktual ~<b>${calc.actualRiskPercent.toFixed(2)}%</b> ($${(calc.actualRiskUsd ?? calc.riskUsd).toFixed(2)}) melebihi target ${riskPercent.toFixed(2)}%.</i>`,
        ]
      : []),
  ].join('\n');
}

function formatDiagnostic4GatesLines(
  result: DecisionValidationResult,
  pointSize: number,
  maxSpreadPoints: number
): string[] {
  const icon = (ok: boolean) => (ok ? '✅' : '❌');

  // 1. Kalender Ekonomi (4-Phase Status & Minute Countdown to Next High-Impact USD Event)
  const refNowMs = result.calendar.evaluatedAtMs || result.tick.timestampMs;
  const nextEv =
    result.calendar.nextHighImpactEvent ??
    result.calendar.todaysHighImpactUsdEvents.find((e) => e.timeMs >= refNowMs) ??
    null;
  const nextDiffMin = nextEv ? Math.max(0, Math.round((nextEv.timeMs - refNowMs) / 60_000)) : null;

  let calDetail = 'Fase: NORMAL (Tidak ada berita High-Impact USD)';
  if (result.calendar.isBlackout && result.calendar.activeBlackoutEvents.length > 0) {
    const ev = result.calendar.activeBlackoutEvents[0];
    const diffMin = Math.round((ev.timeMs - refNowMs) / 60_000);
    const minStr = diffMin >= 0 ? `rilis dalam ${diffMin} menit` : `${Math.abs(diffMin)} menit lalu`;
    const onlyTier2 = result.calendar.activeBlackoutEvents.every(
      (e) => resolveEventTier(e) === 'TIER2_MODERATE'
    );
    const windowTag = onlyTier2 ? 'Compact Guard T-10m s/d T+5m' : 'T-15m s/d T+5m';
    const nextPart =
      diffMin < 0 && nextEv && nextDiffMin !== null
        ? ` | Berikutnya: ${nextEv.title} dalam ${nextDiffMin} menit`
        : '';
    calDetail = `Fase: NEWS BLACKOUT (${ev.title}, ${minStr}, ${windowTag}${nextPart})`;
  } else if (
    result.calendar.isPreNewsCutoff &&
    result.calendar.activePreNewsCutoffEvents.length > 0
  ) {
    const ev = result.calendar.activePreNewsCutoffEvents[0];
    const diffMin = Math.max(0, Math.round((ev.timeMs - refNowMs) / 60_000));
    calDetail = `Fase: PRE-NEWS CUTOFF (${ev.title} rilis dalam ${diffMin} menit, T-45m s/d T-15m)`;
  } else if (result.calendar.isPostNewsWindow && result.calendar.activePostNewsEvents.length > 0) {
    const ev = result.calendar.activePostNewsEvents[0];
    const elapsedMin = Math.max(5, Math.round((refNowMs - ev.timeMs) / 60_000));
    const nextPart =
      nextEv && nextDiffMin !== null
        ? ` | Berikutnya: ${nextEv.title} dalam ${nextDiffMin} menit`
        : '';
    calDetail = `Fase: POST-NEWS MOMENTUM (${ev.title}, T+${elapsedMin}m${nextPart})`;
  } else if (
    result.calendar.isPreNewsPositioning &&
    result.calendar.activePreNewsPositioningEvents.length > 0
  ) {
    const ev = result.calendar.activePreNewsPositioningEvents[0];
    const diffMin = Math.max(0, Math.round((ev.timeMs - refNowMs) / 60_000));
    calDetail = `Fase: PRE-NEWS POSITIONING (${ev.title} rilis dalam ${diffMin} menit, T-180m s/d T-45m)`;
  } else if (nextEv && nextDiffMin !== null) {
    calDetail = `Fase: NORMAL (Berikutnya: ${nextEv.title} dalam ${nextDiffMin} menit @ ${formatDualWibMt5Clock(nextEv.timeMs)})`;
  } else if (result.calendar.todaysHighImpactUsdEvents.length > 0) {
    calDetail = `Fase: NORMAL (${result.calendar.todaysHighImpactUsdEvents.length} berita hari ini sudah lewat)`;
  }

  // 2. Tren & Fundamental
  const fScoreStr =
    result.fundamental.score >= 0
      ? `+${result.fundamental.score}`
      : `${result.fundamental.score}`;
  const trendFundLine = `D1: ${result.technical.d1Structure.trend} | H4: ${result.technical.h4Structure.trend} | H1: ${result.technical.h1Structure.trend} | Fundamental Score: ${fScoreStr}/3`;

  // 3. Konfirmasi M15/H1 (Distance S/R, Candle Pattern, RSI, Impulse/BoS)
  const ptsUnit = pointSize > 0 ? pointSize : 0.01;
  const supDist =
    result.technical.distanceToSupportUsd !== null
      ? `${result.technical.sr.nearestSupport?.toFixed(2)} (jarak $${result.technical.distanceToSupportUsd.toFixed(2)} / ${Math.round(Math.abs(result.technical.distanceToSupportUsd) / ptsUnit)} pts)`
      : 'N/A';
  const resDist =
    result.technical.distanceToResistanceUsd !== null
      ? `${result.technical.sr.nearestResistance?.toFixed(2)} (jarak $${result.technical.distanceToResistanceUsd.toFixed(2)} / ${Math.round(Math.abs(result.technical.distanceToResistanceUsd) / ptsUnit)} pts)`
      : 'N/A';
  const candleDesc =
    result.technical.bearishPattern ?? result.technical.bullishPattern ?? 'Tidak ada';
  const impulseOrBos = result.technical.impulse.isSharpRejection
    ? result.technical.impulse.detail
    : result.technical.m15Bos.direction
      ? result.technical.m15Bos.detail
      : 'Normal';
  const sweepLine = result.technical.liquiditySweep.confirmed
    ? `🎯 <b>LIQUIDITY SWEEP CONFIRMED</b> (${escapeHtml(result.technical.liquiditySweep.detail)})`
    : `• Liquidity Sweep: Tidak ada`;

  // 4. Risk & Spread
  const stdSpreadPoints = normalizeSpreadToStandardPoints(result.tick.spreadPoints, pointSize);
  const rrrStr = result.risk ? `1:${result.risk.rrr.toFixed(2)}` : 'N/A';
  const minRrrLabel =
    (result.effectiveStrategyMode ?? result.strategyMode) === 'strict'
      ? 'Min 1:2.0'
      : 'Min 1:2.0 / 1:1.5';

  return [
    '<b>📋 Rapor Diagnostik 4 Syarat:</b>',
    `${icon(result.gate1Calendar.passed)} <b>1. Kalender &amp; Sesi:</b> ${escapeHtml(result.session.displayLabel)} (${escapeHtml(result.session.wibClock)}) | ${escapeHtml(calDetail)}`,
    ...(!result.gate1Calendar.passed
      ? [`   └ <i>${escapeHtml(result.gate1Calendar.detail)}</i>`]
      : []),
    `${icon(result.gate2TrendAndMacro.passed)} <b>2. Tren &amp; Fundamental:</b> ${escapeHtml(trendFundLine)}`,
    `   └ <i>${escapeHtml(result.gate2TrendAndMacro.detail)}</i>`,
    `${icon(result.gate3EntryPoint.passed)} <b>3. Konfirmasi M15/H1:</b>`,
    `   • ${formatVwapLine(result.technical.vwapContext)}`,
    `   • Support: <code>${escapeHtml(supDist)}</code> | Resistance: <code>${escapeHtml(resDist)}</code>`,
    `   • Pola Candle: <b>${escapeHtml(candleDesc)}</b> | RSI(14): <b>${result.technical.m15Rsi14.toFixed(1)}</b>`,
    `   • Impulse / BoS: ${escapeHtml(impulseOrBos)} | ${sweepLine}`,
    `   • ${formatTickMicroLine(result.tickMicrostructure)}`,
    `${icon(result.gate4Risk.passed)} <b>4. Risk &amp; Spread:</b> Spread <b>${stdSpreadPoints} pts</b> (Max ${maxSpreadPoints}, Median ${result.tickMicrostructure.medianSpreadPoints} pts) | Estimasi RRR: <b>${rrrStr}</b> (${minRrrLabel})`,
  ];
}

function formatStrategyModeBadge(mode: StrategyMode): string {
  if (mode === 'auto') {
    return '🤖 AUTO';
  }
  return mode === 'balanced' ? '⚖️ BALANCED' : '🔒 STRICT';
}

function formatModeStatusSummaryLine(status: AutoModeStatus): string {
  if (status.configuredMode !== 'auto') {
    return `<b>${formatStrategyModeBadge(status.configuredMode)}</b>`;
  }
  const effectiveLabel = status.effectiveMode.toUpperCase();
  const pendingSuffix =
    status.pendingCandidateMode && status.pendingCandidateCount > 0
      ? ` (kandidat ${status.pendingCandidateMode.toUpperCase()} ${status.pendingCandidateCount}/${status.requiredConfirmBars} bar M15)`
      : '';
  const reasonSuffix = status.lastReason ? ` — ${escapeHtml(status.lastReason)}` : '';
  return `<b>🤖 AUTO → efektif ${effectiveLabel}</b>${pendingSuffix}${reasonSuffix}`;
}

export function formatAutoModeTransitionMessage(params: {
  symbol: string;
  fromMode: 'strict' | 'balanced';
  toMode: 'strict' | 'balanced';
  reason: string;
  timestampWib: string;
}): string {
  const icon = params.toMode === 'balanced' ? '⚖️' : '🔒';
  return [
    `${icon} 🤖 <b>AUTO MODE BERUBAH — ${escapeHtml(params.symbol)}</b>`,
    `<code>[${params.fromMode.toUpperCase()} → ${params.toMode.toUpperCase()} • KONFIRMASI 2 BAR M15]</code>`,
    '',
    `• Alasan: ${escapeHtml(params.reason)}`,
    params.toMode === 'balanced'
      ? '• Tier 2 Intraday Momentum (Risk 0.5%, Min RRR 1:1.5) &amp; Wait Retest sekarang aktif.'
      : '• Kembali ke konservatif penuh (hanya Tier 1 Swing saat D1 &amp; H4 searah, RRR &gt;= 1:2).',
    '',
    '💡 <i>Pantau &amp; ubah mode kapan saja lewat <code>/scalp</code> atau <code>/scalp mode [strict|balanced|auto]</code>.</i>',
    `🕒 ${escapeHtml(params.timestampWib)}`,
  ].join('\n');
}

export function formatModeMessage(
  mode: StrategyMode,
  updatedAtWib: string,
  modeStatus?: AutoModeStatus
): string {
  const modeBadge =
    mode === 'auto'
      ? `🤖 <b>AUTO (Adaptif: efektif ${modeStatus ? modeStatus.effectiveMode.toUpperCase() : 'STRICT'}, konfirmasi 2 bar M15)</b>`
      : mode === 'balanced'
        ? '⚖️ <b>BALANCED (Tier 1 Swing + Tier 2 Intraday Momentum + Wait Retest)</b>'
        : '🔒 <b>STRICT (Hanya Tier 1 Swing — D1 &amp; H4 Wajib Searah, Min RRR 1:2)</b>';

  return [
    '<b>⚙️ MODE STRATEGI DECISION ENGINE</b>',
    '',
    `• Mode Aktif: ${modeBadge}`,
    ...(mode === 'auto' && modeStatus?.lastReason
      ? [`• Status Regime: ${escapeHtml(modeStatus.lastReason)}`]
      : []),
    ...(mode === 'auto' &&
    modeStatus?.pendingCandidateMode &&
    modeStatus.pendingCandidateCount > 0
      ? [
          `• Transisi Tertunda: kandidat <b>${modeStatus.pendingCandidateMode.toUpperCase()}</b> (${modeStatus.pendingCandidateCount}/${modeStatus.requiredConfirmBars} bar M15)`,
        ]
      : []),
    '',
    '<b>Ringkasan Mode:</b>',
    '• <code>/scalp mode auto</code> — Adaptif: default STRICT, otomatis pindah BALANCED (risk 0.5%) hanya saat H1 trending + H4/M15 selaras + searah VWAP (hysteresis 2 bar M15).',
    '• <code>/scalp mode balanced</code> — Aktifkan Tier 1 (1% risk, RRR 1:2), Tier 2 Intraday Momentum (0.5% risk, RRR 1:1.5), &amp; deteksi area Retest 38.2%–61.8%.',
    '• <code>/scalp mode strict</code> — Konservatif penuh; hanya sinyal Tier 1 jika D1 &amp; H4 searah dan RRR &gt;= 1:2.',
    '',
    `🕒 Diperbarui: ${escapeHtml(updatedAtWib)}`,
  ].join('\n');
}

export function format3StageSignalNotification(
  result: DecisionValidationResult,
  pointSize: number,
  feed?: FeedHealthSnapshot,
  maxSpreadPoints = 45
): string {
  const side = result.decision === 'SELL' ? 'SELL' : 'BUY';
  const verdictEmoji =
    result.decisionLabel === 'PRE-NEWS POSITIONING BUY' ||
    result.decisionLabel === 'PRE-NEWS POSITIONING SELL'
      ? '⏳'
      : result.decisionLabel === 'POST-NEWS MOMENTUM BUY' ||
          result.decisionLabel === 'POST-NEWS MOMENTUM SELL'
        ? '⚡'
        : result.decisionLabel === 'EARLY IMPULSE BUY' ||
            result.decisionLabel === 'EARLY IMPULSE SELL'
          ? '🚀'
          : result.decisionLabel === 'STRONG BUY'
            ? '🟢'
            : result.decisionLabel === 'MODERATE BUY'
              ? '🟡'
              : result.decisionLabel === 'STRONG SELL'
                ? '🔴'
                : '🟠';
  const header = `${verdictEmoji} <b>${result.decisionLabel} — XAU/USD</b>`;

  const digits = deriveDigitsFromPoint(pointSize);
  const stdSpreadPoints = normalizeSpreadToStandardPoints(result.tick.spreadPoints, pointSize);
  const risk = result.risk;
  const entry = risk?.entry ?? (side === 'BUY' ? result.tick.ask : result.tick.bid);
  const stopLoss = risk?.stopLoss ?? entry;
  const tp1 = risk?.takeProfit1 ?? entry;
  const tp2 = risk?.takeProfit2 ?? entry;
  const slDiff = roundPrice(Math.abs(entry - stopLoss), 2);
  const slPoints = pointSize > 0 ? Math.round(slDiff / pointSize) : risk?.slPoints ?? 0;
  const tp1Diff = roundPrice(Math.abs(tp1 - entry), 2);
  const tp2Diff = roundPrice(Math.abs(tp2 - entry), 2);
  const lot = risk?.recommendedLot ?? 0.01;
  const rrr = risk?.rrr ?? 2.0;

  const badge = formatFeedBadgeLine(feed, result.tick.timestampMs);
  const tierLines: string[] = [
    `🕒 Sesi Aktif: <b>${escapeHtml(result.session.displayLabel)} (${escapeHtml(result.session.wibClock)})</b>`,
    `📊 ${formatVwapLine(result.technical.vwapContext)}`,
    `⚡ ${formatTickMicroLine(result.tickMicrostructure)}`,
  ];
  if (result.technical.liquiditySweep.confirmed) {
    tierLines.push(`🎯 <b>LIQUIDITY SWEEP CONFIRMED</b> — ${escapeHtml(result.technical.liquiditySweep.detail)}`);
  }
  if (result.tier === 'PRE_NEWS_POSITIONING') {
    tierLines.push(
      `⏳ <b>SETUP: PRE-NEWS EARLY POSITIONING (RISK ${result.effectiveRiskPercent}%)</b>`
    );
    if (result.preNews.reasons.length > 0) {
      tierLines.push(`   └ <i>${escapeHtml(result.preNews.reasons[0])}</i>`);
    }
  } else if (result.tier === 'TIER_2C_POST_NEWS') {
    tierLines.push(
      `⚡ <b>POST-NEWS MOMENTUM (M5, RISK ${result.effectiveRiskPercent}%)</b>`
    );
    if (result.postNews.eventTitle) {
      tierLines.push(`   └ <i>Event: ${escapeHtml(result.postNews.eventTitle)} (T+5m..T+30m)</i>`);
    }
  } else if (result.tier === 'TIER_2B_EARLY_IMPULSE') {
    tierLines.push(
      `🚀 <b>TIER 2B: MOMENTUM EXPANSION (${result.earlyImpulse.timeframe}, RISK ${result.effectiveRiskPercent}%)</b>`
    );
    if (result.earlyImpulse.reasons.length > 0) {
      tierLines.push(`   └ <i>${escapeHtml(result.earlyImpulse.reasons[0])}</i>`);
    }
  } else if (result.tier === 'TIER_2_INTRADAY') {
    tierLines.push(`⚡ <b>TIER 2: INTRADAY MOMENTUM (RISK ${result.effectiveRiskPercent}%)</b>`);
    if (result.isCounterTrendD1) {
      tierLines.push(
        `⚠️ <b>COUNTER-TREND D1</b> (D1 masih ${escapeHtml(result.technical.d1Structure.trend)})`
      );
    }
  } else {
    tierLines.push(`🏆 <b>TIER 1: SWING CONFLUENCE (RISK ${result.effectiveRiskPercent}%)</b>`);
  }

  const preNewsEvent =
    result.tier === 'PRE_NEWS_POSITIONING'
      ? result.preNews.activeWindow &&
        result.preNews.eventTitle &&
        result.preNews.eventTimeMs !== null
        ? { title: result.preNews.eventTitle, timeMs: result.preNews.eventTimeMs }
        : result.calendar.activePreNewsPositioningEvents[0]
          ? {
              title: result.calendar.activePreNewsPositioningEvents[0].title,
              timeMs: result.calendar.activePreNewsPositioningEvents[0].timeMs,
            }
          : null
      : null;

  const preNewsRiskNoteLines = preNewsEvent
    ? [
        `• ⚠️ Jadwal ${escapeHtml(preNewsEvent.title)} pukul ${escapeHtml(formatDualWibMt5Clock(preNewsEvent.timeMs))} — bot akan mengirim pengingat geser SL ke Break-Even 15 menit sebelum rilis.`,
      ]
    : [];

  return [
    header,
    `<code>[MODE: READ-ONLY ADVISORY • ${result.strategyMode.toUpperCase()}]</code>`,
    ...(badge ? [badge] : []),
    ...tierLines,
    `🎯 <b>Confluence Score: ${result.confluenceScore.total}/100</b> (Tren ${result.confluenceScore.trendAndMacroScore}/35 | S/R ${result.confluenceScore.locationAndBosScore}/35 | Trigger ${result.confluenceScore.triggerAndRsiScore}/30)`,
    '',
    '<b>Rencana Eksekusi Manual:</b>',
    `• Bid / Ask: <b>${result.tick.bid.toFixed(digits)}</b> / <b>${result.tick.ask.toFixed(digits)}</b> | Spread: <b>${stdSpreadPoints} pts</b>`,
    `• Entry: <b>${entry.toFixed(digits)}</b>`,
    `• Stop Loss (SL): <b>${stopLoss.toFixed(digits)}</b> (-$${slDiff.toFixed(2)} / ${slPoints} pts)`,
    `• Take Profit 1 (1:${rrr.toFixed(1)}): <b>${tp1.toFixed(digits)}</b> (+$${tp1Diff.toFixed(2)})`,
    `• Take Profit 2 (1:3.0): <b>${tp2.toFixed(digits)}</b> (+$${tp2Diff.toFixed(2)})`,
    `• Rekomendasi Lot (${result.effectiveRiskPercent}% Risk, ${risk?.contractSize ?? 100} oz): <b>${lot.toFixed(2)} lot</b>${risk?.minLotClamped && risk.actualRiskPercent !== undefined ? ` ⚠️ <i>(min lot -&gt; aktual ~${risk.actualRiskPercent}% risk)</i>` : ''}`,
    ...preNewsRiskNoteLines,
    '',
    ...formatDiagnostic4GatesLines(result, pointSize, maxSpreadPoints),
    '',
    `🕒 ${escapeHtml(result.timestampWib)}`,
  ].join('\n');
}

export function formatAnalisaMessage(
  result: DecisionValidationResult,
  pointSize: number,
  feed?: FeedHealthSnapshot,
  maxSpreadPoints = 45
): string {
  if ((result.decision === 'BUY' || result.decision === 'SELL') && result.signal) {
    return format3StageSignalNotification(result, pointSize, feed, maxSpreadPoints);
  }

  const digits = deriveDigitsFromPoint(pointSize);
  const stdSpreadPoints = normalizeSpreadToStandardPoints(result.tick.spreadPoints, pointSize);
  const badge = formatFeedBadgeLine(feed, result.tick.timestampMs);
  const overextendedLines =
    result.overextension.isOverextended && result.overextension.banner
      ? ['', `<b>${escapeHtml(result.overextension.banner)}</b>`]
      : [];

  if (result.decision === 'WAIT_RETEST' && result.retestPlan) {
    const rp = result.retestPlan;
    return [
      `⏳ <b>WAIT RETEST (${rp.side} ON PULLBACK)</b>`,
      `<code>[MODE: READ-ONLY ADVISORY • ${result.strategyMode.toUpperCase()}]</code>`,
      ...(badge ? [badge] : []),
      ...overextendedLines,
      `🎯 <b>Confluence Score: ${result.confluenceScore.total}/100</b> (Tren ${result.confluenceScore.trendAndMacroScore}/35 | S/R ${result.confluenceScore.locationAndBosScore}/35 | Trigger ${result.confluenceScore.triggerAndRsiScore}/30)`,
      '',
      `💵 Bid / Ask: <b>${result.tick.bid.toFixed(digits)}</b> / <b>${result.tick.ask.toFixed(digits)}</b> | Spread: <b>${stdSpreadPoints} pts</b>`,
      '',
      '<b>🎯 Rekomendasi Zona Retest (Anti-Chasing):</b>',
      `• Zona Entry Ideal (38.2%–61.8%): <b>${rp.zoneLow.toFixed(digits)} – ${rp.zoneHigh.toFixed(digits)}</b> (Ideal: <code>${rp.idealEntry.toFixed(digits)}</code>)`,
      `• Proyeksi SL: <code>${rp.stopLoss.toFixed(digits)}</code> | TP1 (1:${rp.projectedRrr.toFixed(1)}): <code>${rp.takeProfit1.toFixed(digits)}</code> | TP2 (1:3): <code>${rp.takeProfit2.toFixed(digits)}</code>`,
      `• Lot Saran (${rp.riskPercent}% Risk): <code>${rp.recommendedLot.toFixed(2)} lot</code>`,
      `⚠️ <i>${escapeHtml(rp.reason)}</i>`,
      '',
      ...formatDiagnostic4GatesLines(result, pointSize, maxSpreadPoints),
      '',
      `🕒 ${escapeHtml(result.timestampWib)}`,
    ].join('\n');
  }

  return [
    '⚪ <b>WAIT &amp; SEE (BELUM VALID ENTRY)</b>',
    `<code>[MODE: READ-ONLY ADVISORY • ${result.strategyMode.toUpperCase()}]</code>`,
    ...(badge ? [badge] : []),
    ...overextendedLines,
    `🎯 <b>Confluence Score: ${result.confluenceScore.total}/100</b> (Tren ${result.confluenceScore.trendAndMacroScore}/35 | S/R ${result.confluenceScore.locationAndBosScore}/35 | Trigger ${result.confluenceScore.triggerAndRsiScore}/30)`,
    '',
    `💵 Bid / Ask: <b>${result.tick.bid.toFixed(digits)}</b> / <b>${result.tick.ask.toFixed(digits)}</b> | Spread: <b>${stdSpreadPoints} pts</b>`,
    '',
    ...formatDiagnostic4GatesLines(result, pointSize, maxSpreadPoints),
    '',
    `🕒 ${escapeHtml(result.timestampWib)}`,
  ].join('\n');
}

function formatNewsDualClock(timeMs: number, includeDate: boolean): string {
  const wib = getWibDateParts(timeMs);
  const mt5 = getMt5ServerClockParts(timeMs);
  const mt5Hm = mt5.clock.replace(/\s*MT5$/i, '');
  const clockStr = `🕒 ${wib.clock} (${mt5Hm} Server MT5)`;
  if (!includeDate) {
    return clockStr;
  }
  const weekday = new Intl.DateTimeFormat('id-ID', {
    timeZone: 'Asia/Jakarta',
    weekday: 'short',
  }).format(new Date(timeMs));
  return `${weekday}, ${wib.dateKey} | ${clockStr}`;
}

function formatNewsEventStatus(ev: EconomicEvent, nowMs: number): string {
  const cfg = STRATEGY_CONFIG.newsGuard;
  const tier = resolveEventTier(ev);
  if (tier === 'TIER2_MODERATE') {
    const preMs = cfg.tier2PreReleaseBlackoutMinutes * 60_000;
    const postMs = cfg.tier2PostReleaseBlackoutMinutes * 60_000;
    const spreadEndMs = cfg.tier2PostSpreadWindowMinutes * 60_000;
    if (nowMs >= ev.timeMs - preMs && nowMs <= ev.timeMs + postMs) {
      return '🛑 Blackout Active';
    }
    if (nowMs > ev.timeMs + postMs && nowMs <= ev.timeMs + spreadEndMs) {
      return '📏 Validasi Spread';
    }
    if (nowMs > ev.timeMs + spreadEndMs) {
      return '✅ Selesai';
    }
    return '📅 Terjadwal (Compact Guard T-10m)';
  }

  const preStartMs = cfg.preNewsStartMinutes * 60_000;
  const cutoffMs = cfg.preNewsCutoffMinutes * 60_000;
  const preBlackoutMs = cfg.preReleaseBlackoutMinutes * 60_000;
  const postBlackoutMs = cfg.postReleaseBlackoutMinutes * 60_000;
  const postEndMs = cfg.postNewsWindowEndMinutes * 60_000;

  if (nowMs >= ev.timeMs - preBlackoutMs && nowMs <= ev.timeMs + postBlackoutMs) {
    return '🛑 Blackout Active';
  }
  if (nowMs >= ev.timeMs - cutoffMs && nowMs < ev.timeMs - preBlackoutMs) {
    return '⛔ Pre-News Cutoff';
  }
  if (nowMs > ev.timeMs + postBlackoutMs && nowMs <= ev.timeMs + postEndMs) {
    return '⚡ Post-News Window';
  }
  if (nowMs >= ev.timeMs - preStartMs && nowMs < ev.timeMs - cutoffMs) {
    return '⏳ Pre-News Window';
  }
  if (nowMs > ev.timeMs + postEndMs) {
    return '✅ Selesai';
  }
  return '📅 Terjadwal (4-Phase Guard)';
}

function formatNewsEventRow(ev: EconomicEvent, nowMs: number, includeDate: boolean): string {
  const tier = resolveEventTier(ev);
  const tierLabel = tier === 'TIER2_MODERATE' ? '[TIER-2 PROMOTED]' : '[TIER-1 HIGH]';
  const timeStr = formatNewsDualClock(ev.timeMs, includeDate);
  const statusStr = formatNewsEventStatus(ev, nowMs);
  const forecastStr = ev.forecast ? ` (Est: ${escapeHtml(ev.forecast)})` : '';
  return `• ${escapeHtml(timeStr)} | <code>${tierLabel}</code> — <b>${escapeHtml(ev.title)}</b>${forecastStr} • <i>${escapeHtml(statusStr)}</i>`;
}

export function formatNewsMessage(calendar: CalendarCheckResult, nowDualTime: string): string {
  const refNowMs = calendar.evaluatedAtMs || Date.now();
  const isWeekendClosed = isGoldMarketClosedWib(refNowMs);
  const onlyTier2Blackout =
    calendar.activeBlackoutEvents.length > 0 &&
    calendar.activeBlackoutEvents.every((e) => resolveEventTier(e) === 'TIER2_MODERATE');

  const statusBadge = calendar.isBlackout
    ? onlyTier2Blackout
      ? '🔴 <b>STATUS: NEWS BLACKOUT (Compact Guard: T-10m s/d T+5m Rilis USD Tier-2)</b>'
      : '🔴 <b>STATUS: NEWS BLACKOUT (Fase 1B: T-15m s/d T+5m Rilis Berita USD)</b>'
    : calendar.isPreNewsCutoff
      ? '⛔ <b>STATUS: PRE-NEWS CUTOFF (Fase 1A: T-45m s/d T-15m — Tahan Entry Baru)</b>'
      : calendar.isPostNewsWindow
        ? '⚡ <b>STATUS: POST-NEWS MOMENTUM WINDOW (Fase 2: T+5m s/d T+30m)</b>'
        : calendar.isPreNewsPositioning
          ? '⏳ <b>STATUS: PRE-NEWS POSITIONING (Fase 0: T-180m s/d T-45m — Risk 0.5%)</b>'
          : '🟢 <b>STATUS: NORMAL / AMAN (Tidak berada dalam jendela blackout USD)</b>';

  const eventsList =
    calendar.todaysHighImpactUsdEvents.length > 0
      ? calendar.todaysHighImpactUsdEvents.map((ev) => formatNewsEventRow(ev, refNowMs, false))
      : isWeekendClosed
        ? [
            '• ⏸️ <b>Pasar XAU/USD tutup akhir pekan hingga Senin 05:00 WIB</b> (tidak ada jadwal rilis hari ini).',
          ]
        : [
            '• Tidak ada jadwal berita USD Tier-1 / Tier-2 hari ini (atau kalender sedang mode fallback).',
          ];

  const todayIds = new Set(calendar.todaysHighImpactUsdEvents.map((e) => e.id));
  const upcomingLater = (calendar.upcomingWeekEvents ?? []).filter((e) => !todayIds.has(e.id));

  const upcomingLines: string[] = [];
  if (isWeekendClosed && calendar.todaysHighImpactUsdEvents.length === 0) {
    upcomingLines.push('', '<b>📆 Pratinjau Jadwal Penting Pekan Depan:</b>');
    if (upcomingLater.length > 0) {
      upcomingLines.push(
        ...upcomingLater.slice(0, 10).map((ev) => formatNewsEventRow(ev, refNowMs, true))
      );
    } else {
      upcomingLines.push(
        '• Pratinjau jadwal penting pekan depan belum tersedia di feed kalender saat ini.'
      );
    }
  } else if (upcomingLater.length > 0) {
    upcomingLines.push('', '<b>📆 Jadwal Penting Pekan Berjalan (Mendatang):</b>');
    upcomingLines.push(
      ...upcomingLater.slice(0, 10).map((ev) => formatNewsEventRow(ev, refNowMs, true))
    );
  }

  return [
    '<b>📅 KALENDER EKONOMI XAU-SENSITIVE USD (WIB / MT5)</b>',
    '',
    statusBadge,
    `• Sumber Data: <code>${escapeHtml(calendar.source)}</code>`,
    '',
    '<b>Jadwal Hari Ini:</b>',
    ...eventsList,
    ...upcomingLines,
    '',
    `🕒 Dicek pada: ${escapeHtml(nowDualTime)}`,
  ].join('\n');
}

export function formatMacroMessage(fundamental: FundamentalAnalysisResult): string {
  const scoreStr =
    fundamental.score >= 0 ? `+${fundamental.score}` : `${fundamental.score}`;

  return [
    '<b>🌍 KONTEKS FUNDAMENTAL &amp; MAKRO XAU/USD</b>',
    '',
    `• DXY (USD Index): <b>${fundamental.dxy.trend}</b> (${fundamental.dxy.price ?? 'N/A'}, src: <code>${fundamental.dxy.source}</code>)`,
    `• Kebijakan The Fed: <b>${fundamental.macro.fedStance}</b>`,
    `• Risiko Safe Haven: <b>${fundamental.macro.safeHavenRisk}</b>`,
    `• Skor Fundamental Total: <b>${scoreStr} / 3 (${fundamental.bias})</b>`,
    '',
    '<b>Rincian Skor:</b>',
    ...fundamental.reasons.map((r) => `• ${escapeHtml(r)}`),
    '',
    '<b>Ubah Bias Makro Kapan Saja:</b>',
    '• <code>/macro fed hawkish|neutral|dovish</code>',
    '• <code>/macro risk normal|elevated</code>',
    '',
    `🕒 Terakhir diubah: ${escapeHtml(fundamental.macro.updatedAtWib)}`,
  ].join('\n');
}

export function formatFeedStatusMessage(
  feed: FeedHealthSnapshot,
  account?: AccountSnapshot,
  resourceUsage?: ProviderResourceUsage
): string {
  const statusBadge =
    feed.status === 'HEALTHY'
      ? '🟢 <b>HEALTHY (Live Mengalir)</b>'
      : feed.status === 'MARKET_CLOSED'
        ? '⏸️ <b>PASAR LIBUR AKHIR PEKAN</b>'
        : feed.status === 'INITIALIZING'
          ? '🟡 <b>MENUNGGU TICK PERTAMA</b>'
          : '🔴 <b>STALE / TERPUTUS</b>';

  const ageLabel =
    feed.ageSeconds !== null ? `${feed.ageSeconds} detik lalu` : 'Belum ada tick';
  const latencyLabel =
    feed.lastLatencyMs !== null ? `${feed.lastLatencyMs} ms` : 'N/A';

  const feedHeader =
    feed.source === 'DERIV_LIVE'
      ? '<b>🔌 STATUS KONEKSI FEED DERIV (READ-ONLY)</b>'
      : feed.source === 'CTRADER_LIVE'
        ? '<b>🔌 STATUS KONEKSI FEED cTRADER OPEN API</b>'
        : '<b>🔌 STATUS KONEKSI FEED &amp; AKUN MT5</b>';
  const feedModeBadge =
    feed.source === 'DERIV_LIVE'
      ? '<code>[MODE: READ-ONLY PUBLIC FEED]</code>'
      : feed.source === 'CTRADER_LIVE'
        ? '<code>[MODE: READ-ONLY ADVISORY v1]</code>'
        : '<code>[MODE: READ-ONLY (Investor Password Only)]</code>';

  const lines = [
    feedHeader,
    feedModeBadge,
    '',
    `• Status Feed: ${statusBadge}`,
    `• Sumber Aktif: <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b> (<code>${escapeHtml(feed.providerName)}</code>)`,
    `• Simbol Terdeteksi: <code>${escapeHtml(feed.symbol)}</code>`,
    `• Contract Size / Min Lot: <b>${feed.contractSize} oz</b> / <b>${feed.minVolume} lot</b>`,
    `• Umur Tick Terakhir: <b>${escapeHtml(ageLabel)}</b>`,
    `• Latency Fetch: <b>${escapeHtml(latencyLabel)}</b>`,
    `• Status Market XAU/USD: <b>${feed.marketClosed ? 'TUTUP (Akhir Pekan)' : 'BUKA'}</b>`,
    `• Auto-Signal Guard: <b>${feed.signalBlocked ? 'DIBLOKIR' : 'AKTIF'}</b>${feed.blockReason ? ` (${escapeHtml(feed.blockReason)})` : ''}`,
  ];

  if (account) {
    lines.push(
      '',
      '<b>Info Akun Broker (Read-Only):</b>',
      `• Server / Broker: <code>${escapeHtml(account.server ?? 'N/A')}</code> (${escapeHtml(account.broker ?? 'N/A')})`,
      `• Tipe Akun: <b>${escapeHtml(account.accountType ?? 'N/A')}</b> | Balance: <b>$${account.balance.toFixed(2)}</b> | Equity: <b>$${account.equity.toFixed(2)}</b>`
    );
  }

  if (resourceUsage) {
    const dailyCapLabel =
      resourceUsage.maxCallsPerDay > 0 ? String(resourceUsage.maxCallsPerDay) : '∞';
    const cooldownLabel =
      resourceUsage.cooldownRemainingSec > 0
        ? `⏳ Cooldown ${resourceUsage.cooldownRemainingSec} dtk`
        : '🟢 Aman';
    lines.push(
      '',
      '<b>Proteksi Resource &amp; Kuota API:</b>',
      `• Mode Koneksi: <code>${escapeHtml(resourceUsage.mode)}</code>${resourceUsage.weekendUndeployed ? ' (Standby Akhir Pekan)' : ''}`,
      `• Pemakaian REST/RPC: <b>${resourceUsage.callsLastMinute}/${resourceUsage.maxCallsPerMinute}</b> /mnt | <b>${resourceUsage.callsLastHour}/${resourceUsage.maxCallsPerHour}</b> /jam | <b>${resourceUsage.callsToday}/${dailyCapLabel}</b> /hari`,
      `• Cache Hits: <b>${resourceUsage.cacheHits}x</b> | HTTP 429: <b>${resourceUsage.total429Count}x</b> | Status: ${cooldownLabel}`
    );
  }

  if (feed.lastError) {
    lines.push('', `⚠️ Error terakhir: <code>${escapeHtml(feed.lastError)}</code>`);
  }

  if (feed.lastTickWib) {
    lines.push('', `🕒 Tick terakhir: ${escapeHtml(feed.lastTickWib)}`);
  }

  return lines.join('\n');
}

export function formatFeedStaleAlertMessage(feed: FeedHealthSnapshot): string {
  return [
    '🔴 <b>PERINGATAN FEED TERPUTUS / HARGA BASI</b>',
    '',
    `• Sumber: <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b>`,
    `• Simbol: <code>${escapeHtml(feed.symbol)}</code>`,
    `• Detail: ${escapeHtml(feed.blockReason ?? 'Tidak ada tick baru')}`,
    '• Tindakan Sistem: Pengiriman sinyal BUY/SELL otomatis <b>DIBLOKIR</b> sementara hingga feed live kembali normal.',
    ...(feed.lastError ? [`• Error: <code>${escapeHtml(feed.lastError)}</code>`] : []),
    '',
    `🕒 ${escapeHtml(formatWibTimestamp(Date.now()))}`,
  ].join('\n');
}

export function formatFeedRecoveredAlertMessage(feed: FeedHealthSnapshot): string {
  return [
    '✅ <b>FEED RECOVERED — HARGA LIVE NORMAL KEMBALI</b>',
    '',
    `• Sumber: <b>${escapeHtml(formatFeedSourceLabel(feed.source))}</b>`,
    `• Simbol: <code>${escapeHtml(feed.symbol)}</code>`,
    '• Status: Harga real-time kembali mengalir. Pengiriman sinyal otomatis diaktifkan kembali.',
    '',
    `🕒 ${escapeHtml(formatWibTimestamp(Date.now()))}`,
  ].join('\n');
}

export function formatNewsBlackoutAlertMessage(params: {
  title: string;
  timeWib: string;
}): string {
  return [
    '⚠️ <b>NEWS BLACKOUT — PERINGATAN VOLATILITAS XAU/USD</b>',
    '',
    `• Berita High-Impact USD: <b>${escapeHtml(params.title)}</b>`,
    `• Jadwal Rilis: <b>${escapeHtml(params.timeWib)}</b>`,
    '• Status: Fase 1 Hard Blackout (T-15m s/d T+5m). Sinyal diblokir hingga T+5m & dievaluasi kondisional pada T+5m–T+30m.',
  ].join('\n');
}

export function formatWaitRetestAlertMessage(params: {
  symbol: string;
  strategyMode: StrategyMode;
  confluenceScoreTotal: number;
  bid: number;
  ask: number;
  side: 'BUY' | 'SELL';
  zoneLow: number;
  zoneHigh: number;
  stopLoss: number;
  takeProfit1: number;
  riskPercent: number;
  recommendedLot: number;
  reason: string;
}): string {
  return [
    `⏳ <b>WAIT RETEST (${params.side} ON PULLBACK) — ${escapeHtml(params.symbol)}</b>`,
    `<code>[MODE: ${params.strategyMode.toUpperCase()} • SCORE ${params.confluenceScoreTotal}/100]</code>`,
    '',
    `• Harga Saat Ini: <b>${params.bid.toFixed(2)}</b> / <b>${params.ask.toFixed(2)}</b>`,
    `• Zona Entry Ideal (38.2%–61.8%): <b>${params.zoneLow.toFixed(2)} – ${params.zoneHigh.toFixed(2)}</b>`,
    `• Proyeksi SL: <code>${params.stopLoss.toFixed(2)}</code> | TP1 (1:2): <code>${params.takeProfit1.toFixed(2)}</code> | Lot (${params.riskPercent}%): <code>${params.recommendedLot.toFixed(2)}</code>`,
    `• Catatan: ${escapeHtml(params.reason)}`,
  ].join('\n');
}

export function formatOverextendedAlertMessage(params: {
  symbol: string;
  banner: string;
  bid: number;
  ask: number;
  vwap: number | null;
  h1Atr14: number;
}): string {
  const vwapStr = params.vwap !== null ? params.vwap.toFixed(2) : 'N/A';
  return [
    `<b>${escapeHtml(params.banner)}</b>`,
    `<code>[ANTI-FOMO EXHAUSTION GUARD • ${escapeHtml(params.symbol)}]</code>`,
    '',
    `• Bid / Ask: <b>${params.bid.toFixed(2)}</b> / <b>${params.ask.toFixed(2)}</b>`,
    `• Intraday VWAP: <code>${vwapStr}</code> | ATR(14) H1: <code>$${params.h1Atr14.toFixed(2)}</code>`,
    '• Tindakan: Sinyal entry baru diblokir otomatis sampai terjadi konsolidasi / pullback sehat.',
  ].join('\n');
}

export function formatForensicTelegramMessage(report: ForensicReport): string {
  if (!report.available) {
    return [
      `🔬 <b>FORENSIC CANDLE — ${escapeHtml(report.symbol)}</b>`,
      `<code>[${escapeHtml(report.dateKey)} • ${escapeHtml(report.windowLabel)}]</code>`,
      '',
      `⚠️ ${escapeHtml(report.reason ?? 'Data candle belum tersedia untuk rentang ini.')}`,
    ].join('\n');
  }

  const a = report.anatomy;
  const s = report.structure;
  const m = report.microstructure;
  const o = report.optimalMath;
  const sign = a.netChangeUsd >= 0 ? '+' : '';

  const sweepLine = s.preMidpointSweep.detected
    ? `✅ Sweep ${escapeHtml(s.preMidpointSweep.sweptLevelLabel ?? '')} (<code>${s.preMidpointSweep.sweptLevelPrice?.toFixed(2) ?? 'N/A'}</code> → ekstrem <code>${s.preMidpointSweep.extremePrice?.toFixed(2) ?? 'N/A'}</code> @ ${escapeHtml(s.preMidpointSweep.timeWib ?? '')})`
    : '❌ Tidak ada liquidity sweep sebelum midpoint';

  const bosLine = s.breakoutBos.detected
    ? `✅ BoS tembus <b>${escapeHtml(s.breakoutBos.levelLabel ?? '')}</b> (<code>${s.breakoutBos.levelPrice?.toFixed(2) ?? 'N/A'}</code> → close <code>${s.breakoutBos.breakClosePrice?.toFixed(2) ?? 'N/A'}</code> @ ${escapeHtml(s.breakoutBos.timeWib ?? '')})`
    : '❌ Belum terdeteksi BoS terhadap Asian H/L, VWAP, atau H1 S/R';

  return [
    `🔬 <b>BEDAH FORENSIC CANDLE — ${escapeHtml(report.symbol)}</b>`,
    `<code>[${escapeHtml(report.dateKey)} • ${escapeHtml(report.windowLabel)} • ${report.granularityUsed} (${report.candlesAnalyzed} bars)]</code>`,
    '',
    '<b>1. Anatomi Pergerakan:</b>',
    `• Open: <code>${a.openPrice.toFixed(2)}</code> | Sweep Low: <code>${a.sweepLow.toFixed(2)}</code> (${escapeHtml(a.sweepLowTimeWib)})`,
    `• High: <code>${a.windowHigh.toFixed(2)}</code> (${escapeHtml(a.windowHighTimeWib)}) | Close: <code>${a.closePrice.toFixed(2)}</code>`,
    `• Total Range: <b>$${a.totalRangeUsd.toFixed(2)}</b> (${a.totalRangePct.toFixed(2)}%) | Net: <b>${sign}$${a.netChangeUsd.toFixed(2)}</b> (${sign}${a.netChangePct.toFixed(2)}%)`,
    `• Akselerasi Max: <b>${escapeHtml(a.maxAcceleration.timeWib)}</b> (${a.maxAcceleration.open.toFixed(2)} → ${a.maxAcceleration.close.toFixed(2)}, range $${a.maxAcceleration.rangeUsd.toFixed(2)})`,
    '',
    '<b>2. Pemicu Struktur:</b>',
    `• VWAP: <code>${s.vwapBeforeWindow?.toFixed(2) ?? 'N/A'}</code> | Asian H/L: <code>${s.asianHigh?.toFixed(2) ?? 'N/A'}</code> / <code>${s.asianLow?.toFixed(2) ?? 'N/A'}</code>`,
    `• ${sweepLine}`,
    `• ${bosLine}`,
    '',
    '<b>3. Mikrostruktur &amp; Volatilitas:</b>',
    `• Candle / ATR(14) Normal: <b>${m.atrRatio.toFixed(2)}x</b> (ATR ${report.granularityUsed}: $${m.normalTfAtr14.toFixed(2)}, H1: $${m.h1Atr14.toFixed(2)})`,
    `• Body Efficiency: <b>${(m.bodyEfficiency * 100).toFixed(1)}%</b> | Spike Volume: <b>${m.volumeSpikeRatio.toFixed(2)}x</b> (${m.triggerVolume} vs avg ${m.baselineAvgVolume})`,
    `• DXY: <b>${escapeHtml(m.dxySummary)}</b>`,
    `• News (±60m): ${escapeHtml(m.nearbyNews.length > 0 ? m.nearbyNews.join(' | ') : 'Tidak ada High-Impact USD')}`,
    '',
    '<b>4. Titik Entry Optimal &amp; Batas Overextended:</b>',
    `• Entry Awal Valid: <b>${o.side} @ ${o.optimalEntryPrice.toFixed(2)}</b> (${escapeHtml(o.optimalEntryTimeWib ?? 'N/A')})`,
    `• SL (1x ATR): <code>${o.stopLoss.toFixed(2)}</code> | TP1 (1:${o.rrr.toFixed(1)}): <code>${o.takeProfit1.toFixed(2)}</code> | TP2 (1:3): <code>${o.takeProfit2.toFixed(2)}</code>`,
    `• Batas Overextended (2.5x ATR H1): <code>${o.overextendedThresholdPrice?.toFixed(2) ?? 'N/A'}</code> → <b>${o.reachedOverextendedInWindow ? '🛑 TERLAMPAUI' : '✅ AMAN'}</b>`,
  ].join('\n');
}

export function formatSessionReminderMessage(params: {
  trigger: SessionReminderTrigger;
  tick?: MarketTick;
  feed?: FeedHealthSnapshot;
  isTest?: boolean;
}): string {
  const { trigger, tick, feed, isTest } = params;
  const badge = feed ? formatFeedBadgeLine(feed, tick?.timestampMs) : '';

  const lines = [
    `<b>${escapeHtml(trigger.window.title)}</b>`,
    ...(isTest
      ? ['<code>[SIMULASI TEST PENGINGAT SESI • READ-ONLY]</code>']
      : ['<code>[PENGINGAT JADWAL SESI • READ-ONLY]</code>']),
    ...(badge ? [badge] : []),
    '',
    `⏰ Jendela Aktif: <b>${escapeHtml(trigger.window.windowLabel)}</b> (Sekarang: <b>${escapeHtml(trigger.clockWib)}</b>)`,
  ];

  if (tick) {
    lines.push(
      `💵 Harga Saat Ini: Bid <b>${tick.bid.toFixed(2)}</b> / Ask <b>${tick.ask.toFixed(2)}</b> (Spread <b>${tick.spreadPoints} pts</b>)`
    );
  }

  lines.push(
    '',
    '<b>Fokus Monitoring:</b>',
    ...trigger.window.tips.map((tip) => `• ${escapeHtml(tip)}`),
    '',
    '💡 Ketik /analisa untuk rapor 4 syarat lengkap atau <code>/sesi off</code> untuk mematikan pengingat ini.',
    `🕒 ${escapeHtml(trigger.timestampWib)}`
  );

  return lines.join('\n');
}

export function formatSessionStatusMessage(params: {
  enabled: boolean;
  activeSession: SessionEvaluation;
  windowsStatus: SessionReminderWindowStatus[];
  marketClosed: boolean;
}): string {
  const statusBadge = params.enabled ? '🟢 AKTIF' : '⚪ NONAKTIF';
  const windowLines = params.windowsStatus.map((item) => {
    const activeTag = item.isActiveNow ? ' 🟢 <i>(Sedang Berlangsung)</i>' : '';
    const sentTag = item.sentToday ? '✅ Sudah diingatkan hari ini' : '⏳ Menunggu jadwal';
    return `• <b>${escapeHtml(item.window.shortLabel)}</b> (${escapeHtml(item.window.windowLabel)})${activeTag}\n  Status hari ini: ${sentTag}`;
  });

  return [
    '<b>⏰ PENGINGAT SESI TRADING XAU/USD (WIB)</b>',
    '',
    `• Status Pengingat: <b>${statusBadge}</b>`,
    `• Sesi Saat Ini: <b>${escapeHtml(params.activeSession.displayLabel)}</b> (${escapeHtml(params.activeSession.wibClock)})`,
    `• Status Market: <b>${params.marketClosed ? 'TUTUP (Akhir Pekan)' : 'BUKA'}</b>`,
    '',
    '<b>Jadwal Notifikasi Otomatis:</b>',
    ...windowLines,
    '',
    '<b>Perintah:</b>',
    '• <code>/sesi on</code> / <code>/sesi off</code> — Aktifkan / matikan pengingat',
    '• <code>/sesi test</code> (atau <code>/sesi test overlap</code>) — Kirim contoh notifikasi',
  ].join('\n');
}

export function formatPreNewsBreakEvenReminderMessage(params: {
  eventTitle: string;
  eventTimeUtcMs: number;
  signals: PreNewsSignalRecord[];
  tick?: MarketTick;
  nowMs?: number;
}): string {
  const nowMs = params.nowMs ?? Date.now();
  const minsRemaining = Math.max(1, Math.round((params.eventTimeUtcMs - nowMs) / 60_000));
  const wibNow = getWibDateParts(nowMs);
  const mt5Now = getMt5ServerClockParts(nowMs);
  const mt5NowHm = mt5Now.clock.replace(/\s*MT5$/i, '');
  const wibRelease = getWibDateParts(params.eventTimeUtcMs);

  const signalLines = params.signals.map(
    (s) =>
      `• <b>${s.direction} @ ${s.entryPrice.toFixed(2)}</b> | SL Awal: <code>${s.stopLoss.toFixed(2)}</code> | TP1: <code>${s.takeProfit1.toFixed(2)}</code>`
  );

  const livePriceLine = params.tick
    ? `💵 Harga XAU/USD Live: Bid <b>${params.tick.bid.toFixed(2)}</b> / Ask <b>${params.tick.ask.toFixed(2)}</b> (Spread <b>${params.tick.spreadPoints} pts</b>)`
    : '💵 Harga XAU/USD Live: <i>Menunggu tick live</i>';

  return [
    `🛡️ <b>PENGINGAT PROTEKSI PRE-NEWS (${minsRemaining} MENIT LAGI RILIS ${escapeHtml(params.eventTitle)})</b>`,
    '<code>[PROTEKSI SL+ / BREAK-EVEN • READ-ONLY]</code>',
    '',
    `🕒 ${escapeHtml(wibNow.clock)} (${escapeHtml(mt5NowHm)} Server MT5) | Rilis: ${escapeHtml(wibRelease.clock)}`,
    '',
    '<b>Ringkasan Sinyal Pre-News Sebelumnya:</b>',
    ...signalLines,
    livePriceLine,
    '',
    '⚠️ <i>Jika posisi masih berjalan dan sudah profit, segera geser Stop Loss ke titik impas (Break-Even / SL+) atau amankan sebagian profit di MT5 sebelum spread melebar.</i>',
  ].join('\n');
}

function formatScalpingProtectionLines(result: ScalpingValidationResult): string[] {
  const icon = (ok: boolean) => (ok ? '✅' : '❌');
  const p = result.protections;
  const m = result.metrics;
  const digits = result.digits;
  const vwapStr = m.vwap !== null ? m.vwap.toFixed(digits) : 'N/A';
  const supStr = m.nearestSupport !== null ? m.nearestSupport.toFixed(digits) : 'N/A';
  const resStr = m.nearestResistance !== null ? m.nearestResistance.toFixed(digits) : 'N/A';
  const headroomStr = m.headroomUsd !== null ? `$${m.headroomUsd.toFixed(2)}` : 'Terbuka';

  return [
    '<b>🛡️ Rapor Proteksi &amp; Kondisi Chart:</b>',
    `${icon(p.spreadOk)} Spread: <b>${result.spreadPoints}/${result.maxSpreadPoints} pts</b> (Median ${result.tickMicrostructure.medianSpreadPoints} pts)`,
    `${icon(p.newsOk && p.sessionOk)} Kalender &amp; Sesi: <b>${escapeHtml(result.session.displayLabel)}</b> | News: <b>${escapeHtml(result.calendar.status)}</b>`,
    `${icon(p.volatilityOk)} Volatilitas: ATR M5 <b>$${m.m5Atr14.toFixed(2)}</b> | M15 <b>$${m.m15Atr14.toFixed(2)}</b> | H1 <b>$${m.h1Atr14.toFixed(2)}</b>`,
    `${icon(p.rsiOk && p.overextensionOk)} Momentum &amp; Anti-Pucuk: RSI M5 <b>${m.m5Rsi14.toFixed(1)}</b> | M15 <b>${m.m15Rsi14.toFixed(1)}</b>`,
    `${icon(p.headroomOk)} S/R &amp; VWAP: S <code>${supStr}</code> / R <code>${resStr}</code> | VWAP <code>${vwapStr}</code> | Ruang: <b>${headroomStr}</b>`,
    `${icon(p.tickFlowOk)} Trend &amp; Flow: M1 <b>${m.m1Trend}</b> | M5 <b>${m.m5Trend}</b> | M15 <b>${m.m15Trend}</b> | H1 <b>${m.h1Trend}</b>`,
  ];
}

export function formatScalpingSignalNotification(
  result: ScalpingValidationResult,
  feed?: FeedHealthSnapshot
): string {
  const digits = result.digits;
  const isBuy = result.decision === 'BUY';
  const sideEmoji = isBuy ? '🟢' : '🔴';
  const moveVerb = isBuy ? 'NAIK' : 'TURUN';
  const tpSign = isBuy ? '+' : '-';
  const entry = result.entry ?? (isBuy ? result.tick.ask : result.tick.bid);
  const takeProfit =
    result.takeProfit ?? (isBuy ? entry + result.tpUsd : entry - result.tpUsd);
  const stopLoss =
    result.stopLoss ?? (isBuy ? entry - result.slUsd : entry + result.slUsd);
  const badge = formatFeedBadgeLine(feed, result.tick.timestampMs);
  const perMinLot = roundPrice(result.tpUsd * 0.01 * result.contractSize, 2);
  const perMinLotSl = roundPrice(result.slUsd * 0.01 * result.contractSize, 2);

  return [
    `${sideEmoji} ⚡ <b>${result.decisionLabel} — ${escapeHtml(result.tick.symbol)}</b>`,
    result.isSimulation
      ? '<code>[SIMULASI TEST SCALPING • READ-ONLY]</code>'
      : '<code>[AUTO SCALPING ADVISORY • READ-ONLY]</code>',
    ...(badge ? [badge] : []),
    '',
    `📊 <b>Analisa Chart:</b> Harga berpotensi <b>${moveVerb}</b> menuju <b>${takeProfit.toFixed(digits)}</b> (${tpSign}$${result.tpUsd.toFixed(2)})`,
    `🎯 <b>Skor Scalping: ${result.confidenceScore.total}/100</b> (Tren ${result.confidenceScore.trendScore}/30 | Trigger ${result.confidenceScore.triggerScore}/30 | RSI ${result.confidenceScore.momentumScore}/15 | Flow ${result.confidenceScore.structureAndFlowScore}/25)`,
    '',
    '<b>Rencana Eksekusi Manual:</b>',
    `• Bid / Ask: <b>${result.tick.bid.toFixed(digits)}</b> / <b>${result.tick.ask.toFixed(digits)}</b> | Spread: <b>${result.spreadPoints} pts</b>`,
    `• Entry (${isBuy ? 'Ask' : 'Bid'}): <b>${entry.toFixed(digits)}</b>`,
    `• Take Profit (TP): <b>${takeProfit.toFixed(digits)}</b> (+$${result.tpUsd.toFixed(2)} / ${result.tpPoints} pts)`,
    `• Stop Loss (SL): <b>${stopLoss.toFixed(digits)}</b> (-$${result.slUsd.toFixed(2)} / ${result.slPoints} pts)`,
    `• Risk / Reward: <b>1 : ${result.rrr.toFixed(1)}</b>`,
    `• Rekomendasi Lot (${result.effectiveRiskPercent}% Risk, ${result.contractSize} oz): <b>${result.recommendedLot.toFixed(2)} lot</b> (Target +$${result.projectedProfitUsd.toFixed(2)} | Risiko -$${result.projectedLossUsd.toFixed(2)})`,
    `• Acuan 0.01 Lot: TP <b>+$${perMinLot.toFixed(2)}</b> | SL <b>-$${perMinLotSl.toFixed(2)}</b>`,
    ...(result.minLotClamped
      ? [
          `⚠️ <i>Lot terkunci min broker 0.01 (risiko aktual ~${result.actualRiskPercent.toFixed(2)}% = $${result.projectedLossUsd.toFixed(2)}).</i>`,
        ]
      : []),
    '',
    '<b>Alasan Chart &amp; Teknikal:</b>',
    ...result.reasons.map((r) => `• ${escapeHtml(r)}`),
    '',
    ...formatScalpingProtectionLines(result),
    '',
    `🕒 ${escapeHtml(result.timestampWib)}`,
  ].join('\n');
}

export function formatScalpingAnalysisMessage(
  result: ScalpingValidationResult,
  scalpAutoEnabled: boolean,
  feed?: FeedHealthSnapshot,
  modeStatus?: AutoModeStatus
): string {
  const modeLine = modeStatus
    ? `• Mode 3-Tahap: ${formatModeStatusSummaryLine(modeStatus)}`
    : null;
  const formatZoneLine = (
    emoji: string,
    label: string,
    band: { low: number; high: number; confluence: string[] },
    digits: number
  ): string => {
    const conf = band.confluence.length > 0 ? ` <i>(${escapeHtml(band.confluence.join(', '))})</i>` : '';
    return `• ${emoji} ${label}: <b>${band.low.toFixed(digits)} – ${band.high.toFixed(digits)}</b>${conf}`;
  };
  const zones = result.zones;
  const zoneLines: string[] = [];
  if (zones) {
    const d = result.digits;
    if (zones.buyNearZone) zoneLines.push(formatZoneLine('🟢', 'Buy Zone Dekat', zones.buyNearZone, d));
    if (zones.buyMainZone) zoneLines.push(formatZoneLine('🟢', 'Buy Zone Utama', zones.buyMainZone, d));
    if (zones.sellNearZone) zoneLines.push(formatZoneLine('🔴', 'Sell Zone Dekat', zones.sellNearZone, d));
    if (zones.sellMajorZone) zoneLines.push(formatZoneLine('🔴', 'Sell Zone Mayor', zones.sellMajorZone, d));
    if (zones.invalidationSide && zones.invalidationLevel !== null) {
      const dirText = zones.invalidationSide === 'BUY' ? 'bawah' : 'atas';
      const labelNote = zones.invalidationLabel ? ` <i>(${escapeHtml(zones.invalidationLabel)})</i>` : '';
      zoneLines.push(
        `• ⚠️ Invalidasi ${zones.invalidationSide}: close di ${dirText} <b>${zones.invalidationLevel.toFixed(d)}</b>${labelNote}`
      );
    }
  }
  const zoneBlock =
    zoneLines.length > 0
      ? ['', '<b>📍 Peta Zona Intraday (Referensi /scalp):</b>', ...zoneLines]
      : [];

  if (result.decision === 'BUY' || result.decision === 'SELL') {
    const signalHtml = formatScalpingSignalNotification(result, feed);
    return [
      signalHtml,
      `• Auto-Scalp Monitor: <b>${scalpAutoEnabled ? '🟢 AKTIF' : '⚪ NONAKTIF'}</b>`,
      ...(modeLine ? [modeLine] : []),
      ...zoneBlock,
    ].join('\n');
  }

  const digits = result.digits;
  const badge = formatFeedBadgeLine(feed, result.tick.timestampMs);
  const autoTag = scalpAutoEnabled ? '🟢 AKTIF' : '⚪ NONAKTIF';

  return [
    `🟡 ⚡ <b>ANALISA SCALPING — WAIT &amp; SEE (${escapeHtml(result.tick.symbol)})</b>`,
    `<code>[MODE: READ-ONLY ADVISORY • TP $${result.tpUsd.toFixed(2)} / SL $${result.slUsd.toFixed(2)}]</code>`,
    ...(badge ? [badge] : []),
    '',
    `💵 Bid / Ask: <b>${result.tick.bid.toFixed(digits)}</b> / <b>${result.tick.ask.toFixed(digits)}</b> | Spread: <b>${result.spreadPoints} pts</b>`,
    `🎯 <b>Skor Scalping: ${result.confidenceScore.total}/100</b> (Min ${result.confidenceScore.minRequiredScore}/100 | Tren ${result.confidenceScore.trendScore}/30 | Trigger ${result.confidenceScore.triggerScore}/30 | RSI ${result.confidenceScore.momentumScore}/15 | Flow ${result.confidenceScore.structureAndFlowScore}/25)`,
    `• Auto-Scalp Monitor: <b>${autoTag}</b> | Target: <b>TP $${result.tpUsd.toFixed(2)}</b> / <b>SL $${result.slUsd.toFixed(2)}</b> (1:${result.rrr.toFixed(1)})`,
    ...(modeLine ? [modeLine] : []),
    '',
    '<b>Alasan Tahan Entry (Proteksi Kerugian):</b>',
    ...result.reasons.map((r) => `• ${escapeHtml(r)}`),
    '',
    ...formatScalpingProtectionLines(result),
    ...zoneBlock,
    '',
    '💡 <i>Gunakan <code>/scalp set 10 10</code> untuk ubah TP/SL ($), <code>/scalp mode [strict|balanced|auto]</code> untuk mode, atau <code>/scalp test</code> untuk simulasi.</i>',
    `🕒 ${escapeHtml(result.timestampWib)}`,
  ].join('\n');
}

export function formatScalpBreakEvenReminderMessage(alert: ScalpBreakEvenAlert): string {
  const quoteLabel = alert.side === 'BUY' ? 'Bid' : 'Ask';
  return [
    `🛡️ <b>PENGINGAT BREAK-EVEN (SL+) — SCALPING ${alert.side}</b>`,
    `<code>[BREAK-EVEN ADVISORY • READ-ONLY • ${escapeHtml(alert.symbol)}]</code>`,
    '',
    `• Harga Saat Ini (${quoteLabel}): <b>${alert.currentPrice.toFixed(2)}</b> (<b>${alert.progressPercent.toFixed(0)}%</b> menuju TP)`,
    `• Floating Profit (0.01 lot): <b>+$${alert.floatingProfitUsd.toFixed(2)}</b>`,
    `• Entry: <code>${alert.entryPrice.toFixed(2)}</code> | TP: <code>${alert.takeProfit1.toFixed(2)}</code> | SL Awal: <code>${alert.stopLoss.toFixed(2)}</code>`,
    '',
    `💡 <b>Tindakan Manual:</b> Pertimbangkan geser SL ke harga entry (<code>${alert.entryPrice.toFixed(2)}</code> / sedikit plus untuk menutup spread) agar posisi aman jika harga berbalik arah.`,
    `🕒 ${escapeHtml(formatDualWibMt5Timestamp(alert.triggeredAtMs))}`,
  ].join('\n');
}

export function formatScalpingConfigMessage(params: {
  enabled: boolean;
  tpUsd: number;
  slUsd: number;
  updatedAtWib: string;
  modeStatus?: AutoModeStatus;
}): string {
  const rrr = params.slUsd > 0 ? roundPrice(params.tpUsd / params.slUsd, 2) : 1;
  return [
    '<b>⚡ PENGATURAN SCALPING XAU/USD</b>',
    '',
    `• Auto-Scalp Monitor: <b>${params.enabled ? '🟢 AKTIF' : '⚪ NONAKTIF'}</b>`,
    ...(params.modeStatus
      ? [`• Mode 3-Tahap: ${formatModeStatusSummaryLine(params.modeStatus)}`]
      : []),
    `• Take Profit (TP): <b>$${params.tpUsd.toFixed(2)}</b> pergerakan harga`,
    `• Stop Loss (SL): <b>$${params.slUsd.toFixed(2)}</b> pergerakan harga`,
    `• Risk / Reward: <b>1 : ${rrr.toFixed(1)}</b>`,
    `• Proteksi: Anti-Stacking (maks ${STRATEGY_CONFIG.scalping.antiStackingMaxOpenPerSide} OPEN/arah) | Cooldown pasca-SL <b>${STRATEGY_CONFIG.scalping.slCooldownMinutes}m</b> | Skor min <b>${STRATEGY_CONFIG.scalping.minConfidenceScore}/${STRATEGY_CONFIG.scalping.asianMinConfidenceScore}</b>`,
    `• Pengingat Break-Even (SL+): otomatis saat profit <b>${Math.round(STRATEGY_CONFIG.scalping.breakEvenTriggerRatio * 100)}%</b> menuju TP`,
    '',
    '<b>Perintah Cepat:</b>',
    '• <code>/scalp</code> — Analisa peluang scalping saat ini',
    '• <code>/scalp mode [strict|balanced|auto]</code> — Lihat/ubah mode strategi (auto adaptif 2 bar M15)',
    '• <code>/scalp on</code> / <code>/scalp off</code> — Nyalakan / matikan sinyal otomatis',
    '• <code>/scalp set &lt;tp&gt; [sl]</code> — Atur jarak TP &amp; SL ($), misal <code>/scalp set 10 10</code>',
    '• <code>/scalp test [buy|sell]</code> — Kirim simulasi sinyal scalping',
    '',
    `🕒 Diperbarui: ${escapeHtml(params.updatedAtWib)}`,
  ].join('\n');
}

export function formatMonthlySignalReportMessage(report: MonthlySignalReport): string {
  const s = report.summary;
  const p = report.pageSummary;
  const fmtSignedUsd = (val: number): string =>
    val >= 0 ? `+$${val.toFixed(2)}` : `-$${Math.abs(val).toFixed(2)}`;
  const winRateStr = s.winRatePercent !== null ? `${s.winRatePercent.toFixed(1)}%` : 'N/A';
  const lotRef = `${report.referenceLot.toFixed(2)} lot, ${report.referenceContractSize} oz`;
  const earliestLine =
    report.earliestRecordMs !== null
      ? `<i>Riwayat tercatat mulai ${escapeHtml(formatWibTimestamp(report.earliestRecordMs))}.</i>`
      : '<i>Belum ada riwayat sinyal tercatat.</i>';

  const headerLines = [
    `<b>📑 LAPORAN SINYAL — ${escapeHtml(report.monthLabel.toUpperCase())}</b>`,
    `<code>[READ-ONLY REPORT • HAL ${report.page}/${report.totalPages}]</code>`,
    '',
    `<b>📊 Total 1 Bulan (${escapeHtml(report.monthLabel)}):</b>`,
    `• Notifikasi: <b>${s.total}</b> (Scalp: <b>${s.scalpingCount}</b> | 3-Tahap: <b>${s.threeStageCount}</b>)`,
    `• ✅ TP: <b>${s.tpHitCount}</b> | ❌ SL: <b>${s.slHitCount}</b> | Win Rate: <b>${winRateStr}</b>`,
    `• 💰 Total Untung TP: <b>+$${s.totalProfitUsd.toFixed(2)}</b> | 💸 Total Rugi SL: <b>-$${s.totalLossUsd.toFixed(2)}</b>`,
    `• 🧮 <b>Net P&amp;L Bulan Ini: ${fmtSignedUsd(s.netPnlUsd)}</b> <i>(${lotRef})</i>`,
    `• ⏳ Open/Aktif: <b>${s.openCount}</b>${s.ambiguousCount > 0 ? ` | ⚠️ Ambigu: <b>${s.ambiguousCount}</b>` : ''}${s.noDataCount > 0 ? ` | ❔ No Data: <b>${s.noDataCount}</b>` : ''}`,
  ];

  if (report.records.length === 0) {
    return [
      ...headerLines,
      '',
      `ℹ️ Tidak ada notifikasi sinyal yang dikirim pada bulan <b>${escapeHtml(report.monthLabel)}</b>.`,
      earliestLine,
      '',
      '💡 <i>Pilih bulan lain lewat tombol di bawah atau kirim <code>/report desember</code> / <code>/report 2026-12</code>.</i>',
    ].join('\n');
  }

  const pageLines = [
    `<b>📄 Rekap Halaman ${report.page}/${report.totalPages} (${report.records.length} notifikasi):</b>`,
    `• ✅ TP: <b>${p.tpHitCount}</b> (<b>+$${p.totalProfitUsd.toFixed(2)}</b>) | ❌ SL: <b>${p.slHitCount}</b> (<b>-$${p.totalLossUsd.toFixed(2)}</b>) | Net: <b>${fmtSignedUsd(p.netPnlUsd)}</b>`,
  ];

  const startIdx = (report.page - 1) * report.pageSize;
  const itemLines: string[] = [];
  for (let i = 0; i < report.records.length; i++) {
    const r = report.records[i];
    const num = startIdx + i + 1;
    const pnl = calculateSignalPnlUsd(r);
    const pnlBadge = pnl !== null ? ` (<b>${fmtSignedUsd(pnl)}</b>)` : '';
    const statusBadge =
      r.status === 'TP_HIT'
        ? '✅ TP HIT'
        : r.status === 'SL_HIT'
          ? '❌ SL HIT'
          : r.status === 'AMBIGUOUS'
            ? '⚠️ AMBIGU'
            : r.status === 'NO_DATA'
              ? '❔ NO DATA'
              : '⏳ OPEN';
    const srcLabel = r.source === 'SCALPING' ? 'SCALP' : '3-TAHAP';
    const bidAskStr =
      r.bidPrice !== null && r.askPrice !== null
        ? `Bid <code>${r.bidPrice.toFixed(2)}</code> / Ask <code>${r.askPrice.toFixed(2)}</code>`
        : r.side === 'BUY'
          ? `Ask <code>${(r.askPrice ?? r.entryPrice).toFixed(2)}</code> (Bid log lama -)`
          : `Bid <code>${(r.bidPrice ?? r.entryPrice).toFixed(2)}</code> (Ask log lama -)`;

    const hitLine =
      r.status === 'TP_HIT' && r.hitPrice !== null && r.hitAtMs !== null
        ? `  Hit TP: <b>${r.hitPrice.toFixed(2)}</b>${pnlBadge} • ${escapeHtml(formatWibTimestamp(r.hitAtMs))}`
        : r.status === 'SL_HIT' && r.hitPrice !== null && r.hitAtMs !== null
          ? `  Hit SL: <b>${r.hitPrice.toFixed(2)}</b>${pnlBadge} • ${escapeHtml(formatWibTimestamp(r.hitAtMs))}`
          : r.status === 'AMBIGUOUS' && r.hitAtMs !== null
            ? `  Hit: TP &amp; SL di candle yg sama • ${escapeHtml(formatWibTimestamp(r.hitAtMs))}`
            : r.status === 'NO_DATA'
              ? `  Hit: Data candle historis tidak tersedia`
              : `  Hit: Belum menyentuh TP/SL`;
    const noteSuffix =
      r.note && r.status !== 'OPEN' && r.status !== 'NO_DATA'
        ? ` <i>(${escapeHtml(r.note)})</i>`
        : '';

    itemLines.push(
      [
        `<b>${num}. ${statusBadge}</b> — ${srcLabel} <b>${r.side}</b> (${escapeHtml(r.symbol)})`,
        `  Muncul: ${escapeHtml(formatWibTimestamp(r.emittedAtMs))}`,
        `  Entry: ${bidAskStr}`,
        `  TP <code>${r.takeProfit1.toFixed(2)}</code> | SL <code>${r.stopLoss.toFixed(2)}</code>`,
        `${hitLine}${noteSuffix}`,
      ].join('\n')
    );
  }

  return [
    ...headerLines,
    '',
    ...pageLines,
    '',
    ...itemLines.map((block, idx) => (idx === 0 ? block : `\n${block}`)),
    '',
    `<i>Catatan: Win Rate = TP / (TP + SL). Kalkulasi USD memakai acuan ${lotRef} (belum termasuk spread/komisi/swap tambahan).</i>`,
  ].join('\n');
}
