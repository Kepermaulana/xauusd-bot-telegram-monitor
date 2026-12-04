import { describe, expect, it } from 'vitest';
import { TelegramRateLimiter } from '../src/bot/telegramRateLimiter.js';
import { withTimeout } from '../src/utils/errors.js';

describe('TelegramRateLimiter & Timeout Guard', () => {
  it('prioritizes high-priority messages (signals/alerts) over low-priority Live Monitor edits', async () => {
    let now = 1000;
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 10,
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
    });

    const executionOrder: string[] = [];
    // Seed an active task so subsequent queued items wait and reorder by priority
    const first = limiter.enqueue('low', 'editMessageText', async () => {
      executionOrder.push('edit-1');
      await new Promise((r) => setTimeout(r, 15));
      return 'ok';
    });
    const lowQueued = limiter.enqueue('low', 'editMessageText', async () => {
      executionOrder.push('edit-2');
      return 'ok';
    });
    const highQueued = limiter.enqueue('high', 'sendMessage', async () => {
      executionOrder.push('signal-1');
      return 'ok';
    });

    await Promise.all([first, lowQueued, highQueued]);
    expect(executionOrder).toEqual(['edit-1', 'signal-1', 'edit-2']);
    limiter.stop();
  });

  it('retries automatically on HTTP 429 respecting parameters.retry_after', async () => {
    let now = 10_000;
    const sleeps: number[] = [];
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 0,
      maxRetries429: 2,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      nowFn: () => now,
    });

    let calls = 0;
    const transformer = limiter.createTransformer();
    const res = await transformer(
      async () => {
        calls++;
        if (calls === 1) {
          throw { error_code: 429, parameters: { retry_after: 3 }, message: 'Too Many Requests' };
        }
        return { ok: true, result: { message_id: 42 } } as never;
      },
      'sendMessage',
      {} as never,
      undefined
    );

    expect(calls).toBe(2);
    expect(sleeps.some((ms) => ms >= 3000)).toBe(true);
    expect((res as unknown as { ok: boolean }).ok).toBe(true);
    limiter.stop();
  });

  it('does not throttle long-polling getUpdates calls', async () => {
    const limiter = new TelegramRateLimiter({ minIntervalMs: 5000 });
    const transformer = limiter.createTransformer();
    let called = false;

    const t0 = Date.now();
    await transformer(
      async () => {
        called = true;
        return { ok: true, result: [] } as never;
      },
      'getUpdates',
      {} as never,
      undefined
    );

    expect(called).toBe(true);
    expect(Date.now() - t0).toBeLessThan(100);
    limiter.stop();
  });

  it('rejects hanging async tasks via withTimeout', async () => {
    await expect(
      withTimeout(new Promise(() => undefined), 30, 'Test task')
    ).rejects.toThrow(/melebihi batas waktu/);
  });
});
