import crypto from 'node:crypto';
import http from 'node:http';
import type { Update } from 'grammy/types';
import { getErrorMessage } from '../utils/errors.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('TelegramWebhookServer');

export interface TelegramWebhookServerOptions {
  host: string;
  port: number;
  path: string;
  secretToken: string;
  maxBodyBytes?: number;
  onUpdate: (update: Update) => Promise<void>;
}

/**
 * Lightweight HTTP Webhook receiver for Telegram updates.
 * Validates X-Telegram-Bot-Api-Secret-Token via constant-time compare,
 * replies HTTP 200 OK immediately, and dispatches update processing asynchronously.
 */
export class TelegramWebhookServer {
  private readonly options: TelegramWebhookServerOptions;
  private readonly maxBodyBytes: number;
  private server: http.Server | null = null;

  constructor(options: TelegramWebhookServerOptions) {
    this.options = options;
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  }

  public async start(): Promise<void> {
    if (this.server) {
      return;
    }

    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    server.requestTimeout = 10_000;
    server.headersTimeout = 5_000;
    server.keepAliveTimeout = 5_000;
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port, this.options.host, () => {
        logger.info(
          `Telegram Webhook Server aktif di http://${this.options.host}:${this.options.port}${this.options.path}`
        );
        resolve();
      });
    });
  }

  public async stop(): Promise<void> {
    const server = this.server;
    if (!server) {
      return;
    }
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    this.server = null;
    logger.info('Telegram Webhook Server dimatikan');
  }

  public async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const reqUrl = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && reqUrl === '/health') {
      this.sendJson(res, 200, { status: 'ok', transport: 'webhook' });
      return;
    }

    if (reqUrl !== this.options.path) {
      this.sendJson(res, 404, { error: 'Not Found' });
      return;
    }

    if (req.method !== 'POST') {
      this.sendJson(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    const headerVal = req.headers['x-telegram-bot-api-secret-token'];
    const token = Array.isArray(headerVal) ? headerVal[0] : headerVal;
    if (!token || !this.timingSafeEqual(token, this.options.secretToken)) {
      this.sendJson(res, 401, { error: 'Unauthorized: invalid webhook secret token' });
      return;
    }

    let rawBody: string;
    try {
      rawBody = await this.readBody(req, this.maxBodyBytes);
    } catch (error) {
      this.sendJson(res, 413, { error: getErrorMessage(error) });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      this.sendJson(res, 400, { error: 'Invalid JSON payload' });
      return;
    }

    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as { update_id?: unknown }).update_id !== 'number'
    ) {
      this.sendJson(res, 400, { error: 'Invalid Telegram update payload' });
      return;
    }

    // Acknowledge immediately so Telegram never retries due to heavy analysis/chart latency
    this.sendJson(res, 200, { ok: true });

    const update = parsed as Update;
    void this.options.onUpdate(update).catch((error: unknown) => {
      logger.error('Webhook update dispatch error', {
        updateId: update.update_id,
        error: getErrorMessage(error),
      });
    });
  }

  private timingSafeEqual(a: string, b: string): boolean {
    const aBuf = Buffer.from(a);
    const bBuf = Buffer.from(b);
    if (aBuf.length !== bBuf.length) {
      return false;
    }
    return crypto.timingSafeEqual(aBuf, bBuf);
  }

  private readBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy();
          reject(new Error('Payload too large'));
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });
  }

  private sendJson(res: http.ServerResponse, statusCode: number, body: unknown): void {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}
