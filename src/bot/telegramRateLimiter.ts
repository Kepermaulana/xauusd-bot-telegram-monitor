import { AsyncLocalStorage } from 'node:async_hooks';
import { GrammyError, Transformer } from 'grammy';
import { createLogger } from '../utils/logger.js';
import { getErrorMessage } from '../utils/errors.js';

const logger = createLogger('TelegramRateLimiter');

export type TelegramPriority = 'high' | 'low';

interface QueuedTask {
  priority: TelegramPriority;
  method: string;
  execute: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason?: unknown) => void;
}

export interface TelegramRateLimiterOptions {
  minIntervalMs?: number;
  maxRetries429?: number;
  maxQueueSize?: number;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function extractRetryAfterSeconds(error: unknown): number | null {
  if (error instanceof GrammyError && error.error_code === 429) {
    const paramRetry = error.parameters?.retry_after;
    if (typeof paramRetry === 'number' && Number.isFinite(paramRetry) && paramRetry > 0) {
      return paramRetry;
    }
  }

  if (typeof error === 'object' && error !== null) {
    const rec = error as {
      error_code?: unknown;
      parameters?: { retry_after?: unknown };
      message?: unknown;
      description?: unknown;
    };
    if (rec.error_code === 429) {
      const retry = rec.parameters?.retry_after;
      if (typeof retry === 'number' && Number.isFinite(retry) && retry > 0) {
        return retry;
      }
    }
    const text =
      typeof rec.description === 'string'
        ? rec.description
        : typeof rec.message === 'string'
          ? rec.message
          : '';
    const match = /retry after (\d+)/i.exec(text);
    if (match) {
      return Number(match[1]);
    }
  }

  const msg = getErrorMessage(error);
  const match = /retry after (\d+)/i.exec(msg);
  return match ? Number(match[1]) : null;
}

const THROTTLED_METHODS = new Set([
  'sendMessage',
  'sendPhoto',
  'editMessageText',
  'editMessageCaption',
  'sendDocument',
  'answerCallbackQuery',
]);

/**
 * Priority-aware outgoing Telegram API rate limiter & 429 retry transformer.
 * High-priority notifications (signals, alerts, command replies) always preempt
 * low-priority background edits (Live Monitor).
 */
export class TelegramRateLimiter {
  private readonly minIntervalMs: number;
  private readonly maxRetries429: number;
  private readonly maxQueueSize: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;

  private readonly highQueue: QueuedTask[] = [];
  private readonly lowQueue: QueuedTask[] = [];
  private readonly bypassStorage = new AsyncLocalStorage<boolean>();
  private draining = false;
  private lastSentAtMs = 0;
  private blockedUntilMs = 0;
  private closed = false;

  constructor(options: TelegramRateLimiterOptions = {}) {
    this.minIntervalMs = options.minIntervalMs ?? 350;
    this.maxRetries429 = options.maxRetries429 ?? 3;
    this.maxQueueSize = options.maxQueueSize ?? 100;
    this.sleepFn = options.sleepFn ?? defaultSleep;
    this.nowFn = options.nowFn ?? (() => Date.now());
  }

  public isRateLimited(): boolean {
    return this.nowFn() < this.blockedUntilMs;
  }

  public getBlockedRemainingMs(): number {
    return Math.max(0, this.blockedUntilMs - this.nowFn());
  }

  public getPendingCount(): number {
    return this.highQueue.length + this.lowQueue.length;
  }

  public stop(): void {
    this.closed = true;
    const err = new Error('TelegramRateLimiter dihentikan');
    while (this.highQueue.length > 0) {
      this.highQueue.shift()?.reject(err);
    }
    while (this.lowQueue.length > 0) {
      this.lowQueue.shift()?.reject(err);
    }
  }

  public runBypassingRateLimiter<T>(fn: () => Promise<T>): Promise<T> {
    return this.bypassStorage.run(true, fn);
  }

