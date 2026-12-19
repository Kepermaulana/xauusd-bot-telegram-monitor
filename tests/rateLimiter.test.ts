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

  it('caps background high-priority queue so interactive commands preempt and never starve', async () => {
    let now = 1000;
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 5,
      maxQueueSize: 10,
      maxBackgroundHighQueueSize: 2,
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
    });

    const executionOrder: string[] = [];
    let releaseBlocker!: () => void;
    const blockerReady = new Promise<void>((resolve) => {
      releaseBlocker = resolve;
    });

    // Active in-flight item blocks drain momentarily
    const active = limiter.enqueue('high', 'sendMessage', async () => {
      await blockerReady;
      executionOrder.push('active');
      return 'ok';
    });

    // Enqueue background high-priority items up to maxBackgroundHighQueueSize (2)
    const bg1 = limiter.enqueue('high', 'sendMessage', async () => {
      executionOrder.push('bg-1');
      return 'ok';
    });
    const bg2 = limiter.enqueue('high', 'sendMessage', async () => {
      executionOrder.push('bg-2');
      return 'ok';
    });
    // 3rd queued background alert is rejected so queue cannot fill up
    await expect(
      limiter.enqueue('high', 'sendMessage', async () => 'dropped')
    ).rejects.toThrow(/Antrean notifikasi background Telegram penuh/);

    // Interactive command via runInteractive must still succeed and execute BEFORE bg-1 and bg-2
    const transformer = limiter.createTransformer();
    const interactiveReply = limiter.runInteractive(() =>
      transformer(
        async () => {
          executionOrder.push('interactive-cmd');
          return { ok: true } as never;
        },
        'sendMessage',
        {} as never,
        undefined
      )
    );

    releaseBlocker();
    await Promise.all([active, bg1, bg2, interactiveReply]);
    expect(executionOrder).toEqual(['active', 'interactive-cmd', 'bg-1', 'bg-2']);
    limiter.stop();
  });

  it('does not block interactive commands behind a 177s 429 retry-after on low-priority Live Monitor edits', async () => {
    let now = 10_000;
    const sleeps: number[] = [];
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 10,
      maxRetries429: 3,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      nowFn: () => now,
    });

    const lowEdit = limiter.enqueue('low', 'editMessageText', async () => {
      throw { error_code: 429, parameters: { retry_after: 177 }, message: 'Too Many Requests' };
    });

    await expect(lowEdit).rejects.toMatchObject({ error_code: 429 });
    expect(limiter.isRateLimited()).toBe(true);
    // Low-priority 429 must not sleep 177s inside drain()
    expect(sleeps.every((ms) => ms < 1000)).toBe(true);

    // Interactive command must execute immediately without waiting 177s
    const transformer = limiter.createTransformer();
    let interactiveCalled = false;
    await limiter.runInteractive(() =>
      transformer(
        async () => {
          interactiveCalled = true;
          return { ok: true, result: { message_id: 1 } } as never;
        },
        'sendMessage',
        {} as never,
        undefined
      )
    );
    expect(interactiveCalled).toBe(true);
    expect(sleeps.every((ms) => ms < 1000)).toBe(true);

    // Subsequent low-priority edits are skipped cleanly while rate limited
    await expect(
      limiter.enqueue('low', 'editMessageText', async () => 'skipped')
    ).rejects.toThrow(/rate limit/i);

    limiter.stop();
  });

  it('does not let queued background high-priority tasks sleep-block interactive commands during 429 cooldown', async () => {
    let now = 50_000;
    const sleeps: number[] = [];
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 5,
      sleepFn: async (ms) => {
        sleeps.push(ms);
        now += ms;
      },
      nowFn: () => now,
    });

    // Simulate active 120s cooldown
    (limiter as unknown as { blockedUntilMs: number }).blockedUntilMs = now + 120_000;

    const bgPromise = limiter.enqueue('high', 'sendMessage', async () => 'bg-done');
    const transformer = limiter.createTransformer();
    let interactiveRan = false;
    await limiter.runInteractive(() =>
      transformer(
        async () => {
          interactiveRan = true;
          return { ok: true } as never;
        },
        'sendMessage',
        {} as never,
        undefined
      )
    );

    expect(interactiveRan).toBe(true);
    expect(sleeps.every((ms) => ms < 1000)).toBe(true);

    limiter.stop();
    await expect(bgPromise).rejects.toThrow(/dihentikan/);
  });

  it('drops expired high-priority tasks instead of delivering stale signals late', async () => {
    let now = 10_000;
    const limiter = new TelegramRateLimiter({
      minIntervalMs: 10,
      maxHighTaskAgeMs: 45_000,
      sleepFn: async (ms) => {
        now += ms;
      },
      nowFn: () => now,
    });

    let executed = false;
    const stalePromise = limiter.enqueue('high', 'sendMessage', async () => {
      executed = true;
      return 'should-not-run';
    });
    // Simulate clock jumping past 45s max age while waiting before execution starts
    now += 60_000;

    await expect(stalePromise).rejects.toThrow(/kedaluwarsa/);
    expect(executed).toBe(false);
    limiter.stop();
  });
});
