import { supabase } from './supabase.js';
import { fetchWorkerRaw, fetchWorkerOrNull } from './worker.js';
import type { ImportStep, Weekly } from '../types/index.js';

// =====================
// SSE 事件串流（取代 Supabase Realtime；worker `GET /events/:kind/:key`）
// =====================

/** 一條 SSE 訂閱；close() 後不再重連。ready 在收到 server 的 `ready` 事件（或訂閱永久失敗）時 resolve。 */
export interface EventSubscription {
  close(): void;
  ready: Promise<void>;
}

export type EventKind = 'import' | 'audio' | 'book-upload' | 'image-replace';

type EventHandler = (event: string, payload: unknown) => void;

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000];

/**
 * 以 fetch + ReadableStream 讀 SSE（EventSource 無法帶 Authorization header）。
 * - 斷線/網路錯 → 退避 1s/2s/5s/10s 重連，帶 Last-Event-ID 讓 worker 補送漏掉的事件
 * - 401 → refreshSession 一次後重試；再 401 或其他 4xx（429 除外）→ 停止並 console.warn
 */
export function openEventStream(
  kind: EventKind,
  key: string | number,
  onEvent: EventHandler
): EventSubscription {
  const path = `/events/${kind}/${encodeURIComponent(String(key))}`;
  let closed = false;
  let controller: AbortController | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let lastEventId: string | null = null;
  let refreshedToken: string | null = null;
  let triedRefresh = false;

  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  const stop = (reason: string) => {
    console.warn(`[events] ${path} stopped: ${reason}`);
    closed = true;
    resolveReady();
  };

  const scheduleReconnect = () => {
    if (closed) return;
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
    attempt++;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      void connect();
    }, delay);
  };

  const dispatch = (event: string, data: string) => {
    if (event === 'ready') {
      attempt = 0;
      resolveReady();
      return;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(data);
    } catch {
      console.warn(`[events] ${path} invalid JSON for event "${event}"`);
      return;
    }
    try {
      onEvent(event, payload);
    } catch (err) {
      console.error(`[events] ${path} handler error:`, err);
    }
  };

  const readStream = async (body: ReadableStream<Uint8Array>) => {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let eventName = '';
    let dataLines: string[] = [];
    let pendingId: string | null = null;

    const processLine = (line: string) => {
      if (line === '') {
        // 空行 = 事件結束
        if (pendingId !== null) lastEventId = pendingId;
        pendingId = null;
        if (dataLines.length > 0) {
          dispatch(eventName || 'message', dataLines.join('\n'));
        }
        eventName = '';
        dataLines = [];
        return;
      }
      if (line.startsWith(':')) return; // 註解（ping）
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      switch (field) {
        case 'event':
          eventName = value;
          break;
        case 'data':
          dataLines.push(value);
          break;
        case 'id':
          if (!value.includes('\0')) pendingId = value;
          break;
        // retry：以固定退避表為準，忽略
      }
    };

    try {
      while (!closed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let match: RegExpExecArray | null;
        const lineBreak = /\r\n|\r|\n/;
        while ((match = lineBreak.exec(buffer)) !== null) {
          // 行尾為單獨 \r 時，可能是 \r\n 被切在 chunk 邊界；等下一塊再判斷
          if (match[0] === '\r' && match.index === buffer.length - 1) break;
          const line = buffer.slice(0, match.index);
          buffer = buffer.slice(match.index + match[0].length);
          processLine(line);
        }
      }
    } finally {
      reader.releaseLock();
    }
  };

  const connect = async () => {
    if (closed) return;
    controller = new AbortController();
    const headers: Record<string, string> = { Accept: 'text/event-stream' };
    if (refreshedToken) {
      headers['Authorization'] = `Bearer ${refreshedToken}`;
      refreshedToken = null;
    }
    if (lastEventId !== null) headers['Last-Event-ID'] = lastEventId;

    let response: Response;
    try {
      response = await fetchWorkerRaw(path, {
        headers,
        signal: controller.signal,
        cache: 'no-store',
      });
    } catch {
      scheduleReconnect();
      return;
    }
    if (closed) {
      response.body?.cancel().catch(() => {});
      return;
    }

    if (response.status === 401) {
      response.body?.cancel().catch(() => {});
      if (triedRefresh) {
        stop('401 Unauthorized');
        return;
      }
      triedRefresh = true;
      try {
        const { data } = await supabase.auth.refreshSession();
        refreshedToken = data.session?.access_token ?? null;
      } catch {
        // 刷新失敗：仍以現有 token 重試一次，再 401 就停止
      }
      void connect();
      return;
    }

    if (!response.ok || !response.body) {
      response.body?.cancel().catch(() => {});
      if (response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429) {
        stop(`HTTP ${response.status}`);
      } else {
        scheduleReconnect();
      }
      return;
    }

    triedRefresh = false;
    try {
      await readStream(response.body);
    } catch {
      // 網路中斷或 abort
    }
    scheduleReconnect();
  };

  void connect();

  return {
    ready,
    close() {
      if (closed) return;
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
      controller?.abort();
      controller = null;
      resolveReady();
    },
  };
}

function closeSubscription(subscription: EventSubscription | null | undefined): void {
  subscription?.close();
}

