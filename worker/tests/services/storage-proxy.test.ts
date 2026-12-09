import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import {
  validateObjectPath,
  buildUpstreamUrl,
  pickRequestHeaders,
  pickResponseHeaders,
  pdfPolicy,
  mapUpstreamStatus,
  SANDBOX_CSP,
} from '../../src/services/storage-proxy.js';
import { storageProxyRoutes } from '../../src/routes/storage-proxy.js';

describe('validateObjectPath', () => {
  const ok: [string, string][] = [
    ['weekly', 'articles/124/images/1-1-1.jpg'],
    ['weekly', 'articles/124/mp3/55.mp3'],
    ['books', 'books/0b9f2a6e-1111-2222-3333-444444444444.pdf'],
    ['books', 'thumbnails/x.webp'],
    ['weekly', 'a/中文 檔名.png'],
    ['weekly', 'a/..b/c.png'],
  ];
  for (const [b, p] of ok) {
    it(`ok: ${b}/${p}`, () => {
      const r = validateObjectPath(b, p);
      expect(r.ok).toBe(true);
    });
  }

  const bad400: string[] = [
    '',
    '../secret',
    'a/../b',
    'a/./b',
    '..',
    '.',
    'a/..',
    'a//b',
    '/abs',
    'a\\b',
    'a\u0000b',
    'a\nb',
    'a\u007fb',
    'a/',
    'x'.repeat(1025),
  ];
  for (const p of bad400) {
    it(`400: ${JSON.stringify(p.slice(0, 20))}`, () => {
      const r = validateObjectPath('weekly', p);
      expect(r).toMatchObject({ ok: false, status: 400 });
    });
  }

  for (const b of ['other', 'private', 'Weekly', '', 'weekly2']) {
    it(`非公開 bucket 404: ${JSON.stringify(b)}`, () => {
      expect(validateObjectPath(b, 'a.png')).toMatchObject({ ok: false, status: 404 });
    });
  }
});

describe('header / status helpers', () => {
  it('buildUpstreamUrl 逐段 encode', () => {
    expect(buildUpstreamUrl('http://api-gw:8000/', 'weekly', ['a b', '中.png', 'x?y#z'])).toBe(
      'http://api-gw:8000/storage/v1/object/public/weekly/a%20b/%E4%B8%AD.png/x%3Fy%23z',
    );
  });

  it('pickRequestHeaders 只轉 Range/條件，不帶憑證，Accept-Encoding 固定 identity', () => {
    const h = pickRequestHeaders({
      range: 'bytes=0-99',
      'if-range': '"e"',
      'if-none-match': '"e"',
      'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT',
      authorization: 'Bearer secret',
      apikey: 'k',
      cookie: 'c=1',
      'accept-encoding': 'gzip, br',
    });
    expect(h).toEqual({
      range: 'bytes=0-99',
      'if-range': '"e"',
      'if-none-match': '"e"',
      'if-modified-since': 'Wed, 21 Oct 2015 07:28:00 GMT',
      'accept-encoding': 'identity',
    });
  });

  it('pickResponseHeaders 白名單、不含上游 CSP；有 content-encoding 時丟 content-length', () => {
    const up = new Headers({
      'content-type': 'image/png',
      'content-length': '10',
      'content-range': 'bytes 0-9/100',
      'accept-ranges': 'bytes',
      etag: '"e"',
      'last-modified': 'x',
      'cache-control': 'max-age=3600',
      'content-security-policy': "default-src 'none'; sandbox",
      'set-cookie': 'a=b',
      'x-internal': '1',
    });
    expect(pickResponseHeaders(up)).toEqual({
      'content-type': 'image/png',
      'content-length': '10',
      'content-range': 'bytes 0-9/100',
      'accept-ranges': 'bytes',
      etag: '"e"',
      'last-modified': 'x',
      'cache-control': 'max-age=3600',
    });
    const gz = new Headers({ 'content-length': '5', 'content-encoding': 'gzip' });
    expect(pickResponseHeaders(gz)['content-length']).toBeUndefined();
  });

  it('pdfPolicy：只有 books 的 PDF 免 CSP，其他 sandbox；.pdf 但非 PDF content-type 強制改 application/pdf', () => {
    expect(pdfPolicy('books', 'application/pdf', 'x')).toEqual({ csp: null, forceContentType: null });
    expect(pdfPolicy('books', 'application/pdf; charset=binary', 'x')).toEqual({ csp: null, forceContentType: null });
    expect(pdfPolicy('books', 'application/octet-stream', 'x.PDF')).toEqual({ csp: null, forceContentType: 'application/pdf' });
    expect(pdfPolicy('books', 'text/html', 'evil.pdf')).toEqual({ csp: null, forceContentType: 'application/pdf' });
    expect(pdfPolicy('books', undefined, 'a.pdf')).toEqual({ csp: null, forceContentType: null }); // 304
    expect(pdfPolicy('weekly', 'application/pdf', 'a.pdf').csp).toBe(SANDBOX_CSP);
    expect(pdfPolicy('books', 'image/svg+xml', 'a.svg').csp).toBe(SANDBOX_CSP);
    expect(pdfPolicy('books', 'text/html', 'a.html').csp).toBe(SANDBOX_CSP);
    expect(pdfPolicy('weekly', undefined, 'a.md').csp).toBe(SANDBOX_CSP);
  });

  it('mapUpstreamStatus', () => {
    for (const s of [200, 206, 304, 416]) expect(mapUpstreamStatus(s)).toEqual({ kind: 'pass', status: s });
    expect(mapUpstreamStatus(400)).toEqual({ kind: 'not_found' });
    expect(mapUpstreamStatus(404)).toEqual({ kind: 'not_found' });
    for (const s of [301, 401, 403, 500, 502, 503]) expect(mapUpstreamStatus(s)).toEqual({ kind: 'bad_gateway' });
  });
});

