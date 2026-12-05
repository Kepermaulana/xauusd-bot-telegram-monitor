import { getWibDateParts } from './time.js';

export const DEFAULT_MT5_SERVER_UTC_OFFSET_HOURS = 2; // FBS MT5 Server GMT+2 (winter) / GMT+3 (DST)
export const WIB_UTC_OFFSET_HOURS = 7;

const MT5_OFFSET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Europe/Athens',
  timeZoneName: 'shortOffset',
});

/**
 * Resolves FBS/MT5 server UTC offset dynamically (GMT+2 winter / GMT+3 EEST DST)
 * unless an explicit offset is provided.
 */
export function getMt5ServerUtcOffsetHours(
  dateInput: Date | number = new Date(),
  explicitOffsetHours?: number
): number {
  if (explicitOffsetHours !== undefined && Number.isFinite(explicitOffsetHours)) {
    return explicitOffsetHours;
  }
  try {
    const date = typeof dateInput === 'number' ? new Date(dateInput) : dateInput;
    const formatted = MT5_OFFSET_FORMATTER.format(date);
    const match = /GMT([+-]\d{1,2})(?::(\d{2}))?/i.exec(formatted);
    if (match) {
      const hours = Number(match[1]);
      const mins = Number(match[2] ?? '0');
      const signed = hours >= 0 ? hours + mins / 60 : hours - mins / 60;
      if (Number.isFinite(signed)) {
        return signed;
      }
    }
  } catch {
    // Fallback to winter GMT+2
  }
  return DEFAULT_MT5_SERVER_UTC_OFFSET_HOURS;
}

export interface Mt5ServerClockParts {
  dateKey: string;
  hour: number;
  minute: number;
  minutesOfDay: number;
  clock: string;
}

export interface NormalizedForensicWindow {
  wibWindow: string;
  mt5Window: string;
  dualWindowLabel: string;
  inputSource: 'DEFAULT' | 'WIB' | 'MT5_SERVER';
  startMinutesWib: number;
  endMinutesWib: number;
}

