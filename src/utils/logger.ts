import { formatWibTimestamp } from './time.js';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

let currentLogLevel: LogLevel = 'info';

export function setLogLevel(level: LogLevel): void {
  currentLogLevel = level;
}

function writeLog(level: LogLevel, scope: string, message: string, meta?: unknown): void {
  if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[currentLogLevel]) {
    return;
  }

  const ts = formatWibTimestamp(new Date());
  const prefix = `[${ts}] [${level.toUpperCase()}] [${scope}] ${message}`;
  const serializedMeta = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
  const line = `${prefix}${serializedMeta}`;

  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function createLogger(scope: string) {
  return {
    debug: (message: string, meta?: unknown) => writeLog('debug', scope, message, meta),
    info: (message: string, meta?: unknown) => writeLog('info', scope, message, meta),
    warn: (message: string, meta?: unknown) => writeLog('warn', scope, message, meta),
    error: (message: string, meta?: unknown) => writeLog('error', scope, message, meta),
  };
}
