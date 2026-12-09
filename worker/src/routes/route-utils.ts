import type { FastifyRequest } from 'fastify';

/** 正整數 id（路徑/查詢參數） */
export const POSITIVE_INT_RE = /^[1-9]\d{0,9}$/;
export const NON_NEGATIVE_INT_RE = /^(0|[1-9]\d{0,9})$/;

export function parsePositiveInt(v: unknown): number | null {
  if (typeof v === 'number' && Number.isInteger(v) && v > 0) return v;
  if (typeof v !== 'string' || !POSITIVE_INT_RE.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

export function parseNonNegativeInt(v: unknown): number | null {
  if (typeof v !== 'string' || !NON_NEGATIVE_INT_RE.test(v)) return null;
  const n = Number(v);
  return Number.isSafeInteger(n) ? n : null;
}

/** 辦公室共用 NAT IP：讀取端點放寬，寫入端點較緊（全域 100/min 太緊） */
export const READ_RATE_LIMIT = { rateLimit: { max: 600, timeWindow: '1 minute' } };
export const WRITE_RATE_LIMIT = { rateLimit: { max: 120, timeWindow: '1 minute' } };

export function userEmail(request: FastifyRequest): string | null {
  return ((request as any).user?.email as string | undefined) ?? null;
}

/** 與 db/schema/01_tables.sql audit_logs action check 一致 */
export const AUDIT_ACTIONS = [
  'login',
  'logout',
  'insert',
  'update',
  'delete',
  'import',
  'ai_transform',
  'create_book',
  'update_book_cover',
  'upload_pdf',
  'upload_image',
  'batch_generate_descriptions',
  'batch_generate_thumbnails',
  'send_push',
  'image_match',
] as const;

export type AuditActionName = (typeof AUDIT_ACTIONS)[number];
