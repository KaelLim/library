# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

慈濟週報管理系統 - 自動化將 Google Docs 週報匯入 Supabase 資料庫，使用 Claude AI 進行內容解析與改寫、生成 TTS 語音，並以自架 flipbook 閱讀器提供電子書（已不再使用 FlipHTML5）。

## Architecture

```
library/
├── worker/              # Fastify API (TypeScript) + 匯入 pipeline
│   └── .claude/skills/  # AI system prompts（parse-weekly、rewrite-for-digital、generate-description），由 skill-loader.ts 讀取
├── dashboard/           # Lit Web Components + Vite
├── books/               # PDF flipbook 閱讀器（PDF.js + vendored StPageFlip），見 books/CLAUDE.md
├── supabase-docker/     # upstream Supabase self-hosting（master 原樣，Envoy gateway、PG17）；不要改裡面的檔案
├── deploy/              # Caddyfile、supabase.override{,.mac}.yml（Supabase 唯一客製）、README.md 部署手冊
├── db/                  # App schema（schema/*.sql，以 db/apply.sh 套用）+ legacy 舊 SQL
├── docker-compose.yml   # Library stack（project `library`：worker、dashboard、caddy），設定見根 .env.example
└── database.md          # DB schema 摘要（權威在 db/schema/）
```

- 兩個獨立 compose project：`supabase-docker/`（project `supabase`）與 repo 根（project `library`）；library 以 external network 加入 `supabase_default`，經 `http://api-gw:8000` 存取 Supabase
- `worker/src/server.ts` — Fastify 入口；註冊 `/api/v1`（對外公開 API，`routes/api-v1.ts`，tzuchi-weekly 前端使用）、`/books`、`/weekly`、articles 路由，以及 `/books/r/*` 閱讀器
- `worker/src/worker.ts` — `runImportWorker()`，整條週報匯入 pipeline（見下方 Import Pipeline）
- `/books/r/<uuid>` 由 worker 渲染 `books/` 的模板（docker-compose 把 `./books` 唯讀掛到 `/app/books`，`BOOKS_DIR`）；`/books/r/ext?src=` 為外部 PDF 閱讀（`ALLOWED_PDF_HOSTS` 白名單）

### 對外路由（Caddy，`deploy/Caddyfile`）

對外唯一入口是 library 的 Caddy（只聽 :443 HTTPS，前面是 Cloudflare 橘雲 + SSL Full；不聽 :80、不轉址；只接受 Cloudflare IP；唯一網域 `https://tcweekly.tzuchi-org.tw`，其他 Host／IP 直連 TLS 握手失敗）。**Supabase 只在內網**：host port 只綁 `127.0.0.1`，
Caddy 只放行 Google 登入與 session 所需的 GoTrue 端點；資料讀寫、Storage、進度推送全部經 worker（service role + `requireAuth`）。

```
GET  /auth/v1/authorize、/auth/v1/user                       → api-gw:8000（GoTrue）
GET|POST /auth/v1/callback                                   → api-gw:8000
POST /auth/v1/token?grant_type=refresh_token|pkce（JSON body，query 必須完全相同）→ api-gw:8000
POST /auth/v1/logout                                         → api-gw:8000
GET|HEAD /storage/v1/object/public/(weekly|books)/*          → worker:3001（同路徑，worker 串流代理內部 Storage）
其他 /auth /rest /realtime /storage /graphql /functions /pg … → 404（PostgREST、Realtime、admin、Studio 皆不對外）
/worker/*            → worker:3001（去掉 /worker 前綴，300s timeout，flush 即時 → SSE /worker/events/*）
/api/v1*、/books/r*  → worker:3001（不去前綴）
/*                   → dashboard:8973
```

- Dashboard 只用 supabase-js 的 **auth**（Google OAuth implicit flow + refresh）；`supabase.from/rpc/storage/channel` 一律不可再用（Caddy 會 404），
  資料改呼叫 worker 端點（`/worker/me`、`/worker/weekly*`、`/worker/articles*`、`/worker/categories`、`/worker/books*`、`/worker/logs*`），見 worker routes
