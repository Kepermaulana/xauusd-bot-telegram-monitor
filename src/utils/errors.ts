/**
 * Redacts Telegram bot token segments from URLs or error strings before logging.
 */
export function sanitizeErrorText(text: string): string {
  return text.replace(/\/bot\d+:[A-Za-z0-9_-]+/g, '/bot[REDACTED]');
}

function extractUnderlyingNetworkDetail(inner: unknown): string {
  if (!inner || typeof inner !== 'object') {
    return typeof inner === 'string' ? sanitizeErrorText(inner) : '';
  }

  const rec = inner as {
    code?: unknown;
    type?: unknown;
    message?: unknown;
    cause?: { code?: unknown; message?: unknown };
    errors?: Array<{ code?: unknown; message?: unknown }>;
  };

  const code =
    typeof rec.code === 'string'
      ? rec.code
      : typeof rec.cause?.code === 'string'
        ? rec.cause.code
        : Array.isArray(rec.errors) && typeof rec.errors[0]?.code === 'string'
          ? rec.errors[0].code
          : typeof rec.type === 'string'
            ? rec.type
            : undefined;

  const rawMsg =
    typeof rec.message === 'string'
      ? rec.message
      : typeof rec.cause?.message === 'string'
        ? rec.cause.message
        : Array.isArray(rec.errors) && typeof rec.errors[0]?.message === 'string'
          ? rec.errors[0].message
          : '';

  const sanitizedMsg = rawMsg ? sanitizeErrorText(rawMsg) : '';
  if (code && sanitizedMsg) {
    return `[${code}] (${sanitizedMsg})`;
  }
  if (code) {
    return `[${code}]`;
  }
  if (sanitizedMsg) {
    return `(${sanitizedMsg})`;
  }
  return '';
}

/**
 * Extracts a safe, readable error message from unknown thrown values.
 * Reveals sanitized network error codes for grammY HttpError without leaking bot tokens.
 */
export function getErrorMessage(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === 'HttpError' && 'error' in error) {
      const detail = extractUnderlyingNetworkDetail((error as { error?: unknown }).error);
      const base = sanitizeErrorText(error.message);
      return detail ? `${base} ${detail}` : base;
    }
    return sanitizeErrorText(error.message);
  }
  if (typeof error === 'string') {
    return sanitizeErrorText(error);
  }
  try {
    return sanitizeErrorText(JSON.stringify(error));
  } catch {
    return sanitizeErrorText(String(error));
  }
}

/**
 * Races an async operation against a timeout, clearing the timer on completion.
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string
): Promise<T> {
  if (timeoutMs <= 0) {
    return promise;
  }

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} melebihi batas waktu (${timeoutMs} ms)`));
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}
