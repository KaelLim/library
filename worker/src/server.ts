import 'dotenv/config';
import { readFileSync } from 'fs';
import { join } from 'path';
import Fastify, { type FastifyError } from 'fastify';
import fastifyStatic from '@fastify/static';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import { runImportWorker } from './worker.js';
import { buildExportUrl } from './services/google-docs.js';
import { extractFolderId, listImagesRecursive } from './services/google-drive.js';
import { initSupabase, getBookByBookId, incrementBookHits } from './services/supabase.js';
import {
  getServiceAccessToken,
  isServiceAccountConfigured,
} from './services/google-drive-auth.js';
import { apiV1Routes } from './routes/api-v1.js';
import { articleRoutes } from './routes/articles.js';
import { bookRoutes } from './routes/books.js';
import { weeklyRoutes } from './routes/weekly.js';
import { logRoutes } from './routes/logs.js';
import { sessionRoutes } from './routes/session.js';
import { eventRoutes } from './routes/events.js';
import { storageProxyRoutes } from './routes/storage-proxy.js';
import { enableLocalDelivery } from './services/event-hub.js';
import { requireAuth } from './middleware/auth.js';
import { validatePdfUrl, parseAllowedHosts } from './services/pdf-url-validator.js';

// Initialize Supabase
initSupabase();

// 進度事件改在本行程派送（SSE /events/:kind/:key），不再送 Supabase Realtime；
// 外部 producer（CLI 匯入）仍經 Realtime，由 event hub 的 ingress 在有訂閱者時接進來。
enableLocalDelivery();

const fastify = Fastify({
  logger: true,
  // 只有 Caddy（library network）會連進來；Caddy 已把 X-Forwarded-For 改寫成單一真實 client IP
  trustProxy: true,
  keepAliveTimeout: 65000,  // 65s > Caddy upstream keepalive 55s（避免重用已關閉連線）
  connectionTimeout: 0,     // 不限制連線建立時間
});

// Security headers（helmet）— Book Reader SSR 需要 inline script，CSP 暫不強制
await fastify.register(helmet, {
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: { policy: 'cross-origin' },
});

// Enable CORS — 由 ALLOWED_ORIGINS 環境變數控制，fallback 到本機開發預設值
const allowedOrigins = (process.env.ALLOWED_ORIGINS ||
  'http://localhost:8973,http://localhost:8080,http://localhost:3001')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

await fastify.register(cors, {
  origin: allowedOrigins,
  credentials: true,
});

// Rate limiting — key 為 request.ip（trustProxy 下即 Caddy 改寫的 X-Forwarded-For，每個真實 IP 各自計數）
await fastify.register(rateLimit, {
  max: 100,
  timeWindow: '1 minute',
});

// 全域錯誤處理：避免錯誤訊息外洩內部細節
fastify.setErrorHandler((err: FastifyError, request, reply) => {
  request.log.error(err);
  const status = err.statusCode ?? 500;
  const safeMessage =
    status >= 500
      ? 'Internal server error'
      : err.message || 'Bad request';
  reply.status(status).send({
    error: err.code ?? err.name ?? 'INTERNAL_ERROR',
    message: safeMessage,
  });
});

// Multipart support (for file uploads)
await fastify.register(multipart, {
  limits: {
    fileSize: 200 * 1024 * 1024, // 200MB (PDF 最大)
    files: 2,                    // pdf_file + 可選 cover_file
  },
});

// ===========================================
// PDF Reader 靜態檔案 + SSR
// ===========================================

const BOOKS_DIR = process.env.BOOKS_DIR || join(process.cwd(), 'books');
const ALLOWED_PDF_HOSTS = parseAllowedHosts(process.env.ALLOWED_PDF_HOSTS);

// 靜態檔案服務（reply.sendFile）
await fastify.register(fastifyStatic, {
  root: BOOKS_DIR,
  prefix: '/books/r/',
  serve: false,
});

// 讀取 index.html 模板（啟動時一次性載入）
let bookTemplate = '';
try {
  bookTemplate = readFileSync(join(BOOKS_DIR, 'index.html'), 'utf-8');
} catch {
  console.warn('[Books] index.html not found in', BOOKS_DIR);
}