  public createTransformer(): Transformer {
    return async (prev, method, payload, signal) => {
      // Never throttle long-polling getUpdates, read-only metadata, or critical bypassed protection alerts
      if (!THROTTLED_METHODS.has(method) || this.bypassStorage.getStore() === true) {
        return prev(method, payload, signal);
      }

      const priority: TelegramPriority = method === 'editMessageText' ? 'low' : 'high';
      return this.enqueue(priority, method, () => prev(method, payload, signal)) as ReturnType<
        typeof prev
      >;
    };
  }

  public enqueue<T>(
    priority: TelegramPriority,
    method: string,
    execute: () => Promise<T>
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('TelegramRateLimiter sudah dihentikan'));
    }

    // Drop duplicate pending low-priority edits when queue already holds one
    if (priority === 'low' && method === 'editMessageText' && this.lowQueue.length > 0) {
      const dropped = this.lowQueue.shift();
      dropped?.reject(new Error('message is not modified (superseded by newer edit)'));
    }

    if (this.getPendingCount() >= this.maxQueueSize) {
      if (priority === 'low') {
        return Promise.reject(new Error('Antrean Telegram penuh, skip edit Live Monitor'));
      }
      if (this.lowQueue.length > 0) {
        this.lowQueue.shift()?.reject(new Error('Antrean Telegram penuh, memprioritaskan sinyal'));
      } else {
        return Promise.reject(new Error('Antrean Telegram penuh'));
      }
    }

    return new Promise<T>((resolve, reject) => {
      const task: QueuedTask = {
        priority,
        method,
        execute,
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (priority === 'high') {
        this.highQueue.push(task);
      } else {
        this.lowQueue.push(task);
      }
      void this.drain();
    });
  }

  private nextTask(): QueuedTask | undefined {
    if (this.highQueue.length > 0) {
      return this.highQueue.shift();
    }
    return this.lowQueue.shift();
  }

  private async drain(): Promise<void> {
    if (this.draining) {
      return;
    }
    this.draining = true;

    try {
      while (!this.closed) {
        const task = this.nextTask();
        if (!task) {
          break;
        }

        await this.executeWith429Retry(task);
      }
    } finally {
      this.draining = false;
      if (!this.closed && this.getPendingCount() > 0) {
        void this.drain();
      }
    }
  }

  private async waitForSlot(method: string): Promise<void> {
    const now = this.nowFn();
    const blockedWait = Math.max(0, this.blockedUntilMs - now);
    const spacingMethodMs = method === 'answerCallbackQuery' ? 50 : this.minIntervalMs;
    const elapsedSinceLast = this.lastSentAtMs > 0 ? now - this.lastSentAtMs : spacingMethodMs;
    const spacingWait = Math.max(0, spacingMethodMs - elapsedSinceLast);
    const waitMs = Math.max(blockedWait, spacingWait);

    if (waitMs > 0) {
      await this.sleepFn(waitMs);
    }
  }

  private async executeWith429Retry(task: QueuedTask): Promise<void> {
    let attempt = 0;
    while (!this.closed) {
      await this.waitForSlot(task.method);
      if (this.closed) {
        task.reject(new Error('TelegramRateLimiter dihentikan'));
        return;
      }

      try {
        this.lastSentAtMs = this.nowFn();
        const result = await task.execute();
        task.resolve(result);
        return;
      } catch (error) {
        const retryAfterSec = extractRetryAfterSeconds(error);
        if (retryAfterSec !== null && attempt < this.maxRetries429) {
          attempt++;
          const waitMs = Math.max(1000, retryAfterSec * 1000);
          this.blockedUntilMs = Math.max(this.blockedUntilMs, this.nowFn() + waitMs);
          logger.warn(`Telegram 429 Rate Limit pada ${task.method}, retry ke-${attempt} dalam ${retryAfterSec}s`);
          continue;
        }
        task.reject(error);
        return;
      }
    }
  }
}
