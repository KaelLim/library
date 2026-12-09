import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { __setSupabaseForTests } from '../../src/services/supabase.js';
import {
  __resetEventHubForTests,
  enableLocalDelivery,
  publishEvent,
  deliver,
  listenerCount,
} from '../../src/services/event-hub.js';
import { eventRoutes, parseLastEventId } from '../../src/routes/events.js';
import { makeFakeSupabase } from '../helpers/fake-supabase.js';

const { client } = makeFakeSupabase({
  users: {
    'sse-ok': { email: 'ok@example.org', is_active: true },
    'sse-no': { email: 'no@example.org', is_active: false },
  },
});

// mock Realtime（ingress 用）
const realtimeHandlers = new Map<string, (m: { event: string; payload: unknown }) => void>();
const realtimeClient: any = {
  channel: (topic: string) => {
    const ch: any = {
      on: (_t: string, _f: unknown, cb: any) => {
        realtimeHandlers.set(topic, cb);
        return ch;
      },
      subscribe: (cb: (s: string) => void) => {
        cb('SUBSCRIBED');
        return ch;
      },
    };
    return ch;
  },
  removeChannel: vi.fn().mockResolvedValue('ok'),
};

let app: FastifyInstance;
let base: string;

beforeAll(async () => {
  __setSupabaseForTests(client);
  app = Fastify();
  await app.register(eventRoutes, { pingIntervalMs: 50 });
  await app.listen({ port: 0, host: '127.0.0.1' });
  base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await app.close();
});

beforeEach(() => {
  __resetEventHubForTests();
  realtimeHandlers.clear();
  enableLocalDelivery({ ingressClientFactory: () => realtimeClient });
});

interface SseConn {
  status: number;
  headers: http.IncomingHttpHeaders;
  text: () => string;
  waitFor: (substr: string, timeoutMs?: number) => Promise<string>;
  close: () => void;
  closed: Promise<void>;
}