export interface ImportProgressUpdate {
  step: ImportStep;
  progress?: string;
  error?: string;
  /** step==='failed' 時，真正失敗的步驟（供 UI 標記正確步驟）。 */
  failedStep?: ImportStep;
}

export interface SessionOutputMessage {
  type: 'user' | 'assistant' | 'system';
  message?: {
    content?: string;
  };
  sessionId?: string;
  timestamp?: string;
}

export interface SessionOutputUpdate {
  data: SessionOutputMessage;
  timestamp: string;
  /** 實際 payload 不含此欄（保留相容） */
  sessionId?: string;
}

export type ProgressCallback = (update: ImportProgressUpdate) => void;
export type SessionOutputCallback = (update: SessionOutputUpdate) => void;

export interface SubscribeOptions {
  onProgress?: ProgressCallback;
  onSessionOutput?: SessionOutputCallback;
}

/**
 * 訂閱匯入進度（SSE，包含 AI session 輸出）
 */
export function subscribeToImportProgress(
  weeklyId: number,
  options: SubscribeOptions | ProgressCallback
): EventSubscription {
  // 支援舊版 callback 格式
  const opts: SubscribeOptions = typeof options === 'function'
    ? { onProgress: options }
    : options;

  return openEventStream('import', weeklyId, (event, payload) => {
    if (event === 'progress') {
      opts.onProgress?.(payload as ImportProgressUpdate);
    } else if (event === 'session_output') {
      opts.onSessionOutput?.(payload as SessionOutputUpdate);
    }
  });
}

/**
 * 取消訂閱
 */
export function unsubscribeFromImportProgress(subscription: EventSubscription): void {
  closeSubscription(subscription);
}

/**
 * 從 session output 提取文字內容
 */
export function extractTextFromSessionOutput(update: SessionOutputUpdate): string | null {
  const { data } = update;

  if (!data.message?.content) return null;

  return data.message.content;
}

// =====================
// Audio 語音生成進度
// =====================

export interface AudioProgressUpdate {
  status: 'processing' | 'completed' | 'failed';
  message: string;
  mp3Url?: string;
  srtUrl?: string;
  duration?: number;
}

export type AudioProgressCallback = (update: AudioProgressUpdate) => void;

export function subscribeToAudioProgress(
  articleId: number,
  callback: AudioProgressCallback
): EventSubscription {
  return openEventStream('audio', articleId, (event, payload) => {
    if (event === 'progress') {
      callback(payload as AudioProgressUpdate);
    }
  });
}

export function unsubscribeFromAudioProgress(subscription: EventSubscription): void {
  closeSubscription(subscription);
}

// =====================
// Book Upload 電子書上傳進度
// =====================

export type BookUploadStep = 'compressing' | 'uploading' | 'thumbnail' | 'saving' | 'completed' | 'failed';

export interface BookUploadProgressUpdate {
  step: BookUploadStep;
  progress?: string;
  error?: string;
  book?: Record<string, unknown>;
}

export type BookUploadProgressCallback = (update: BookUploadProgressUpdate) => void;

export function subscribeToBookUploadProgress(
  taskId: string,
  callback: BookUploadProgressCallback
): EventSubscription {
  return openEventStream('book-upload', taskId, (event, payload) => {
    if (event === 'progress') {
      callback(payload as BookUploadProgressUpdate);
    }
  });
}

export function unsubscribeFromBookUploadProgress(subscription: EventSubscription): void {
  closeSubscription(subscription);
}

// =====================
// Image Replace (補圖)
// =====================

export interface ImageReplaceProgressUpdate {
  step: 'preparing' | 'matching' | 'replacing' | 'completed' | 'failed';
  progress?: string;
  error?: string;
  replaced?: number;
}

export type ImageReplaceProgressCallback = (update: ImageReplaceProgressUpdate) => void;

export function subscribeToImageReplaceProgress(
  taskId: string,
  callback: ImageReplaceProgressCallback
): EventSubscription {
  return openEventStream('image-replace', taskId, (event, payload) => {
    if (event === 'progress') {
      callback(payload as ImageReplaceProgressUpdate);
    }
  });
}

export function unsubscribeFromImageReplaceProgress(subscription: EventSubscription): void {
  closeSubscription(subscription);
}

/**
 * 從 weekly 表讀取當前匯入狀態
 */
export async function getLatestImportStatus(weeklyId: number): Promise<ImportProgressUpdate | null> {
  let data: Weekly | null;
  try {
    data = await fetchWorkerOrNull<Weekly>(`/weekly/${weeklyId}`);
  } catch (error) {
    console.error('Error fetching import status:', error);
    return null;
  }

  // 查無資料
  if (!data) {
    return null;
  }

  // 如果沒有進行中的匯入，返回 null
  if (!data?.import_step) {
    return null;
  }

  // 失敗列的 import_progress 存的是「真正失敗的步驟」（worker 端 toProgressRow 編碼），
  // 取出當 failedStep，並避免拿它當進度文字顯示。
  const step = data.import_step as ImportStep;
  const isFailed = step === 'failed';
  return {
    step,
    progress: isFailed ? undefined : data.import_progress || undefined,
    error: data.import_error || undefined,
    failedStep: isFailed ? (data.import_progress as ImportStep) || undefined : undefined,
  };
}
