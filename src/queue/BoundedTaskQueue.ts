import { getErrorMessage, withTimeout } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('BoundedTaskQueue');

export interface BoundedTaskQueueOptions {
  concurrency?: number;
  maxQueueSize?: number;
  defaultTimeoutMs?: number;
}

interface PendingJob<T> {
  name: string;
  timeoutMs: number;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

/**
 * Lightweight in-process bounded worker queue (zero Redis/Docker).
 * Prevents concurrent heavy workloads (/analisa, /chart) from starving the event loop
 * or exhausting RAM on a 1 GB VPS.
 */
export class BoundedTaskQueue {
  private readonly concurrency: number;
  private readonly maxQueueSize: number;
  private readonly defaultTimeoutMs: number;
  private readonly queue: PendingJob<unknown>[] = [];
  private activeCount = 0;
  private closed = false;

  constructor(options: BoundedTaskQueueOptions = {}) {
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.maxQueueSize = Math.max(1, options.maxQueueSize ?? 20);
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 20_000;
  }

  public getStats(): { active: number; queued: number; maxQueueSize: number } {
    return {
      active: this.activeCount,
      queued: this.queue.length,
      maxQueueSize: this.maxQueueSize,
    };
  }

  public enqueue<T>(name: string, run: () => Promise<T>, timeoutMs?: number): Promise<T> {
    if (this.closed) {
      return Promise.reject(new Error('Task queue sedang dimatikan.'));
    }

    if (this.queue.length >= this.maxQueueSize) {
      return Promise.reject(
        new Error(
          `Antrean tugas sedang penuh (maks ${this.maxQueueSize}), silakan coba beberapa detik lagi.`
        )
      );
    }

    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        name,
        timeoutMs: timeoutMs ?? this.defaultTimeoutMs,
        run,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  public async drainAndClose(maxWaitMs = 5000): Promise<void> {
    this.closed = true;
    const cancelErr = new Error('Task queue ditutup sebelum job dieksekusi');
    while (this.queue.length > 0) {
      this.queue.shift()?.reject(cancelErr);
    }

    const deadline = Date.now() + maxWaitMs;
    while (this.activeCount > 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  private pump(): void {
    while (this.activeCount < this.concurrency && this.queue.length > 0 && !this.closed) {
      const job = this.queue.shift();
      if (!job) {
        return;
      }

      this.activeCount++;
      void withTimeout(job.run(), job.timeoutMs, `Job ${job.name}`)
        .then((res) => {
          job.resolve(res);
        })
        .catch((error: unknown) => {
          logger.warn(`Job gagal: ${job.name}`, { error: getErrorMessage(error) });
          job.reject(error);
        })
        .finally(() => {
          this.activeCount--;
          this.pump();
        });
    }
  }
}
