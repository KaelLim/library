import type { FastifyPluginAsync } from 'fastify';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import {
  validateObjectPath,
  buildUpstreamUrl,
  pickRequestHeaders,
  pickResponseHeaders,
  pdfPolicy,
  mapUpstreamStatus,
  PUBLIC_CORS_HEADERS,
} from '../services/storage-proxy.js';

export interface StorageProxyOptions {
  /** 上游（內部 api-gw）base URL；預設 process.env.SUPABASE_URL */
  upstreamBase?: string;
  /** 測試用 */
  fetchImpl?: typeof fetch;
  /** 等上游 header 的逾時（ms），預設 30s */
  headerTimeoutMs?: number;
}

/**
 * 公開 Storage 物件代理：GET|HEAD /storage/v1/object/public/:bucket/*
 * - 不掛 requireAuth（公開內容），不受全域 rate-limit（公開靜態檔：一頁數十張圖／MP3，且多個瀏覽器可能共用 NAT／CDN 出口 IP）
 * - 只限 bucket weekly / books；串流、不 buffer；Range/條件請求原樣轉送
 * - 只有 books bucket 的 PDF 不帶 CSP（Chrome PDF viewer；.pdf 但 content-type 不是 PDF 時強制改 application/pdf）；其他帶 sandbox CSP
 */
export const storageProxyRoutes: FastifyPluginAsync<StorageProxyOptions> = async (fastify, opts) => {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const headerTimeoutMs = opts.headerTimeoutMs ?? 30_000;

  fastify.route<{ Params: { bucket: string; '*': string } }>({
    method: ['GET', 'HEAD'],
    url: '/storage/v1/object/public/:bucket/*',
    exposeHeadRoute: false,
    config: { rateLimit: false },
    handler: async (request, reply) => {
      const { bucket } = request.params;
      const wildcard = request.params['*'];

      const check = validateObjectPath(bucket, wildcard);
      if (!check.ok) {
        return reply.status(check.status).send({ error: check.error, message: check.message });
      }

      const base = opts.upstreamBase ?? process.env.SUPABASE_URL;
      if (!base) {
        request.log.error('[storage-proxy] SUPABASE_URL not set');
        return reply.status(502).send({ error: 'BAD_GATEWAY', message: 'Storage unavailable' });
      }
      const url = buildUpstreamUrl(base, bucket, check.segments);
      const method = request.method === 'HEAD' ? 'HEAD' : 'GET';

      const controller = new AbortController();
      let timedOut = false;
      const headerTimer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, headerTimeoutMs);
      // client 斷線 → 取消上游（回應正常結束後 abort 無副作用）
      const onClose = () => controller.abort();
      reply.raw.once('close', onClose);

      let upstream: Response;
      try {
        upstream = await fetchImpl(url, {
          method,
          headers: pickRequestHeaders(request.headers),
          redirect: 'manual',
          signal: controller.signal,
        });
      } catch (err) {
        clearTimeout(headerTimer);
        if (timedOut) {
          return reply.status(504).send({ error: 'GATEWAY_TIMEOUT', message: 'Storage timeout' });
        }
        if (controller.signal.aborted) {
          // client 已離開
          return reply;
        }
        request.log.error({ err }, '[storage-proxy] upstream fetch failed');
        return reply.status(502).send({ error: 'BAD_GATEWAY', message: 'Storage unavailable' });
      }
      clearTimeout(headerTimer);

      const mapping = mapUpstreamStatus(upstream.status);
      if (mapping.kind !== 'pass') {
        upstream.body?.cancel().catch(() => {});
        if (mapping.kind === 'not_found') {
          return reply.status(404).send({ error: 'NOT_FOUND', message: 'Object not found' });
        }
        request.log.warn({ status: upstream.status, url }, '[storage-proxy] upstream error');
        return reply.status(502).send({ error: 'BAD_GATEWAY', message: 'Storage unavailable' });
      }

      const headers = pickResponseHeaders(upstream.headers);
      reply.status(mapping.status);
      reply.headers(headers);
      reply.headers(PUBLIC_CORS_HEADERS);
      reply.removeHeader('access-control-allow-credentials');
      const policy = pdfPolicy(bucket, headers['content-type'], wildcard);
      if (policy.csp) reply.header('content-security-policy', policy.csp);
      else reply.removeHeader('content-security-policy');
      if (policy.forceContentType) reply.header('content-type', policy.forceContentType);

      if (method === 'HEAD' || mapping.status === 304 || !upstream.body) {
        upstream.body?.cancel().catch(() => {});
        return reply.send();
      }
      return reply.send(Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream));
    },
  });
};