- 公開檔案 URL 形狀不變（DB、tzuchi-weekly、閱讀器都用 `/storage/v1/object/public/<bucket>/<path>`），由 worker `routes/storage-proxy.ts` 代理：
  只限 `weekly`/`books`、GET/HEAD、Range/206、串流；只有 books bucket 的 PDF 不帶 CSP（Chrome PDF viewer 才能顯示），其他帶 `sandbox` CSP

- Studio：`ssh -L 8000:127.0.0.1:8000 <vm>` 後開 `http://localhost:8000`（basic auth：`supabase-docker/.env` 的 `DASHBOARD_USERNAME`/`DASHBOARD_PASSWORD`）
- Supabase 內部 gateway 是 upstream 的 Envoy（service `api-gw`），不是 Kong；`supabase-docker/volumes/api/kong.yml` 只是 upstream 選配檔，沒有載入

## Commands

```bash
# Worker
cd worker && npm run dev          # Development (:3001)
cd worker && npm run build        # Build TypeScript (tsc，兼型別檢查)
cd worker && npm test             # Vitest（tests/**/*.test.ts）
cd worker && npx vitest run tests/services/edm-format.test.ts   # 單一測試檔
cd worker && npx vitest run -t "測試名稱"                        # 依名稱過濾
cd worker && npm run import <md檔> [期數] [email]               # CLI 直接跑匯入 pipeline

# Books 閱讀器
cd books && npm run build         # rollup → app.js（改 src/ 後必須 build）
cd books && npm run build:all     # 連同 lib/st-page-flip 一起 build
cd books && npm test              # Vitest
cd books && npm run typecheck
# 注意：books 的 `npm run dev` 用 python http.server :8000，會與 Supabase gateway（127.0.0.1:8000）搶 port

# Dashboard 沒有測試與 lint；`vite build` 不做型別檢查，需要時 `cd dashboard && npx tsc --noEmit`

# Dashboard
cd dashboard && npm run dev       # Development (:8973)
cd dashboard && npm run build     # Production build

# Supabase（upstream 原樣；客製由 supabase-docker/.env 的 COMPOSE_FILE 載入 ../deploy/supabase.override.yml）
cd supabase-docker && docker compose up -d     # 先起 Supabase
cd supabase-docker && docker compose logs -f   # View logs
./db/apply.sh                                  # 在 repo 根執行（不是 supabase-docker/）：套用 app schema/RLS/storage/seed（冪等，可重跑）

# Library stack（repo 根；需根 .env，見 .env.example）
docker compose up -d --build                   # worker + dashboard + caddy
```

部署、本機整套測試、備份、升級 Supabase：見 `deploy/README.md`。

## Core Services (worker/src/services/)

| Service | Purpose |
|---------|---------|
| `supabase.ts` | Database CRUD, file storage, audit logging |
| `ai-parser.ts` | Claude: markdown → JSON parsing |
| `ai-rewriter.ts` | Claude: 原稿 → 數位版 + description 生成 |
| `session-streamer.ts` | Claude 即時串流，經 `event-hub.ts` 推給 SSE（CLI 行程則廣播到 Supabase Realtime，由 server ingress 接回） |
| `tts.ts` | TTS 語音生成 (Qwen3-TTS Clone API, SSE 串流) |
| `image-code.ts` | 解析 Drive 高解析檔名 `{category}-{article}-{image}` 編號，驗證與文稿 base64 圖片一一對應 |
| `image-matcher.ts` | 依 `x-x-x` 編號下載 Drive 高解析圖，覆寫 Storage 中同 key 的低解析圖（不再用 Claude Vision） |
| `google-drive-auth.ts` | Drive Service Account（`GOOGLE_SERVICE_ACCOUNT_FILE` / `_JSON`）JWT 換 access token |
| `ai-timeout.ts` | AI 串流逾時策略（首 token 預算 vs 中途閒置） |
| `skill-loader.ts` | 讀 `worker/.claude/skills/<name>/SKILL.md` 當 system prompt |
| `edm-format.ts` / `weekly-detail.ts` | `/api/v1` 回傳格式（EDM `section{N}` 固定對應 category_id） |
| `book-upload.ts` | 電子書 PDF 壓縮、封面縮圖、上傳 Storage |
| `push-notification.ts` | FCM 推播（`/api/v1/push/send`） |
| `image-compressor.ts` | 圖片壓縮 (sharp) |
| `pdf-compressor.ts` | PDF 壓縮 (Ghostscript) |
| `google-docs.ts` | Google Docs export |
| `image-processor.ts` | Base64 圖片提取上傳 |