// SSR 路由 + 靜態檔案：/books/r/*
// 任何帶副檔名的路徑當成靜態檔（含 lib/st-page-flip/dist/js/page-flip.browser.js），
// 其餘路徑視為 book UUID，載入並渲染模板。
const STATIC_EXTENSIONS = /\.(css|js|mjs|map|mp3|png|jpg|jpeg|svg|woff2?|ttf)$/i;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// External-PDF viewer: renders the same flip-book template for any HTTPS PDF
// on the ALLOWED_PDF_HOSTS allowlist. Query params supply the URL and optional
// OG meta. PDF.js in the browser is the only entity that fetches the PDF,
// so the worker has no outbound HTTP surface.
// Spec: docs/superpowers/specs/2026-07-03-external-pdf-reader-design.md
fastify.get<{
  Querystring: Record<string, unknown>;
}>('/books/r/ext', async (request, reply) => {
  const q = request.query;

  const pickString = (v: unknown): string | undefined =>
    typeof v === 'string' ? v : undefined;

  const src   = pickString(q.src);
  const cover = pickString(q.cover);
  const title = pickString(q.title)  ?? '';
  const desc  = pickString(q.desc)   ?? '';
  const author= pickString(q.author) ?? '';
  const turn  = pickString(q.turn);

  // ?src=a&src=b arrives as string[]; pickString returns undefined for that.
  if (src === undefined && q.src !== undefined) {
    return reply.status(400).send({ error: 'INVALID_SRC', message: '缺少 src 參數' });
  }

  const srcCheck = validatePdfUrl(src, ALLOWED_PDF_HOSTS);
  if (!srcCheck.ok) {
    const msg: Record<string, string> = {
      MISSING_SRC:          '缺少 src 參數',
      URL_TOO_LONG:         'src 超過 2048 字元',
      INVALID_URL:          'src 不是有效 URL',
      INVALID_SCHEME:       'src 必須使用 https',
      USERINFO_NOT_ALLOWED: 'src 不接受帳號密碼',
      IP_HOST_NOT_ALLOWED:  'src 不接受 IP 位址',
      HOST_NOT_ALLOWED:     'src 網域不在白名單',
    };
    return reply.status(400).send({
      error: srcCheck.error,
      message: msg[srcCheck.error] ?? 'src 不合法',
    });
  }

  // Empty cover string (?cover=) is fine — just leaves og:image empty.
  if (cover !== undefined && cover !== '') {
    const coverCheck = validatePdfUrl(cover, ALLOWED_PDF_HOSTS);
    if (!coverCheck.ok) {
      return reply.status(400).send({
        error: 'INVALID_COVER_URL',
        message: 'cover 網址不合法',
      });
    }
  }

  const viewerConfig = {
    pdf: src,
    turnPage: turn === 'left' ? 'left' : 'right',
    analytics: {
      trackPageFlip: true,
      trackZoom: true,
      trackNavigation: true,
      trackShare: true,
      trackFullscreen: true,
      trackReadingTime: true,
    },
  };

  if (!bookTemplate) {
    return reply.status(500).send({ error: 'Reader template not found' });
  }

  const injectedHtml = bookTemplate
    .replace(
      '<title>PDF Page Flip Demo</title>',
      `<title>${escapeHtml(title || 'PDF Reader')}</title>
    <meta property="og:title" content="${escapeAttr(title)}" />
    <meta property="og:description" content="${escapeAttr(desc)}" />
    <meta property="og:image" content="${escapeAttr(cover ?? '')}" />
    <meta property="og:type" content="book" />
    <meta property="book:author" content="${escapeAttr(author)}" />
    <meta name="description" content="${escapeAttr(desc)}" />`
    )
    .replace(
      /<script id="viewer-config" type="application\/json">[\s\S]*?<\/script>/,
      `<script id="viewer-config" type="application/json">${safeJsonForScript(viewerConfig)}</script>`
    );

  return reply.type('text/html').send(injectedHtml);
});

