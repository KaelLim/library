/**
 * 公開 Storage 物件代理的純函式（可單測）。
 * 對外 URL 形狀維持 `/storage/v1/object/public/<bucket>/<path>`；Supabase Storage 不對外，
 * 由 worker（routes/storage-proxy.ts）從內部 api-gw 串流轉送。
 */

export const PUBLIC_BUCKETS: ReadonlySet<string> = new Set(['weekly', 'books']);
export const MAX_OBJECT_PATH_LENGTH = 1024;

export type PathCheck =
  | { ok: true; segments: string[] }
  | { ok: false; status: 400 | 404; error: string; message: string };

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** bucket 白名單 + wildcard 路徑檢查（wildcard 為 fastify 已 decode 的值）。 */
export function validateObjectPath(bucket: string, wildcard: string | undefined): PathCheck {
  if (!PUBLIC_BUCKETS.has(bucket)) {
    return { ok: false, status: 404, error: 'NOT_FOUND', message: 'Object not found' };
  }
  const p = wildcard ?? '';
  if (
    p.length === 0 ||
    p.length > MAX_OBJECT_PATH_LENGTH ||
    p.includes('\\') ||
    CONTROL_CHARS.test(p) ||
    p.includes('//') ||
    p.startsWith('/')
  ) {
    return { ok: false, status: 400, error: 'INVALID_PATH', message: 'Invalid object path' };
  }
  const segments = p.split('/');
  if (segments.some((s) => s === '.' || s === '..')) {
    return { ok: false, status: 400, error: 'INVALID_PATH', message: 'Invalid object path' };
  }
  // 結尾斜線 → 空段（"a/"）也不是物件
  if (segments.some((s) => s.length === 0)) {
    return { ok: false, status: 400, error: 'INVALID_PATH', message: 'Invalid object path' };
  }
  return { ok: true, segments };
}

export function buildUpstreamUrl(baseUrl: string, bucket: string, segments: string[]): string {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/storage/v1/object/public/${encodeURIComponent(bucket)}/${segments
    .map(encodeURIComponent)
    .join('/')}`;
}

const FORWARD_REQUEST_HEADERS = ['range', 'if-range', 'if-none-match', 'if-modified-since'] as const;

/** 只轉送條件/範圍 header；Accept-Encoding 固定 identity（避免上游壓縮破壞 Range）。不帶任何憑證。 */
export function pickRequestHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_REQUEST_HEADERS) {
    const v = headers[name];
    if (typeof v === 'string' && v.length > 0) out[name] = v;
    else if (Array.isArray(v) && v.length > 0) out[name] = v[0];
  }
  out['accept-encoding'] = 'identity';
  return out;
}

const FORWARD_RESPONSE_HEADERS = [
  'content-type',
  'content-length',
  'content-range',
  'accept-ranges',
  'etag',
  'last-modified',
  'cache-control',
] as const;

/** 上游回應 header 白名單（不含上游 CSP）。上游若仍壓縮，丟掉 content-length（fetch 會自動解壓）。 */
export function pickResponseHeaders(upstream: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of FORWARD_RESPONSE_HEADERS) {
    const v = upstream.get(name);
    if (v !== null) out[name] = v;
  }
  const enc = upstream.get('content-encoding');
  if (enc && enc.toLowerCase() !== 'identity') delete out['content-length'];
  return out;
}

export const SANDBOX_CSP = "default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox";

export function isPdf(contentType: string | null | undefined, path: string): boolean {
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return ct === 'application/pdf' || /\.pdf$/i.test(path);
}

export interface PdfPolicy {
  /** 要送出的 CSP；null = 不送（Chrome 內建 PDF viewer 在 sandbox CSP 下無法顯示） */
  csp: string | null;
  /** 非 null 時覆寫 content-type（免 CSP 的回應一律強制當 PDF，避免以 .pdf 為名的 HTML 在同源無 CSP 執行） */
  forceContentType: string | null;
}

/**
 * 只有 books bucket 的 PDF 免 sandbox CSP（與舊 Caddy 規則同範圍）。
 * 判定為 PDF（content-type 或 .pdf 副檔名）時，若上游 content-type 存在且不是 application/pdf，強制改成 application/pdf；
 * 304 沒有 content-type 時只看副檔名，維持與 200 一致的 CSP（避免 304 更新快取標頭後 PDF 被 sandbox）。
 */
export function pdfPolicy(bucket: string, contentType: string | null | undefined, path: string): PdfPolicy {
  if (bucket !== 'books' || !isPdf(contentType, path)) {
    return { csp: SANDBOX_CSP, forceContentType: null };
  }
  const ct = (contentType ?? '').split(';')[0].trim().toLowerCase();
  return { csp: null, forceContentType: ct && ct !== 'application/pdf' ? 'application/pdf' : null };
}

export type UpstreamMapping =
  | { kind: 'pass'; status: number }
  | { kind: 'not_found' }
  | { kind: 'bad_gateway' };

/** 200/206/304/416 原樣；400/404（storage 對不存在物件回 400）→ 404；其他 → 502。 */
export function mapUpstreamStatus(status: number): UpstreamMapping {
  if (status === 200 || status === 206 || status === 304 || status === 416) {
    return { kind: 'pass', status };
  }
  if (status === 400 || status === 404) return { kind: 'not_found' };
  return { kind: 'bad_gateway' };
}

export const PUBLIC_CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-expose-headers': 'Content-Length, Content-Range, Accept-Ranges, ETag',
  'x-content-type-options': 'nosniff',
};