## Database Schema

權威 schema 在 `db/schema/*.sql`（`db/apply.sh` 套用；改 schema 時同步改這裡並加 `db/migrations/NNN_*.sql`），`database.md` 為摘要。

**授權模型**：RLS 讀寫皆需 `public.is_allowed_user()`（JWT email 在 `allowed_users` 且 `is_active`）；anon 對表零存取；公開資料只經 worker `/api/v1`（service key）。

**週報系統**
- `weekly` - 週報期數 (week_number PK, status: draft/published/archived)
- `articles` - 文稿 (platform: 'docs'/'digital', description 供 SEO)
- `category` - 8 個固定分類（AI 解析時必須使用既有 category_id 1-8，不可建立新分類）

**電子書系統**
- `books` - 電子書（PDF 存 Storage，turn_page: left/right）
- `books_category` - 分類

## Environment Variables

```bash
# worker/.env（只給本機 npm run dev；Docker 環境由根 docker-compose.yml 傳入）
SUPABASE_URL=http://localhost:8000        # upstream Envoy gateway（127.0.0.1）
SUPABASE_SERVICE_KEY=your-service-role-key
SUPABASE_PUBLIC_URL=http://localhost:8973      # 經 vite → worker 代理（:8000 直連 Envoy 也可，但 PDF 帶 sandbox CSP）
GOOGLE_SERVICE_ACCOUNT_FILE=./drive-service-account.json  # Drive 讀取（或 GOOGLE_SERVICE_ACCOUNT_JSON）
ALLOWED_PDF_HOSTS=tool.tzuchi-org.tw    # /books/r/ext 外部 PDF 白名單
TTS_API_URL=https://tcm1.tzuchi-org.tw  # TTS/ASR API

# dashboard/.env（只給 npm run dev）
VITE_SUPABASE_URL=                      # 留空 → 同源（dev：vite proxy /auth→:8000，/worker /api /storage /books/r→:3001；正式經 Caddy）
VITE_SUPABASE_ANON_KEY=your-anon-key    # 不要再設 VITE_WORKER_URL（預設 /worker 即正確）

# 根 .env（library stack，見 .env.example）
SUPABASE_PUBLIC_URL / ANON_KEY / SERVICE_ROLE_KEY（與 supabase-docker/.env 相同）/ CLAUDE_CODE_OAUTH_TOKEN
ALLOWED_ORIGINS / ALLOWED_PDF_HOSTS / PUBLISH_IP / HTTPS_PORT / SUPABASE_NETWORK（選填：SITE_ADDRESS / ORIGIN_ALLOW，只有本機整套測試才設 `localhost` / `private_ranges`）

# supabase-docker/.env（cp .env.example + sh utils/generate-keys.sh --update-env，再改）
COMPOSE_FILE=docker-compose.yml:../deploy/supabase.override.yml   # macOS 再加 :../deploy/supabase.override.mac.yml
SUPABASE_PUBLIC_URL / SITE_URL / ADDITIONAL_REDIRECT_URLS
API_EXTERNAL_URL=https://tcweekly.tzuchi-org.tw/auth/v1  # 必須含 /auth/v1；Google redirect = ${API_EXTERNAL_URL}/callback
GOOGLE_CLIENT_ID / GOOGLE_SECRET
```

## Key Patterns