// ---------------------------------------------------------------------------
// 路由（mock 上游 fetch）
// ---------------------------------------------------------------------------

const BODY = Buffer.from('0123456789abcdefghij'); // 20 bytes

function upstreamFetch(url: string, init: RequestInit): Promise<Response> {
  const u = new URL(url);
  const headers = new Headers(init.headers as Record<string, string>);
  if (u.pathname.includes('/missing')) {
    return Promise.resolve(new Response('{"statusCode":"404","error":"not_found"}', { status: 400 }));
  }
  if (u.pathname.includes('/boom')) return Promise.resolve(new Response('x', { status: 500 }));
  if (u.pathname.includes('/neterr')) return Promise.reject(new TypeError('fetch failed'));
  if (u.pathname.includes('/slow')) {
    return new Promise((_r, j) => {
      (init.signal as AbortSignal).addEventListener('abort', () => j(new DOMException('aborted', 'AbortError')));
    });
  }
  const isPdf = u.pathname.endsWith('.pdf');
  const common = {
    'content-type': isPdf ? 'application/pdf' : 'image/png',
    'accept-ranges': 'bytes',
    etag: '"abc"',
    'cache-control': 'max-age=3600',
    'last-modified': 'Wed, 21 Oct 2015 07:28:00 GMT',
    'content-security-policy': "default-src 'none'; sandbox",
  };
  if (headers.get('if-none-match') === '"abc"') {
    return Promise.resolve(new Response(null, { status: 304, headers: { etag: '"abc"' } }));
  }
  const range = headers.get('range');
  if (range) {
    const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), BODY.length - 1);
    const slice = BODY.subarray(start, end + 1);
    return Promise.resolve(
      new Response(init.method === 'HEAD' ? null : slice, {
        status: 206,
        headers: { ...common, 'content-length': String(slice.length), 'content-range': `bytes ${start}-${end}/${BODY.length}` },
      }),
    );
  }
  return Promise.resolve(
    new Response(init.method === 'HEAD' ? null : BODY, {
      status: 200,
      headers: { ...common, 'content-length': String(BODY.length) },
    }),
  );
}

