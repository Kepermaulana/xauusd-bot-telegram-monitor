export const WIB_TIMEZONE = 'Asia/Jakarta';

export interface WibDateParts {
  year: string;
  month: string;
  day: string;
  dateKey: string;
  hour: number;
  minute: number;
  second: number;
  minutesOfDay: number;
  clock: string;
  fullTimestamp: string;
}

const WIB_PARTS_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: WIB_TIMEZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

/**
 * Extracts structured WIB (Asia/Jakarta) date & clock components from a Date or epoch ms.
 */
export function getWibDateParts(dateInput: Date | number = new Date()): WibDateParts {
  const date = typeof dateInput === 'number' ? new Date(dateInput) : dateInput;
  const parts = WIB_PARTS_FORMATTER.formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const year = map.get('year') ?? '0000';
  const month = map.get('month') ?? '00';
  const day = map.get('day') ?? '00';
  const rawHour = Number(map.get('hour') ?? '0');
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(map.get('minute') ?? '0');
  const second = Number(map.get('second') ?? '0');
  const hh = String(hour).padStart(2, '0');
  const min = String(minute).padStart(2, '0');
  const ss = String(second).padStart(2, '0');

  return {
    year,
    month,
    day,
    dateKey: `${year}-${month}-${day}`,
    hour,
    minute,
    second,
    minutesOfDay: hour * 60 + minute,
    clock: `${hh}:${min} WIB`,
    fullTimestamp: `${year}-${month}-${day} ${hh}:${min}:${ss} WIB`,
  };
}

/**
 * Formats a Date or epoch milliseconds into WIB (Asia/Jakarta) timestamp string.
 */
export function formatWibTimestamp(dateInput: Date | number = new Date()): string {
  return getWibDateParts(dateInput).fullTimestamp;
}

/**
 * Formats compact HH:mm WIB label for chart X-axis labels.
 */
export function formatWibShort(dateInput: Date | number): string {
  const date = typeof dateInput === 'number' ? new Date(dateInput) : dateInput;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: WIB_TIMEZONE,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}