- **ESM modules** - All imports use `.js` extension
- **Platform field** - Articles: 'docs' (原稿) / 'digital' (AI改寫版)
- **Fixed categories** - category_id 1-8 固定不變，AI 解析只能從中選擇，不可新增
- **turn_page** - Books: 'left' (中文右翻左) / 'right' (英文左翻右)
- **Audit logging** - All DB operations logged to `audit_logs`
- **Storage** - VM 用 upstream bind mount `supabase-docker/volumes/storage`（直接 tar 備份）；macOS 用 `deploy/supabase.override.mac.yml` 的 named volume（xattr 相容）。Buckets `weekly`、`books` 由 `db/schema/04_storage.sql` 建立

## Claude Agent SDK

**必須使用 Claude Agent SDK，不要使用 Anthropic SDK！**

```typescript
// ✅ 正確 - 使用 Claude Agent SDK（不需要 API key）
import { query } from '@anthropic-ai/claude-agent-sdk';

for await (const msg of query({
  prompt: 'Your prompt',
  options: { model: 'opus' },  // alias 自動跟著現行 Opus；worker 統一由 session-streamer 的 DEFAULT_MODEL 指定
})) {
  if (msg.type === 'result' && (msg as any).subtype === 'success') {
    console.log((msg as any).result);
  }
}

// ❌ 錯誤 - 不要使用 @anthropic-ai/sdk（需要 API key）
```

### Token-Level Streaming

```typescript
for await (const msg of query({
  prompt,
  options: {
    maxTurns: 1,
    includePartialMessages: true,  // 啟用 token-level streaming
  },
})) {
  if (msg.type === 'stream_event') {
    const event = (msg as any).event;
    if (event?.type === 'content_block_delta') {
      const text = event.delta?.text;
      if (text) process.stdout.write(text);
    }
  }
}
```

## 進度推送（SSE，取代瀏覽器端 Supabase Realtime）

`/realtime` 不對外。Worker 內部以 `services/event-hub.ts` 派送事件，dashboard 用 SSE 訂閱：

```
GET /worker/events/:kind/:key     （Authorization: Bearer <access_token>；requireAuth）
kind = import | audio（key 正整數）、book-upload | image-replace（key UUID）；topic = `${kind}:${key}`（與舊 channel 名相同）
串流：retry → event: ready → (replay) → live；`event` = 原 broadcast event（progress / session_output），`data` = 原 payload；每 15s `: ping`
重連帶 Last-Event-ID 補送；book-upload / image-replace 無 Last-Event-ID 時重送整個 buffer
```

```typescript
// worker 端發送（簽名不變）
broadcastImportProgress(weeklyId, update)   // → publishEvent(`import:${weeklyId}`, 'progress', update)
// dashboard 端（services/realtime.ts，fetch + ReadableStream 解析，EventSource 不能帶 header）
const sub = subscribeToImportProgress(weeklyId, onProgress, onSessionOutput);  // → EventSubscription { close(), ready }
```

- server 行程只在行程內派送；CLI（`npm run import`）仍走 Supabase Realtime broadcast，server 以獨立 client 經 api-gw 訂閱接回（內網；node:20 無全域 WebSocket，ingress client 必須帶 `realtime.transport = ws`）

## Import Pipeline

`ImportStep` 定義在 `worker/src/types/index.ts`；進度經 SSE（`/worker/events/import/:id`）推送，失敗時 `failedStep` 帶真正失敗的步驟。

1. `exporting_docs` - Google Docs → markdown
1.5. `validating_images` - （有 Drive 資料夾時）驗證 Drive 檔名編號與文稿圖片一一對應，不符即中止
2. `converting_images` - base64 → bucket URL（key 為 `x-x-x` 編號）
2.5. `replacing_images` - 依編號以 Drive 高解析圖覆寫（失敗則保留低解析繼續）
3. `uploading_original` - 原始 markdown 上傳
4. `ai_parsing` - Claude 解析 → JSON（透過 session-streamer 即時串流）
5. `uploading_clean` - 整理後 markdown 上傳
6. `importing_docs` - 匯入原稿 (platform='docs')
7. `ai_rewriting` - Claude 改寫 + 生成 description（透過 session-streamer 即時串流）
8. `importing_digital` - 匯入數位版 (platform='digital')
9. `generating_audio` - TTS 語音生成 + 上傳 MP3 到 Storage

