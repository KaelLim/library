import type { ImportRequest, RewriteRequest, ApiError } from '../types/index.js';
import { authStore } from '../stores/auth-store.js';

const WORKER_URL = import.meta.env.VITE_WORKER_URL || '/worker';
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY || '';

/**
 * 呼叫 worker（`/worker/*`）並回傳原始 Response（不檢查 status）。
 * 自動帶 apikey 與使用者的 Supabase access token（Bearer）；只有 body 為字串時才設 JSON Content-Type
 * （DELETE/GET 若帶 application/json 但無 body，Fastify 會回 400）。
 * 呼叫端在 options.headers 帶的值優先（例如 SSE 重連時用剛 refresh 的 token）。
 */
export async function fetchWorkerRaw(
  endpoint: string,
  options: RequestInit = {}
): Promise<Response> {
  const headers: Record<string, string> = {
    'apikey': SUPABASE_ANON_KEY,
  };
  if (typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }

  // Attach auth token for authenticated requests
  const token = authStore.session?.access_token;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  Object.assign(headers, options.headers as Record<string, string> | undefined);

  return fetch(`${WORKER_URL}${endpoint}`, {
    ...options,
    headers,
  });
}

/** 非 2xx → 以 worker 回傳的 message（或 status）丟出 Error */
export async function throwWorkerError(response: Response): Promise<never> {
  const error: ApiError = await response.json().catch(() => ({
    error: 'UNKNOWN_ERROR',
    message: `Request failed with status ${response.status}`,
  }));
  throw new Error(error.message || `Request failed with status ${response.status}`);
}

export async function fetchWorker<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T> {
  const response = await fetchWorkerRaw(endpoint, options);

  if (!response.ok) {
    await throwWorkerError(response);
  }

  return response.json();
}

/** 同 fetchWorker，但 404 → null（對應 PostgREST `.single()` 的 PGRST116） */
export async function fetchWorkerOrNull<T>(
  endpoint: string,
  options: RequestInit = {}
): Promise<T | null> {
  const response = await fetchWorkerRaw(endpoint, options);
  if (response.status === 404) return null;
  if (!response.ok) {
    await throwWorkerError(response);
  }
  return response.json();
}

export interface ImportResponse {
  success: boolean;
  weekly_id: number;
  message?: string;
}

export async function startImport(request: ImportRequest): Promise<ImportResponse> {
  return fetchWorker<ImportResponse>('/import', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export interface RewriteResponse {
  success: boolean;
  article_id: number;
  message?: string;
}

export async function rewriteArticle(request: RewriteRequest): Promise<RewriteResponse> {
  return fetchWorker<RewriteResponse>('/rewrite', {
    method: 'POST',
    body: JSON.stringify(request),
  });
}

export interface GenerateAudioResponse {
  success: boolean;
  message: string;
  article_id: number;
}

export async function generateArticleAudio(articleId: number): Promise<GenerateAudioResponse> {
  return fetchWorker<GenerateAudioResponse>('/generate-audio', {
    method: 'POST',
    body: JSON.stringify({ article_id: articleId }),
  });
}

export interface UploadImageResponse {
  success: boolean;
  url: string;
  filename: string;
}

export async function uploadArticleImage(
  file: File,
  articleId: number,
): Promise<UploadImageResponse> {
  const form = new FormData();
  form.append('image', file, file.name);
  form.append('article_id', String(articleId));

  const headers: Record<string, string> = {
    apikey: SUPABASE_ANON_KEY,
  };
  const token = authStore.session?.access_token;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch(`${WORKER_URL}/upload-image`, {
    method: 'POST',
    headers,
    body: form,
  });

  if (!response.ok) {
    const error: ApiError = await response.json().catch(() => ({
      error: 'UNKNOWN_ERROR',
      message: `Request failed with status ${response.status}`,
    }));
    throw new Error(error.message);
  }

  return response.json();
}

export interface HealthResponse {
  status: 'ok' | 'error';
  timestamp: string;
}

export async function checkWorkerHealth(): Promise<HealthResponse> {
  return fetchWorker<HealthResponse>('/health', {
    method: 'GET',
  });
}

export function extractDocId(url: string): string | null {
  // Validate domain
  try {
    const parsed = new URL(url);
    if (!parsed.hostname.endsWith('google.com')) {
      return null;
    }
  } catch {
    return null;
  }

  // Handle various Google Docs URL formats
  const patterns = [
    /\/document\/d\/([a-zA-Z0-9_-]+)/,
    /docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/,
  ];

  for (const pattern of patterns) {
    const match = url.match(pattern);
    if (match) {
      return match[1];
    }
  }

  return null;
}

export function isValidDocUrl(url: string): boolean {
  return extractDocId(url) !== null;
}

export function isValidDriveFolderUrl(url: string): boolean {
  return /\/folders\/([a-zA-Z0-9_-]+)/.test(url);
}

export interface ClaudeStatusResponse {
  authenticated: boolean;
  message: string;
  detail?: string;
}

export interface DriveStatusResponse {
  service_account: boolean;
}

export async function checkDriveStatus(): Promise<DriveStatusResponse> {
  try {
    return await fetchWorker<DriveStatusResponse>('/drive/status', { method: 'GET' });
  } catch {
    return { service_account: false };
  }
}

export async function checkClaudeStatus(): Promise<ClaudeStatusResponse> {
  return fetchWorker<ClaudeStatusResponse>('/claude/status', {
    method: 'GET',
  });
}


export interface PushNotificationRequest {
  title: string;
  body: string;
  url?: string;
  source?: 'custom' | 'weekly_publish' | 'article';
}

export interface PushNotificationResponse {
  sent: number;
  failed: number;
}

export async function sendPushNotification(
  request: PushNotificationRequest
): Promise<PushNotificationResponse> {
  // 走公開 API 路由 /api/v1/*；授權由 worker requireAuth 驗 Bearer
  // Worker 的 requireAuth 仍會驗證 Supabase token
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const token = authStore.session?.access_token;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const response = await fetch('/api/v1/push/send', {
    method: 'POST',
    headers,
    body: JSON.stringify(request),
  });

  if (!response.ok) {
    if (response.status === 429) {
      throw new Error('推播頻率超過限制，請稍後再試');
    }
    const error = await response.json().catch(() => ({
      message: `Request failed with status ${response.status}`,
    }));
    throw new Error(error.message);
  }

  return response.json();
}

export interface PushLogEntry {
  id: number;
  user_email: string | null;
  metadata: {
    title: string;
    body: string;
    url?: string;
    sent: number;
    failed: number;
    source: string;
  };
  created_at: string;
}

export interface PushLogsResponse {
  data: PushLogEntry[];
  total: number;
  page: number;
  page_count: number;
  limit: number;
  offset: number;
}

export async function fetchPushLogs(
  limit = 20,
  offset = 0,
  source?: string
): Promise<PushLogsResponse> {
  const headers: Record<string, string> = {};
  const token = authStore.session?.access_token;
  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }

  const params = new URLSearchParams({
    limit: String(limit),
    offset: String(offset),
  });
  if (source) {
    params.set('source', source);
  }

  const response = await fetch(`/api/v1/push/logs?${params}`, { headers });

  if (!response.ok) {
    const error = await response.json().catch(() => ({
      message: `Request failed with status ${response.status}`,
    }));
    throw new Error(error.message);
  }

  return response.json();
}
