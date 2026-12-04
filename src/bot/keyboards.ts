import { InlineKeyboard } from 'grammy';
import { StrategyMode } from '../engine/strategyModeStore.js';

export function buildWebTerminalKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard().url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildMainKeyboard(
  strategyMode: StrategyMode,
  mt5WebTerminalUrl: string
): InlineKeyboard {
  const modeLabel =
    strategyMode === 'balanced' ? '⚖️ Mode: BALANCED' : '🔒 Mode: STRICT';

  return new InlineKeyboard()
    .text('📊 Analisa', 'cb:analisa')
    .text(modeLabel, 'cb:mode:toggle')
    .text('📡 Live', 'cb:live:on')
    .row()
    .text('🔌 Status Feed', 'cb:feed')
    .text('📅 News USD', 'cb:news')
    .text('🌍 Macro', 'cb:macro')
    .row()
    .text('📊 Cek Harga', 'cb:price')
    .text('📈 Chart M15', 'cb:chart:M15')
    .text('📈 Chart H1', 'cb:chart:H1')
    .row()
    .text('🔔 Daftar Alert', 'cb:alerts')
    .text('🧮 Hitung Lot', 'cb:risk_help')
    .row()
    .url('🌐 Buka MT5 Web Terminal', mt5WebTerminalUrl);
}

export function buildLiveKeyboard(mt5WebTerminalUrl: string): InlineKeyboard {
  return new InlineKeyboard()
    .text('📊 Analisa 3 Tahap', 'cb:analisa')
    .text('🔌 Feed', 'cb:feed')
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
  return new InlineKeyboard()
    .text('📊 Jalankan /analisa', 'cb:analisa')
    .text(
      activeMode === 'balanced' ? '🔒 Pindah ke STRICT' : '⚖️ Pindah ke BALANCED',
      'cb:mode:toggle'
    );
}

export function buildModeSelectKeyboard(): InlineKeyboard {
  return new InlineKeyboard()
    .text('🔒 Set STRICT', 'cb:mode:strict')
    .text('⚖️ Set BALANCED', 'cb:mode:balanced');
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