fastify.get<{
  Params: { '*': string };
}>('/books/r/*', async (request, reply) => {
  const wildcard = request.params['*'];

  // 阻擋 path traversal
  if (wildcard.includes('..')) {
    return reply.status(400).send({ error: 'Invalid path' });
  }

  if (STATIC_EXTENSIONS.test(wildcard)) {
    return reply.sendFile(wildcard);
  }

  if (!bookTemplate) {
    return reply.status(500).send({ error: 'Reader template not found' });
  }

  if (!UUID_RE.test(wildcard)) {
    return reply.status(404).send({ error: 'Book not found' });
  }

  // 用 book_id 查 row，pdf_path 從 row 拿（不能從 URL 反推：
  // 部分書籍因重新上傳 PDF 導致 book_id ≠ pdf_path 內的 UUID）
  const book = await getBookByBookId(wildcard);
  if (!book || !book.pdf_path) {
    return reply.status(404).send({ error: 'Book not found' });
  }

  const pdfSrc = `/storage/v1/object/public/books/${book.pdf_path}`;
  const ogImage = book.thumbnail_url || '';
  const ogDescription = book.introtext || '';
  const ogAuthor = book.author || '';

  // Viewer 從 <script id="viewer-config"> 讀取 JSON。
  // turn_page='left' → Chinese RTL; turn_page='right' → English LTR.
  const viewerConfig = {
    pdf: pdfSrc,
    turnPage: book.turn_page === 'right' ? 'right' : 'left',
    analytics: {
      trackPageFlip: true,
      trackZoom: true,
      trackNavigation: true,
      trackShare: true,
      trackFullscreen: true,
      trackReadingTime: true,
    },
  };

  const injectedHtml = bookTemplate
    .replace(
      '<title>PDF Page Flip Demo</title>',
      `<title>${escapeHtml(book.title)}</title>
    <meta property="og:title" content="${escapeAttr(book.title)}" />
    <meta property="og:description" content="${escapeAttr(ogDescription)}" />
    <meta property="og:image" content="${escapeAttr(ogImage)}" />
    <meta property="og:type" content="book" />
    <meta property="book:author" content="${escapeAttr(ogAuthor)}" />
    <meta name="description" content="${escapeAttr(ogDescription)}" />`
    )
    .replace(
      /<script id="viewer-config" type="application\/json">[\s\S]*?<\/script>/,
      `<script id="viewer-config" type="application/json">${safeJsonForScript(viewerConfig)}</script>`
    );

  incrementBookHits(book.id).catch(() => {});

  return reply.type('text/html').send(injectedHtml);
});

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function safeJsonForScript(obj: unknown): string {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/'/g, '\\u0027');
}

// ===========================================
// Routes
// ===========================================

// Public API v1
await fastify.register(apiV1Routes, { prefix: '/api/v1' });

// Article routes (rewrite, description)
await fastify.register(articleRoutes);

// Book routes (CRUD, thumbnails)
await fastify.register(bookRoutes, { prefix: '/books' });

// Weekly routes (list/detail/status/delete, replace-images)
await fastify.register(weeklyRoutes, { prefix: '/weekly' });

// System logs（audit_logs 讀取）
await fastify.register(logRoutes, { prefix: '/logs' });

// GET /me（allowed_users 判定）
await fastify.register(sessionRoutes);

// SSE 進度事件（取代 Supabase Realtime）
await fastify.register(eventRoutes);

// 公開 Storage 物件代理（/storage/v1/object/public/{weekly|books}/*；Supabase Storage 不對外）
await fastify.register(storageProxyRoutes);

// Health check
fastify.get('/health', async () => {
  return { status: 'ok', timestamp: new Date().toISOString() };
});

// Drive 認證模式（給 dashboard 顯示「SA 處理」或「需要 OAuth」用）
fastify.get('/drive/status', { preHandler: [requireAuth] }, async () => {
  return {
    service_account: isServiceAccountConfigured(),
  };
});

// Track last AI activity (used by session-streamer idle timeout)
export function updateAiActivity(): void {
  // no-op: auto-logout removed, kept for session-streamer compatibility
}

// Claude Code auth status check
fastify.get('/claude/status', {
  preHandler: [requireAuth],
}, async (_request, reply) => {
  const { execFile } = await import('child_process');
  const { promisify } = await import('util');
  const execFileAsync = promisify(execFile);

  try {
    const { stdout } = await execFileAsync('claude', ['auth', 'status'], { timeout: 10000 });
    const authInfo = JSON.parse(stdout);
    return {
      authenticated: authInfo.loggedIn === true,
      message: authInfo.loggedIn ? 'Claude Code 已登入' : 'Claude Code 尚未登入',
      email: authInfo.email || undefined,
    };
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    return reply.status(200).send({ authenticated: false, message: 'Claude Code 尚未登入', detail: msg });
  }
});