describe('storage proxy route', () => {
  let app: FastifyInstance;
  const fetchMock = vi.fn(upstreamFetch);

  beforeAll(async () => {
    app = Fastify();
    await app.register(helmet, { contentSecurityPolicy: false, crossOriginEmbedderPolicy: false });
    await app.register(cors, { origin: ['http://localhost:8973'], credentials: true });
    // 全域 rate-limit 設很緊，驗證代理路由不受影響
    await app.register(rateLimit, { max: 2, timeWindow: '1 minute' });
    await app.register(storageProxyRoutes, {
      upstreamBase: 'http://api-gw:8000',
      fetchImpl: fetchMock as unknown as typeof fetch,
      headerTimeoutMs: 50,
    });
    await app.ready();
  });
  afterAll(() => app.close());

  it('GET 200：串流 body、白名單 header、sandbox CSP、CORS *', async () => {
    fetchMock.mockClear();
    const res = await app.inject({
      method: 'GET',
      url: '/storage/v1/object/public/weekly/articles/1/images/1-1-1.png',
      headers: { origin: 'http://localhost:8973', authorization: 'Bearer user-token', cookie: 'a=b' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(BODY)).toBe(true);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-length']).toBe('20');
    expect(res.headers['etag']).toBe('"abc"');
    expect(res.headers['cache-control']).toBe('max-age=3600');
    expect(res.headers['content-security-policy']).toBe(SANDBOX_CSP);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(res.headers['access-control-allow-credentials']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('http://api-gw:8000/storage/v1/object/public/weekly/articles/1/images/1-1-1.png');
    expect(init.method).toBe('GET');
    expect(init.redirect).toBe('manual');
    expect(init.headers).toEqual({ 'accept-encoding': 'identity' }); // 不轉送憑證
  });

  it('Range → 206 + Content-Range，部分內容', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/storage/v1/object/public/books/books/x.pdf',
      headers: { range: 'bytes=5-9' },
    });
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 5-9/20');
    expect(res.headers['content-length']).toBe('5');
    expect(res.payload).toBe('56789');
  });

  it('PDF 不帶 CSP（上游 sandbox CSP 被移除）', async () => {
    const res = await app.inject({ method: 'GET', url: '/storage/v1/object/public/books/books/x.pdf' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-security-policy']).toBeUndefined();
  });

  it('HEAD：上游打 HEAD、無 body、保留 content-length', async () => {
    fetchMock.mockClear();
    const res = await app.inject({ method: 'HEAD', url: '/storage/v1/object/public/weekly/articles/1/mp3/5.mp3' });
    expect(res.statusCode).toBe(200);
    expect(res.payload).toBe('');
    expect(res.headers['content-length']).toBe('20');
    expect(fetchMock.mock.calls[0][1].method).toBe('HEAD');
  });

  it('If-None-Match → 304 無 body', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/storage/v1/object/public/weekly/a.png',
      headers: { 'if-none-match': '"abc"' },
    });
    expect(res.statusCode).toBe(304);
    expect(res.payload).toBe('');
  });

  it('不受全域 rate-limit（max 2）影響', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await app.inject({ method: 'GET', url: '/storage/v1/object/public/weekly/a.png' });
      expect(res.statusCode).toBe(200);
    }
  });

  it('非公開 bucket → 404，不打上游', async () => {
    fetchMock.mockClear();
    for (const b of ['private', 'avatars']) {
      const res = await app.inject({ method: 'GET', url: `/storage/v1/object/public/${b}/a.png` });
      expect(res.statusCode).toBe(404);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('路徑穿越（含 %2e%2e、%2f、%5c、%00）→ 400，不打上游', async () => {
    fetchMock.mockClear();
    const urls = [
      '/storage/v1/object/public/weekly/../books/x.pdf',
      '/storage/v1/object/public/weekly/a/../../x',
      '/storage/v1/object/public/weekly/%2e%2e/x',
      '/storage/v1/object/public/weekly/a/%2E%2E/x',
      '/storage/v1/object/public/weekly/..%2fx',
      '/storage/v1/object/public/weekly/a%5c..%5cx',
      '/storage/v1/object/public/weekly/a%00b',
      '/storage/v1/object/public/weekly//etc/passwd',
      '/storage/v1/object/public/weekly/',
    ];
    // 用真實 socket 送 raw path（app.inject 會先用 URL 正規化掉 ..）
    await app.listen({ port: 0, host: '127.0.0.1' });
    const port = (app.server.address() as AddressInfo).port;
    for (const url of urls) {
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port, path: url, method: 'GET' }, (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        req.on('error', reject);
        req.end();
      });
      expect(status, url).toBe(400);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('上游 400（storage 的 not found）→ 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/storage/v1/object/public/weekly/missing.png' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'NOT_FOUND', message: 'Object not found' });
  });

  it('上游 500 / 網路錯 → 502；等 header 逾時 → 504', async () => {
    expect((await app.inject({ method: 'GET', url: '/storage/v1/object/public/weekly/boom.png' })).statusCode).toBe(502);
    expect((await app.inject({ method: 'GET', url: '/storage/v1/object/public/weekly/neterr.png' })).statusCode).toBe(502);
    expect((await app.inject({ method: 'GET', url: '/storage/v1/object/public/weekly/slow.png' })).statusCode).toBe(504);
  });

  it('POST 不支援', async () => {
    const res = await app.inject({ method: 'POST', url: '/storage/v1/object/public/weekly/a.png' });
    expect(res.statusCode).toBe(404);
  });
});