function openSse(path: string, headers: Record<string, string> = {}): Promise<SseConn> {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}${path}`, { headers }, (res) => {
      let buf = '';
      const waiters: { s: string; r: (v: string) => void }[] = [];
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => {
        buf += chunk;
        for (const w of [...waiters]) {
          if (buf.includes(w.s)) {
            waiters.splice(waiters.indexOf(w), 1);
            w.r(buf);
          }
        }
      });
      const closed = new Promise<void>((r) => res.on('close', () => r()));
      res.on('error', () => {});
      resolve({
        status: res.statusCode ?? 0,
        headers: res.headers,
        text: () => buf,
        waitFor: (s, timeoutMs = 2000) =>
          new Promise((r, j) => {
            if (buf.includes(s)) return r(buf);
            const t = setTimeout(() => j(new Error(`timeout waiting for ${JSON.stringify(s)}; got ${JSON.stringify(buf)}`)), timeoutMs);
            waiters.push({ s, r: (v) => (clearTimeout(t), r(v)) });
          }),
        close: () => req.destroy(),
        closed,
      });
    });
    req.on('error', (err) => {
      if ((err as any).code !== 'ECONNRESET') reject(err);
    });
  });
}

const AUTH = { authorization: 'Bearer sse-ok' };

async function waitUntil(cond: () => boolean, ms = 2000) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitUntil timeout');
    await new Promise((r) => setTimeout(r, 10));
  }
}

describe('SSE /events/:kind/:key', () => {
  it('無 token 401、inactive 403', async () => {
    const a = await app.inject({ method: 'GET', url: '/events/import/1' });
    expect(a.statusCode).toBe(401);
    const b = await app.inject({ method: 'GET', url: '/events/import/1', headers: { authorization: 'Bearer sse-no' } });
    expect(b.statusCode).toBe(403);
  });

  it('kind/key 驗證 → 400', async () => {
    for (const url of [
      '/events/foo/1',
      '/events/import/abc',
      '/events/import/0',
      '/events/audio/-1',
      '/events/book-upload/123',
      '/events/image-replace/not-a-uuid',
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: AUTH });
      expect(res.statusCode, url).toBe(400);
    }
  });

  it('header、retry、ready，live 事件原樣轉送（payload 不變）', async () => {
    const conn = await openSse('/events/import/12', AUTH);
    expect(conn.status).toBe(200);
    expect(conn.headers['content-type']).toBe('text/event-stream; charset=utf-8');
    expect(conn.headers['cache-control']).toBe('no-cache, no-transform');
    expect(conn.headers['x-accel-buffering']).toBe('no');
    await conn.waitFor('event: ready');
    expect(conn.text()).toContain('retry: 3000\n\n');
    expect(conn.text()).toContain('event: ready\ndata: {"topic":"import:12"}\n\n');

    await publishEvent('import:12', 'progress', { step: 'ai_parsing', progress: '解析中' });
    await publishEvent('import:12', 'session_output', { data: { type: 'assistant', message: { content: 'hi' } }, timestamp: 't' });
    const out = await conn.waitFor('event: session_output');
    expect(out).toMatch(/id: \d+\nevent: progress\ndata: \{"step":"ai_parsing","progress":"解析中"\}\n\n/);
    expect(out).toContain('data: {"data":{"type":"assistant","message":{"content":"hi"}},"timestamp":"t"}\n\n');
    // 其他 topic 不會混進來
    await publishEvent('import:13', 'progress', { step: 'other' });
    await new Promise((r) => setTimeout(r, 30));
    expect(conn.text()).not.toContain('other');
    conn.close();
  });

  it('定期送 : ping', async () => {
    const conn = await openSse('/events/audio/5', AUTH);
    await conn.waitFor(': ping\n\n', 1000);
    conn.close();
  });

  it('book-upload 沒給 Last-Event-ID → 重送 buffer（ready 在前）', async () => {
    const id = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    deliver(`book-upload:${id}`, 'progress', { step: 'compressing' });
    deliver(`book-upload:${id}`, 'progress', { step: 'uploading' });
    const conn = await openSse(`/events/book-upload/${id}`, AUTH);
    const out = await conn.waitFor('uploading');
    expect(out.indexOf('event: ready')).toBeLessThan(out.indexOf('compressing'));
    expect(out.indexOf('compressing')).toBeLessThan(out.indexOf('uploading'));
    conn.close();
  });

  it('import 沒給 Last-Event-ID → 不重送；給了 → 只重送更新的', async () => {
    const e1 = deliver('import:20', 'progress', { step: 'one' });
    deliver('import:20', 'progress', { step: 'two' });

    const c1 = await openSse('/events/import/20', AUTH);
    await c1.waitFor('event: ready');
    await new Promise((r) => setTimeout(r, 30));
    expect(c1.text()).not.toContain('"one"');
    expect(c1.text()).not.toContain('"two"');
    c1.close();

    const c2 = await openSse('/events/import/20', { ...AUTH, 'last-event-id': String(e1.id) });
    const out = await c2.waitFor('"two"');
    expect(out).not.toContain('"one"');
    c2.close();

    const c3 = await openSse(`/events/import/20?last_event_id=${e1.id}`, AUTH);
    await c3.waitFor('"two"');
    expect(c3.text()).not.toContain('"one"');
    c3.close();
  });

  it('外部 producer（mock Realtime ingress）的事件會轉送到 SSE', async () => {
    const conn = await openSse('/events/import/30', AUTH);
    await conn.waitFor('event: ready');
    await waitUntil(() => realtimeHandlers.has('import:30'));
    realtimeHandlers.get('import:30')!({ event: 'progress', payload: { step: 'from_cli' } });
    await conn.waitFor('from_cli');
    conn.close();
  });

  it('client 斷線 → 從 hub 移除 listener', async () => {
    const conn = await openSse('/events/import/40', AUTH);
    await conn.waitFor('event: ready');
    expect(listenerCount('import:40')).toBe(1);
    conn.close();
    await waitUntil(() => listenerCount('import:40') === 0);
  });
});

describe('parseLastEventId', () => {
  it('header 優先、非法值忽略', () => {
    expect(parseLastEventId('5', '9')).toBe(5);
    expect(parseLastEventId(undefined, '9')).toBe(9);
    expect(parseLastEventId('abc', undefined)).toBeUndefined();
    expect(parseLastEventId('', '')).toBeUndefined();
    expect(parseLastEventId('-1', undefined)).toBeUndefined();
  });
});

describe('SSE 存活上限與每人連線上限', () => {
  let app2: FastifyInstance;
  let base2: string;
  beforeAll(async () => {
    app2 = Fastify();
    await app2.register(eventRoutes, { pingIntervalMs: 1000, maxStreamMs: 150, maxStreamsPerUser: 2 });
    await app2.listen({ port: 0, host: '127.0.0.1' });
    base2 = `http://127.0.0.1:${(app2.server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await app2.close();
  });

  function open2(path: string) {
    return new Promise<{ status: number; closed: Promise<void>; close: () => void }>((resolve, reject) => {
      const req = http.get(`${base2}${path}`, { headers: AUTH }, (res) => {
        res.resume();
        const closed = new Promise<void>((r) => res.on('close', () => r()));
        resolve({ status: res.statusCode ?? 0, closed, close: () => req.destroy() });
      });
      req.on('error', (err) => {
        if ((err as any).code !== 'ECONNRESET') reject(err);
      });
    });
  }

  it('超過 maxStreamMs 由 server 結束串流（client 會重連重驗）', async () => {
    const c = await open2('/events/import/31');
    expect(c.status).toBe(200);
    const t0 = Date.now();
    await c.closed;
    expect(Date.now() - t0).toBeLessThan(1500);
  });

  it('同一使用者超過上限 → 429；關閉後可再開', async () => {
    const a = await open2('/events/import/41');
    const b = await open2('/events/import/42');
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await open2('/events/import/43');
    expect(c.status).toBe(429);
    a.close();
    await a.closed;
    await waitUntil(() => listenerCount('import:41') === 0);
    const d = await open2('/events/import/44');
    expect(d.status).toBe(200);
    b.close();
    d.close();
  });
});