## API URL 處理

- **`SUPABASE_URL`** (`http://api-gw:8000`) — Docker 內部用，Worker 存取 Supabase 服務（本機 dev 為 `http://localhost:8000`）
- **`SUPABASE_PUBLIC_URL`** — 對外公開 URL（正式 `https://tcweekly.tzuchi-org.tw`（唯一對外網域）；本機整套 `https://localhost:8443`（根 `.env` 設 `SITE_ADDRESS=localhost`、`ORIGIN_ALLOW=private_ranges`）；本機 dev `http://localhost:8973`（vite 把 `/storage` 轉給 worker 代理；`:8000` 直連本機 Envoy 也可，但 PDF 帶 sandbox CSP））
- API 回傳的 URL（mp3_url、pdf_path、thumbnail_url、reader_url）必須用 `SUPABASE_PUBLIC_URL`，不可用內部 `SUPABASE_URL`；形狀仍是 `/storage/v1/object/public/<bucket>/<path>`，對外由 worker 代理
- 資料庫存相對路徑，API 層用 `toPublicUrl()` 組裝完整 URL
- **授權模型**：worker 用 service role（繞過 RLS），所以 **`/worker/*` 的每個非公開路由都必須 `preHandler: [requireAuth]`**（Bearer Supabase access token → `auth.getUser` + `allowed_users.is_active`；role 目前不強制）。
  Caddy 只做去前綴，不檢查 apikey。公開的只有 `/health`、`/api/v1/*`（push/send、push/logs、POST books 除外）、`/books/r/*`、`/storage/v1/object/public/*`。Dashboard 用 `fetchWorker()` 會自動帶 Bearer
- RLS（`is_allowed_user()`）仍保留作為縱深防禦，但瀏覽器已無路徑直達 PostgREST

## Production Deployment Notes

- Supabase 所有 host port 只綁 `127.0.0.1`（`deploy/supabase.override.yml`）；對外唯一入口是 library Caddy（只聽 :443，Cloudflare 橘雲 + SSL Full，自簽憑證 `tls internal`；只接受 Cloudflare IP），只放行 GoTrue 登入白名單
- 唯一對外網域 `tcweekly.tzuchi-org.tw`（Google redirect URI `https://tcweekly.tzuchi-org.tw/auth/v1/callback`；`librarypj` 已不使用）；外部消費者 tzuchi-weekly 的 `API_BASE_URL` 與 CSP 須由 librarypj 改為 tcweekly；EDM 只能用 `/api/v1/weekly/latest/edm`（`/rest/v1/rpc/*` 已不對外）
- `supabase-docker/` 保持 upstream 原樣（`diff -rq` 對 upstream 零差異），客製只放 `deploy/`
- 完整部署 / 更新 / 備份 / 升級步驟見 `deploy/README.md`；日常更新：

```bash
git pull
docker compose up -d --build          # repo 根：重建 worker / dashboard
docker compose restart caddy          # 若 deploy/Caddyfile 有變更（單檔 bind mount，git pull 換 inode 後 reload 讀不到新檔）
db/apply.sh                           # 若 db/schema 有變更
```

### Dashboard Push Notification 路由
- Dashboard 的 `sendPushNotification` 使用 `/api/v1/push/send`、`/api/v1/push/logs`（公開路由前綴，不走 `/worker/*`），一樣帶 Bearer
- 這兩個端點掛 `requireAuth`（驗 Supabase access token + `allowed_users`），與 `/worker/*` 相同

## Dashboard Pages

- `/login` - Google OAuth
- `/` - 週報列表
- `/weekly/:id` - 週報詳情（編輯文稿、試聽語音）
- `/weekly/:id/article/:articleId` - 單篇文稿編輯
- `/weekly/:id/import` - 匯入進度
- `/books` - 電子書管理
- `/push` - 推播管理（自訂推播 + 歷史紀錄）
- `/logs` - 系統日誌
- `/test-drive` - 測試頁