// Test Google Drive access（走 Service Account）
fastify.post<{
  Body: { folder_url: string };
}>('/test-drive', {
  preHandler: [requireAuth],
  schema: {
    body: {
      type: 'object',
      required: ['folder_url'],
      properties: {
        folder_url: { type: 'string' },
      },
    },
  },
}, async (request, reply) => {
  const { folder_url } = request.body;

  if (!folder_url) {
    return reply.status(400).send({
      error: 'MISSING_PARAMS',
      message: 'folder_url is required',
    });
  }

  const folderId = extractFolderId(folder_url);
  if (!folderId) {
    return reply.status(400).send({
      error: 'INVALID_FOLDER_URL',
      message: 'Invalid Google Drive folder URL',
    });
  }

  if (!isServiceAccountConfigured()) {
    return reply.status(400).send({
      error: 'NO_DRIVE_AUTH',
      message: 'Google Drive Service Account 未設定',
    });
  }

  let driveToken: string | null;
  try {
    driveToken = await getServiceAccessToken();
  } catch (error) {
    return reply.status(500).send({
      error: 'SA_TOKEN_ERROR',
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (!driveToken) {
    return reply.status(400).send({
      error: 'NO_DRIVE_AUTH',
      message: 'Google Drive Service Account 未設定',
    });
  }

  try {
    const files = await listImagesRecursive(driveToken, folderId);
    return {
      folder_id: folderId,
      total: files.length,
      files,
      auth: 'service_account',
    };
  } catch (error) {
    return reply.status(400).send({
      error: 'DRIVE_ERROR',
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

// Import endpoint
fastify.post<{
  Body: {
    doc_url: string;
    weekly_id?: number;
    user_email?: string;
    drive_folder_url: string;
  };
}>('/import', {
  preHandler: [requireAuth],
  config: { rateLimit: { max: 5, timeWindow: '1 hour' } },
  schema: {
    body: {
      type: 'object',
      required: ['doc_url', 'drive_folder_url'],
      properties: {
        doc_url: { type: 'string' },
        weekly_id: { type: 'integer' },
        user_email: { type: 'string' },
        drive_folder_url: { type: 'string' },
      },
    },
  },
}, async (request, reply) => {
  const { doc_url, weekly_id, drive_folder_url } = request.body;
  // audit 身分只信任已驗證的登入者（body 的 user_email 保留於 schema 以相容舊 client，但忽略）
  const user_email = ((request as any).user?.email as string | undefined) ?? undefined;

  const saConfigured = isServiceAccountConfigured();
  console.log(`[Import] weekly_id=${weekly_id}, drive_folder_url=YES, sa=${saConfigured ? 'YES' : 'NO'}`);

  if (!doc_url) {
    return reply.status(400).send({
      error: 'MISSING_DOC_URL',
      message: 'doc_url is required',
    });
  }

  if (!drive_folder_url || !/\/folders\/([a-zA-Z0-9_-]+)/.test(drive_folder_url)) {
    return reply.status(400).send({
      error: 'INVALID_DRIVE_FOLDER_URL',
      message: '請提供有效的 Google Drive 資料夾 URL',
    });
  }

  // Drive 讀取走 Service Account
  if (!saConfigured) {
    return reply.status(400).send({
      error: 'NO_DRIVE_AUTH',
      message: 'Google Drive Service Account 未設定',
    });
  }

  const docIdMatch = doc_url.match(/\/document\/d\/([a-zA-Z0-9_-]+)/);
  if (!docIdMatch) {
    return reply.status(400).send({
      error: 'INVALID_DOC_URL',
      message: 'Invalid Google Docs URL',
    });
  }

  const docId = docIdMatch[1];

  const exportUrl = buildExportUrl(docId);
  try {
    const checkResponse = await fetch(exportUrl, { method: 'HEAD' });
    if (!checkResponse.ok) {
      const errorMap: Record<number, { error: string; message: string }> = {
        401: { error: 'DOC_UNAUTHORIZED', message: '無法存取文件，請確認文件已設為「知道連結的人都可以檢視」' },
        403: { error: 'DOC_FORBIDDEN', message: '無法存取文件，請確認文件已設為「知道連結的人都可以檢視」' },
        404: { error: 'DOC_NOT_FOUND', message: '找不到文件，請確認 URL 正確' },
      };
      const err = errorMap[checkResponse.status] || {
        error: 'DOC_ACCESS_ERROR',
        message: `無法存取文件: ${checkResponse.status} ${checkResponse.statusText}`,
      };
      return reply.status(400).send(err);
    }
  } catch (error) {
    return reply.status(500).send({
      error: 'DOC_FETCH_ERROR',
      message: '無法連接 Google Docs，請稍後再試',
    });
  }

  reply.status(202).send({
    success: true,
    message: 'Import started',
    weekly_id: weekly_id,
  });

  runImportWorker(
    {
      docId,
      weeklyId: weekly_id,
      userEmail: user_email,
      driveFolderUrl: drive_folder_url,
    },
    (step, progress, error) => {
      if (error) {
        console.error(`[${step}] Error: ${error}`);
      } else {
        console.log(`[${step}] ${progress || 'done'}`);
      }
    }
  ).catch((err) => {
    console.error('Import failed:', err);
  });
});

// ===========================================
// Start server
// ===========================================

const start = async () => {
  try {
    const port = parseInt(process.env.PORT || '3001', 10);
    await fastify.listen({ port, host: '0.0.0.0' });
    console.log(`Worker server running on http://localhost:${port}`);
  } catch (err) {
    fastify.log.error(err);
    process.exit(1);
  }
};

start();
