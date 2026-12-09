import type { FastifyPluginAsync } from 'fastify';
import { requireAuth } from '../middleware/auth.js';
import { subscribe, type HubEvent } from '../services/event-hub.js';

const INT_RE = /^[1-9]\d{0,9}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const KEY_VALIDATORS: Record<string, RegExp> = {
  import: INT_RE,
  audio: INT_RE,
  'book-upload': UUID_RE,
  'image-replace': UUID_RE,
};

export const PING_INTERVAL_MS = 15_000;
/** 每條連線最長存活時間：到期由 server 結束，client 依退避表重連並重新驗證（帶 Last-Event-ID 補事件）。 */
export const MAX_STREAM_MS = 30 * 60_000;
/** 每個使用者同時開啟的 SSE 上限（dashboard 每個處理中文稿一條，留足餘裕）；超過回 429，client 會退避重試。 */
export const MAX_STREAMS_PER_USER = 50;

const openStreams = new Map<string, number>();

/** 從（已由 requireAuth 驗證過的）Bearer JWT 取 exp（秒）；解析失敗回 undefined。 */
export function tokenExpiryMs(authorization: unknown): number | undefined {
  if (typeof authorization !== 'string') return undefined;
  const token = authorization.replace(/^Bearer\s+/i, '');
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** 解析 Last-Event-ID（header 優先，其次 ?last_event_id=）；非法值視為未提供 */
export function parseLastEventId(header: unknown, query: unknown): number | undefined {
  const raw = typeof header === 'string' && header !== '' ? header : typeof query === 'string' ? query : undefined;
  if (raw === undefined || !/^\d{1,15}$/.test(raw)) return undefined;
  return Number(raw);
}

export function formatSseEvent(evt: HubEvent): string {
  return `id: ${evt.id}\nevent: ${evt.event}\ndata: ${JSON.stringify(evt.payload ?? null)}\n\n`;
}

export interface EventRoutesOptions {
  pingIntervalMs?: number;
  maxStreamMs?: number;
  maxStreamsPerUser?: number;
}

/**
 * SSE：GET /events/:kind/:key（dashboard 以 /worker/events/... 呼叫）
 * 取代 Supabase Realtime broadcast；topic = `${kind}:${key}`，event/payload 與舊 broadcast 相同。
 */
export const eventRoutes: FastifyPluginAsync<EventRoutesOptions> = async (fastify, opts) => {
  const pingMs = opts.pingIntervalMs ?? PING_INTERVAL_MS;
  const maxStreamMs = opts.maxStreamMs ?? MAX_STREAM_MS;
  const maxPerUser = opts.maxStreamsPerUser ?? MAX_STREAMS_PER_USER;

  fastify.get<{
    Params: { kind: string; key: string };
    Querystring: { last_event_id?: string };
  }>(
    '/events/:kind/:key',
    { preHandler: [requireAuth], config: { rateLimit: false } },
    async (request, reply) => {
      const { kind, key } = request.params;
      const validator = KEY_VALIDATORS[kind];
      if (!validator) {
        return reply.status(400).send({ error: 'INVALID_KIND', message: 'Unknown event kind' });
      }
      if (!validator.test(key)) {
        return reply.status(400).send({ error: 'INVALID_KEY', message: 'Invalid event key' });
      }
      const topic = `${kind}:${key.toLowerCase()}`;
      const lastEventId = parseLastEventId(request.headers['last-event-id'], request.query?.last_event_id);

      const userKey = ((request as any).user?.email as string | undefined) ?? request.ip;
      const current = openStreams.get(userKey) ?? 0;
      if (current >= maxPerUser) {
        return reply.status(429).send({ error: 'TOO_MANY_STREAMS', message: 'Too many open event streams' });
      }
      openStreams.set(userKey, current + 1);

      // 存活上限：min(MAX_STREAM_MS, token 到期)；到期結束串流，client 重連時重新驗證（停用帳號/過期 token 會被擋）
      const expMs = tokenExpiryMs(request.headers.authorization);
      const lifetimeMs = Math.max(1_000, Math.min(maxStreamMs, expMs !== undefined ? expMs - Date.now() : maxStreamMs));

      reply.hijack();
      const res = reply.raw;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      });
      res.socket?.setNoDelay(true);

      let closed = false;
      const write = (chunk: string) => {
        if (closed || res.writableEnded || res.destroyed) return;
        try {
          res.write(chunk);
        } catch (err) {
          request.log.warn({ err }, '[events] write failed');
        }
      };

      write('retry: 3000\n\n');
      write(`event: ready\ndata: ${JSON.stringify({ topic })}\n\n`);

      const unsubscribe = subscribe(topic, (evt) => write(formatSseEvent(evt)), { lastEventId });
      const ping = setInterval(() => write(': ping\n\n'), pingMs);
      const lifetime = setTimeout(() => {
        cleanup();
        if (!res.writableEnded) res.end();
      }, lifetimeMs);

      function cleanup() {
        if (closed) return;
        closed = true;
        clearInterval(ping);
        clearTimeout(lifetime);
        unsubscribe();
        const n = (openStreams.get(userKey) ?? 1) - 1;
        if (n <= 0) openStreams.delete(userKey);
        else openStreams.set(userKey, n);
      }
      // 用 response 的 close（Node ≥16 的 request 'close' 在 body 讀完就觸發，不代表斷線）
      res.on('close', cleanup);
      res.on('error', cleanup);
    },
  );
};
