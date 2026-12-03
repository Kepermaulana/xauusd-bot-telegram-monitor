export const WIB_TIMEZONE = 'Asia/Jakarta';

/**
 * Formats a Date or epoch milliseconds into WIB (Asia/Jakarta) timestamp string.
 */
export function formatWibTimestamp(dateInput: Date | number = new Date()): string {
  const date = typeof dateInput === 'number' ? new Date(dateInput) : dateInput;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: WIB_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });

  const parts = formatter.formatToParts(date);
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const yyyy = map.get('year') ?? '0000';
  const mm = map.get('month') ?? '00';
  const dd = map.get('day') ?? '00';
  const hh = map.get('hour') ?? '00';
  const min = map.get('minute') ?? '00';
  const ss = map.get('second') ?? '00';

  return `${yyyy}-${mm}-${dd} ${hh}:${min}:${ss} WIB`;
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
