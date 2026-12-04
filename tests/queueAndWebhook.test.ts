import type http from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { TelegramWebhookServer } from '../src/bot/WebhookServer.js';
import { loadConfig } from '../src/config/env.js';
import { BoundedTaskQueue } from '../src/queue/BoundedTaskQueue.js';

function createMockReq(params: {
  method: string;
  url: string;
  headers?: Record<string, string>;
  body?: string;
}): http.IncomingMessage {
  const stream = new Readable({
    read() {
      if (params.body !== undefined) {
        this.push(Buffer.from(params.body, 'utf8'));
      }
      this.push(null);
    },
  });
  return Object.assign(stream, {
    method: params.method,
    url: params.url,
    headers: params.headers ?? {},
  }) as unknown as http.IncomingMessage;
}

function createMockRes(): {
  res: http.ServerResponse;
  getResult: () => { statusCode: number; body: string };
} {
  let statusCode = 0;
  let body = '';
  const res = {
    writeHead(code: number) {
      statusCode = code;
      return res;
    },
    end(chunk?: string | Buffer) {
      if (chunk !== undefined) {
        body += chunk.toString();
      }
      return res;
    },
  } as unknown as http.ServerResponse;

  return {
    res,
    getResult: () => ({ statusCode, body }),
  };
}

describe('Phase 3 — BoundedTaskQueue & Webhook Security', () => {
  it('enforces concurrency=2 and rejects jobs beyond maxQueueSize=20', async () => {
    const queue = new BoundedTaskQueue({
      concurrency: 2,
      maxQueueSize: 20,
      defaultTimeoutMs: 5000,
    });

    let active = 0;
    let maxSeenActive = 0;
    const releases: Array<() => void> = [];

    const runningPromises: Promise<number>[] = [];
    // 2 active + 20 queued = 22 total accepted
    for (let i = 0; i < 22; i++) {
      const p = queue.enqueue(`job-${i}`, async () => {
        active++;
        maxSeenActive = Math.max(maxSeenActive, active);
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        active--;
        return i;
      });
      runningPromises.push(p);
    }

    // 23rd job exceeds maxQueueSize=20 -> rejected immediately
    await expect(
      queue.enqueue('overflow-job', async () => 'never')
    ).rejects.toThrow(/Antrean tugas sedang penuh/);

    // Release all jobs sequentially
    while (releases.length > 0 || queue.getStats().active > 0 || queue.getStats().queued > 0) {
      const rel = releases.shift();
      if (rel) {
        rel();
      }
      await new Promise((r) => setTimeout(r, 2));
    }

    const results = await Promise.all(runningPromises);
    expect(results).toHaveLength(22);
    expect(maxSeenActive).toBe(2);
    await queue.drainAndClose();
  });

  it('requires WEBHOOK_SECRET_TOKEN when TELEGRAM_TRANSPORT=webhook', () => {
    expect(() =>
      loadConfig({
        BOT_MODE: 'READ_ONLY',
        DATA_PROVIDER: 'mock',
        TELEGRAM_BOT_TOKEN: '12345:TEST',
        ALLOWED_TELEGRAM_CHAT_ID: '12345',
        TELEGRAM_TRANSPORT: 'webhook',
      })
    ).toThrow(/WEBHOOK_SECRET_TOKEN/);

    const valid = loadConfig({
      BOT_MODE: 'READ_ONLY',
      DATA_PROVIDER: 'mock',
      TELEGRAM_BOT_TOKEN: '12345:TEST',
      ALLOWED_TELEGRAM_CHAT_ID: '12345',
      TELEGRAM_TRANSPORT: 'webhook',
      WEBHOOK_SECRET_TOKEN: 'super-secret-token-123',
    });
    expect(valid.telegramTransport).toBe('webhook');
    expect(valid.webhookPath).toBe('/telegram/webhook');
  });

  it('validates X-Telegram-Bot-Api-Secret-Token and returns HTTP 200 immediately before slow work', async () => {
    const dispatchedIds: number[] = [];
    let slowWorkFinished = false;

    const server = new TelegramWebhookServer({
      host: '127.0.0.1',
      port: 8443,
      path: '/telegram/webhook',
      secretToken: 'my-webhook-secret-999',
      onUpdate: async (update) => {
        dispatchedIds.push(update.update_id);
        await new Promise((r) => setTimeout(r, 80));
        slowWorkFinished = true;
      },
    });

    // 1. Invalid secret -> 401
    const unauthMock = createMockRes();
    await server.handleRequest(
      createMockReq({
        method: 'POST',
        url: '/telegram/webhook',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong-secret' },
        body: JSON.stringify({ update_id: 5001 }),
      }),
      unauthMock.res
    );
    expect(unauthMock.getResult().statusCode).toBe(401);

    // 2. Valid secret -> immediate 200 OK before slow work completes
    const okMock = createMockRes();
    const t0 = Date.now();
    await server.handleRequest(
      createMockReq({
        method: 'POST',
        url: '/telegram/webhook',
        headers: { 'x-telegram-bot-api-secret-token': 'my-webhook-secret-999' },
        body: JSON.stringify({ update_id: 5002 }),
      }),
      okMock.res
    );
    const elapsed = Date.now() - t0;
    expect(okMock.getResult().statusCode).toBe(200);
    expect(elapsed).toBeLessThan(60);
    expect(slowWorkFinished).toBe(false);

    await new Promise((r) => setTimeout(r, 120));
    expect(dispatchedIds).toEqual([5002]);
    expect(slowWorkFinished).toBe(true);
  });
});
