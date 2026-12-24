import { InlineKeyboard } from 'grammy';
import type { ReportMonthOption } from '../engine/signalReport.js';
import { StrategyMode } from '../engine/strategyModeStore.js';

export function buildWebTerminalKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard().url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

function getModeButtonLabel(strategyMode: StrategyMode): string {
  if (strategyMode === 'auto') {
    return '🤖 Mode: AUTO';
  }
  return strategyMode === 'balanced' ? '⚖️ Mode: BALANCED' : '🔒 Mode: STRICT';
}

export function getNextStrategyMode(current: StrategyMode): StrategyMode {
  if (current === 'strict') return 'balanced';
  if (current === 'balanced') return 'auto';
  return 'strict';
}

export function buildMainKeyboard(
  strategyMode: StrategyMode,
  mt5WebTerminalUrl: string
): InlineKeyboard {
  const modeLabel = getModeButtonLabel(strategyMode);

  return new InlineKeyboard()
    .text('📊 Analisa', 'cb:analisa')
    .text('⚡ Scalping', 'cb:scalp')
    .text(modeLabel, 'cb:mode:toggle')
    .row()
    .text('📡 Live', 'cb:live:on')
    .text('🔌 Status Feed', 'cb:feed')
    .text('📅 News USD', 'cb:news')
    .row()
    .text('🌍 Macro', 'cb:macro')
    .text('📊 Cek Harga', 'cb:price')
    .text('📈 Chart M5', 'cb:chart:M5')
    .row()
    .text('📈 Chart M15', 'cb:chart:M15')
    .text('📈 Chart H1', 'cb:chart:H1')
    .text('🔔 Daftar Alert', 'cb:alerts')
    .row()
    .text('📑 Report', 'cb:report')
    .text('🧮 Hitung Lot', 'cb:risk_help')
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildLiveKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📊 Analisa 3 Tahap', 'cb:analisa')
    .text('⚡ Scalping', 'cb:scalp')
    .text('🔌 Feed', 'cb:feed')
    .row()
    .text('📈 Chart M5', 'cb:chart:M5')
    .text('📈 Chart M15', 'cb:chart:M15')
    .text('⏸️ Stop Live', 'cb:live:off')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildFeedKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('🔄 Refresh Feed', 'cb:feed')
    .text('📊 Cek Harga', 'cb:price')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildAnalisaKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📈 Lihat Chart M15', 'cb:chart:M15')
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildPriceKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📈 Lihat Chart', 'cb:chart:M15')
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildModeToggleKeyboard(activeMode: StrategyMode): InlineKeyboard {
  const nextMode = getNextStrategyMode(activeMode);
  const nextLabel =
    nextMode === 'auto'
      ? '🤖 Pindah ke AUTO'
      : nextMode === 'balanced'
        ? '⚖️ Pindah ke BALANCED'
        : '🔒 Pindah ke STRICT';
  return new InlineKeyboard()
    .text('📊 Jalankan /analisa', 'cb:analisa')
    .text(nextLabel, 'cb:mode:toggle');
}

export function buildModeSelectKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🔒 Set STRICT', 'cb:mode:strict')
    .text('⚖️ Set BALANCED', 'cb:mode:balanced')
    .text('🤖 Set AUTO', 'cb:mode:auto');
}

export function buildSessionReminderKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📊 Analisa', 'cb:analisa')
    .text('📊 Cek Harga', 'cb:price')
    .text('📅 News USD', 'cb:news')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildSessionReminderToggleKeyboard(enabled: boolean): InlineKeyboard {
  return new InlineKeyboard()
    .text(enabled ? '🔕 Matikan Pengingat' : '🔔 Aktifkan Pengingat', 'cb:sesi:toggle')
    .text('🧪 Test Notif', 'cb:sesi:test');
}

export function buildScalpingKeyboard(
  mt5WebTerminalUrl: string,
  scalpAutoEnabled: boolean,
  strategyMode: StrategyMode = 'strict'
): InlineKeyboard {
  return new InlineKeyboard()
    .text('🔄 Analisa Scalping', 'cb:scalp')
    .text(scalpAutoEnabled ? '⏸️ Auto-Scalp: ON' : '▶️ Auto-Scalp: OFF', 'cb:scalp:toggle')
    .row()
    .text(getModeButtonLabel(strategyMode), 'cb:scalp:mode:cycle')
    .text('📈 Chart M5', 'cb:chart:M5')
    .text('📈 Chart M1', 'cb:chart:M1')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildScalpingSignalKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📈 Chart M5', 'cb:chart:M5')
    .text('⚡ Cek Scalping', 'cb:scalp')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildReportKeyboard(params: {
  monthKey: string;
  page: number;
  totalPages: number;
  monthOptions: ReportMonthOption[];
}): InlineKeyboard {
  const kb = new InlineKeyboard();
  // Show up to 6 most recent month options, 3 per row
  const visibleMonths = params.monthOptions.slice(-6);
  visibleMonths.forEach((opt, idx) => {
    const label = opt.key === params.monthKey ? `• ${opt.shortLabel} •` : opt.shortLabel;
    kb.text(label, `cb:report:m:${opt.key}`);
    if ((idx + 1) % 3 === 0 && idx + 1 < visibleMonths.length) {
      kb.row();
    }
  });
  kb.row();

  if (params.totalPages > 1) {
    if (params.page > 1) {
      kb.text('⬅️ Prev', `cb:report:p:${params.monthKey}:${params.page - 1}`);
    }
    kb.text(`Hal ${params.page}/${params.totalPages}`, 'cb:report:noop');
    if (params.page < params.totalPages) {
      kb.text('Next ➡️', `cb:report:p:${params.monthKey}:${params.page + 1}`);
    }
    kb.row();
  }

  kb.text('🔄 Refresh', `cb:report:r:${params.monthKey}:${params.page}`)
    .text('⚡ Scalping', 'cb:scalp')
    .text('📊 Analisa', 'cb:analisa');
  return kb;
}