function formatClockHHMM(totalMinutes: number): string {
  const normalized = ((totalMinutes % 1440) + 1440) % 1440;
  const hh = String(Math.floor(normalized / 60)).padStart(2, '0');
  const mm = String(normalized % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

/**
 * Extracts MT5 Server (DST-aware GMT+2/+3 default) date & clock components from Date or epoch ms.
 */
export function getMt5ServerClockParts(
  dateInput: Date | number = new Date(),
  mt5UtcOffsetHours?: number
): Mt5ServerClockParts {
  const epochMs = typeof dateInput === 'number' ? dateInput : dateInput.getTime();
  const effectiveOffset = getMt5ServerUtcOffsetHours(epochMs, mt5UtcOffsetHours);
  const shifted = new Date(epochMs + effectiveOffset * 3600_000);
  const yyyy = String(shifted.getUTCFullYear()).padStart(4, '0');
  const mm = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(shifted.getUTCDate()).padStart(2, '0');
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const hhStr = String(hour).padStart(2, '0');
  const minStr = String(minute).padStart(2, '0');

  return {
    dateKey: `${yyyy}-${mm}-${dd}`,
    hour,
    minute,
    minutesOfDay: hour * 60 + minute,
    clock: `${hhStr}:${minStr} MT5`,
  };
}

/**
 * Formats compact dual clock: "20:35 WIB (15:35 MT5)".
 */
export function formatDualWibMt5Clock(
  dateInput: Date | number = new Date(),
  mt5UtcOffsetHours?: number
): string {
  const wib = getWibDateParts(dateInput);
  const mt5 = getMt5ServerClockParts(dateInput, mt5UtcOffsetHours);
  return `${wib.clock} (${mt5.clock})`;
}

/**
 * Formats full dual timestamp: "2026-12-04 20:35:00 WIB (15:35 MT5)".
 */
export function formatDualWibMt5Timestamp(
  dateInput: Date | number = new Date(),
  mt5UtcOffsetHours?: number
): string {
  const wib = getWibDateParts(dateInput);
  const mt5 = getMt5ServerClockParts(dateInput, mt5UtcOffsetHours);
  return `${wib.fullTimestamp} (${mt5.clock})`;
}

/**
 * Converts minutes-of-day between WIB (UTC+7) and MT5 Server (GMT+2).
 */
export function mt5MinutesToWibMinutes(
  mt5Minutes: number,
  mt5UtcOffsetHours: number = DEFAULT_MT5_SERVER_UTC_OFFSET_HOURS
): number {
  const diffMin = (WIB_UTC_OFFSET_HOURS - mt5UtcOffsetHours) * 60;
  return (((mt5Minutes + diffMin) % 1440) + 1440) % 1440;
}

export function wibMinutesToMt5Minutes(
  wibMinutes: number,
  mt5UtcOffsetHours: number = DEFAULT_MT5_SERVER_UTC_OFFSET_HOURS
): number {
  const diffMin = (WIB_UTC_OFFSET_HOURS - mt5UtcOffsetHours) * 60;
  return (((wibMinutes - diffMin) % 1440) + 1440) % 1440;
}

/**
 * Normalizes `/forensic` or CLI window inputs:
 * - Default (empty): "20:20-20:40" WIB ("15:20-15:40 Server MT5 FBS")
 * - Supports suffix "mt5" / "server" / "fbs" or `forceServerTime = true` (--server-time)
 * - Supports WIB input "20:20-20:40" or "20:20-20:40 wib"
 */
export function normalizeForensicWindowInput(
  rawInput?: string,
  forceServerTime = false,
  mt5UtcOffsetHours: number = DEFAULT_MT5_SERVER_UTC_OFFSET_HOURS
): NormalizedForensicWindow {
  const trimmed = (rawInput ?? '').trim();
  const isDefault = trimmed.length === 0;
  const effectiveRaw = isDefault ? '20:20-20:40' : trimmed;

  const hasMt5Suffix = /\b(mt5|server|fbs)\b/i.test(effectiveRaw);
  const hasWibSuffix = /\bwib\b/i.test(effectiveRaw);
  const useServerTime = !isDefault && (forceServerTime || (hasMt5Suffix && !hasWibSuffix));

  const timePart = effectiveRaw.replace(/\b(mt5|server|fbs|wib)\b/gi, '').trim();
  const match = /^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/.exec(timePart);
  if (!match) {
    throw new Error(
      `Format window salah "${effectiveRaw}". Gunakan HH:MM-HH:MM (WIB) atau HH:MM-HH:MM mt5, contoh: 20:20-20:40 atau 15:20-15:40 mt5`
    );
  }

  const sh = Number(match[1]);
  const sm = Number(match[2]);
  const eh = Number(match[3]);
  const em = Number(match[4]);

  if (sh > 23 || sm > 59 || eh > 23 || em > 59) {
    throw new Error(`Jam/menit tidak valid pada "${effectiveRaw}".`);
  }

  const inputStartMin = sh * 60 + sm;
  const inputEndMin = eh * 60 + em;
  if (inputStartMin >= inputEndMin) {
    throw new Error(`Jam mulai harus lebih awal dari jam selesai (${effectiveRaw}).`);
  }

  const startMinutesWib = useServerTime
    ? mt5MinutesToWibMinutes(inputStartMin, mt5UtcOffsetHours)
    : inputStartMin;
  const endMinutesWib = useServerTime
    ? mt5MinutesToWibMinutes(inputEndMin, mt5UtcOffsetHours)
    : inputEndMin;

  if (startMinutesWib >= endMinutesWib) {
    throw new Error(
      `Rentang waktu melewati tengah malam WIB (${formatClockHHMM(startMinutesWib)}-${formatClockHHMM(endMinutesWib)}), gunakan rentang dalam hari WIB yang sama.`
    );
  }

  const startMt5Min = useServerTime
    ? inputStartMin
    : wibMinutesToMt5Minutes(startMinutesWib, mt5UtcOffsetHours);
  const endMt5Min = useServerTime
    ? inputEndMin
    : wibMinutesToMt5Minutes(endMinutesWib, mt5UtcOffsetHours);

  const wibStartStr = formatClockHHMM(startMinutesWib);
  const wibEndStr = formatClockHHMM(endMinutesWib);
  const mt5StartStr = formatClockHHMM(startMt5Min);
  const mt5EndStr = formatClockHHMM(endMt5Min);

  return {
    wibWindow: `${wibStartStr}-${wibEndStr}`,
    mt5Window: `${mt5StartStr}-${mt5EndStr}`,
    dualWindowLabel: `${wibStartStr}–${wibEndStr} WIB (${mt5StartStr}–${mt5EndStr} Server MT5 FBS)`,
    inputSource: isDefault ? 'DEFAULT' : useServerTime ? 'MT5_SERVER' : 'WIB',
    startMinutesWib,
    endMinutesWib,
  };
}
