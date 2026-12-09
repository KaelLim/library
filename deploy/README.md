# 部署手冊（Supabase upstream + Library stack）

## 架構

```
Cloudflare（橘雲，SSL Full）──► library-caddy :443 ──┬─► api-gw:8000（Supabase Envoy）：只放行 Google 登入 + session 的 GoTrue 端點
                     （repo 根 docker-compose） │      GET /auth/v1/{authorize,user}、GET|POST /auth/v1/callback、
                                                │      POST /auth/v1/token?grant_type={refresh_token,pkce}、POST /auth/v1/logout
                                                ├─► worker:3001：/worker/*（去前綴，含 SSE /worker/events/*）、/api/v1*、/books/r*、
                                                │      GET|HEAD /storage/v1/object/public/{weekly,books}/*（worker 串流代理 → api-gw → Storage）
                                                └─► dashboard:8973（其他）
其他 /rest、/realtime、/storage/*、/auth/*、/graphql、/functions、/pg… → Caddy 直接 404
（只聽 443、只收 tcweekly.tzuchi-org.tw、只接受 Cloudflare IP；細節見 §2.7）

worker ──(docker network, service role)──► api-gw:8000 ──► PostgREST / Storage / Realtime / GoTrue
```

**Supabase 只在內網**：PostgREST、Realtime、Storage API、Studio 都不對外；host port 只綁 `127.0.0.1`。
Dashboard 只用 supabase-js 的 auth；資料讀寫、Storage 清理、匯入/語音/上傳進度（SSE）全部經 worker。

- **兩個獨立 compose project**
  - `supabase-docker/`（project `supabase`）：Supabase 官方 self-hosting `docker/` 目錄**原樣**（upstream `supabase/supabase@95dd618`，PG 17、Envoy gateway）。**不要改裡面任何檔案**。
  - repo 根 `docker-compose.yml`（project `library`）：`weekly-worker`、`weekly-dashboard`、`library-caddy`，以 external network 加入 `supabase_default`。
- **Supabase 的客製只有** `deploy/supabase.override.yml`（Google OAuth、Storage 1GB 上限、所有 host port 只綁 `127.0.0.1`），由 `supabase-docker/.env` 的 `COMPOSE_FILE` 載入（需 Docker Compose ≥ 2.24）。macOS 另加 `deploy/supabase.override.mac.yml`（storage 改 named volume）。
- **App schema** 在 `db/`，以 `db/apply.sh` 套用（冪等）。見 `db/README.md`。
- 授權：Caddy 只做路由與白名單；`/worker/*`（含 SSE）由 worker `requireAuth`（Bearer Supabase access token → GoTrue 驗證 + `allowed_users.is_active`）授權。
  worker 以 service role 存取 Supabase（繞過 RLS），所以**每個非公開 worker 端點都必須掛 `requireAuth`**。RLS（`public.is_allowed_user()`、anon 對表零存取）保留為縱深防禦。
- 公開檔案 URL 形狀不變：`<SUPABASE_PUBLIC_URL>/storage/v1/object/public/<bucket>/<path>`（DB 內容、tzuchi-weekly、閱讀器都用這個），
  由 worker 代理（只限 `weekly`/`books`、GET/HEAD、Range/206、串流、不加長快取；PDF 不帶 CSP，其餘帶 `sandbox` CSP）。

---

## 1. 本機開發（macOS Docker Desktop）

### 1.1 一次性準備

> 舊的 `weekly` project 與 PG15 資料：PG17 無法直接讀舊 `volumes/db/data`（PG_VERSION 15）。
> 先停舊 stack（`cd supabase-docker && docker compose -p weekly down`，**不加 `-v`**），再把舊資料改名保留
> （例如搬到 repo 外 `~/library-pg15-bak`）。本機改用 project 名 `library-supabase`，避免與舊 `supabase_*` volume 混用。

```bash
cd supabase-docker
cp .env.example .env
sh utils/generate-keys.sh --update-env     # 產生 JWT_SECRET / ANON_KEY / SERVICE_ROLE_KEY / 各密碼
```

編輯 `supabase-docker/.env`：

```dotenv
COMPOSE_FILE=docker-compose.yml:../deploy/supabase.override.yml:../deploy/supabase.override.mac.yml
COMPOSE_PROJECT_NAME=library-supabase
SUPABASE_PUBLIC_URL=http://localhost:8000
API_EXTERNAL_URL=http://localhost:8000/auth/v1
SITE_URL=http://localhost:8973
ADDITIONAL_REDIRECT_URLS=http://localhost:8973,https://localhost:8443
ENABLE_EMAIL_SIGNUP=false
ENABLE_PHONE_SIGNUP=false
ENABLE_ANONYMOUS_USERS=false
GOOGLE_ENABLED=true
GOOGLE_CLIENT_ID=...
GOOGLE_SECRET=...
```

- **不要**跑 `utils/add-new-auth-keys.sh --update-env`（維持 legacy HS256 key；`JWT_KEYS`/`JWT_JWKS` 留空）。
- Google Cloud Console 的 OAuth client 加 redirect URI：`http://localhost:8000/auth/v1/callback`。

```bash
docker compose up -d                       # 等全部 healthy：docker compose ps
cd .. && db/apply.sh
docker exec -i supabase-db psql -U postgres -c \
  "insert into public.allowed_users (email, role) values ('<你的 email>', 'admin');"
```

Studio：`http://localhost:8000`（basic auth：`.env` 的 `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD`）。

### 1.2 日常開發（npm run dev）

| 檔案 | 設定 |
|---|---|
| `worker/.env` | `SUPABASE_URL=http://localhost:8000`、`SUPABASE_SERVICE_KEY`=新 `SERVICE_ROLE_KEY`、`SUPABASE_PUBLIC_URL=http://localhost:8973`（經 vite → worker 代理；設 `http://localhost:8000` 也可，但那是直連 Envoy，PDF 會帶 sandbox CSP） |
| `dashboard/.env` | `VITE_SUPABASE_URL=`（留空 → 同源）、`VITE_SUPABASE_ANON_KEY`=新 `ANON_KEY`；刪掉舊的 `VITE_WORKER_URL` |

`dashboard/vite.config.ts` 的 dev proxy 與正式 Caddy 同形：`/auth` → `:8000`（GoTrue）；`/worker`（去前綴）、`/api`、`/storage`、`/books/r` → `:3001`（worker）。
不再 proxy `/rest`、`/realtime`——dashboard 程式碼裡也不可再出現 `supabase.from/rpc/storage/channel`。

```bash
cd worker && npm run dev        # :3001
cd dashboard && npm run dev     # http://localhost:8973
```

閱讀器在此模式開 `http://localhost:8973/books/r/<uuid>`（vite 轉 worker；PDF 經 worker 代理）。
`books` 的 `npm run dev` 會與 Supabase gateway 搶 `127.0.0.1:8000`。

### 1.3 整套同源測試（含閱讀器、tzuchi-weekly 本機）

```bash
cp .env.example .env            # repo 根
```

根 `.env`：`SUPABASE_PUBLIC_URL=https://localhost:8443`、`ANON_KEY` / `SERVICE_ROLE_KEY`（同 `supabase-docker/.env`）、
`PUBLISH_IP=127.0.0.1`、`HTTPS_PORT=8443`、`SUPABASE_NETWORK=library-supabase_default`、
`SITE_ADDRESS=localhost`、`ORIGIN_ALLOW=private_ranges`（本機連線不是 Cloudflare IP，不設會被 abort；`HTTP_PORT` 已不存在，Caddy 不聽 80）。
Caddy 用自簽憑證，瀏覽器需接受警告（或信任 Caddy 本機 CA）。Google 登入仍需 1.1 的 `:8000` callback；若要讓 `https://localhost:8443` 也能登入，
`supabase-docker/.env` 改 `API_EXTERNAL_URL=https://localhost:8443/auth/v1`、`SITE_URL=https://localhost:8443`，Google Console 加 `https://localhost:8443/auth/v1/callback`。
確認 `worker/firebase-service-account.json`、`worker/drive-service-account.json` 已存在（不存在時 Docker 會在 host 建出同名資料夾）。

```bash
docker compose up -d --build    # → https://localhost:8443
```

此時不要同時跑 `npm run dev` 的 worker（兩個 worker 會各自處理匯入）。

tzuchi-weekly 本機：`.env.development` 的 `API_BASE_URL` 與 `next.config.mjs` CSP 中的 `http://localhost:8000` 改為 `https://localhost:8443`（Node 需信任自簽憑證，或設 `NODE_TLS_REJECT_UNAUTHORIZED=0` 僅限本機）
（圖片/MP3/PDF 改由 `:8443/storage/v1/object/public/*` → worker 代理提供）。

`batch-import.mjs` 預設 `BASE_URL=http://localhost:8080`（舊值，Caddy 已不聽 HTTP；需自行改為 `https://localhost:8443`）。注意 `/worker/import` 需要 dashboard 使用者的 Bearer access token，腳本目前沒帶 `Authorization`，使用前需自行補上。

---

## 2. VM 部署（GCE，Rocky Linux，Docker Compose ≥ 2.24）

### 2.0 防火牆

GCE firewall 只開：tcp:22（管理 IP / IAP）、tcp:443（理想上限 Cloudflare IP 段）。80 不需要，可關閉。
刪掉任何 80 / 8000 / 8443 / 5432 / 6543 / 4000 規則。Docker 發佈的 port 會繞過 firewalld，不能只靠 VM 內防火牆。

### 2.1 停舊服務（破壞性，先確認）

舊的 host-network Caddy / nginx（佔 :80/:443）、舊 `weekly` project（`docker compose -p weekly down -v`）、舊 `supabase-docker/volumes/db/data` 與 `volumes/storage`。

### 2.2 Supabase

```bash
git pull
diff -rq <upstream docker/ 目錄> supabase-docker -x .env -x data -x storage   # 確認零修改
cd supabase-docker
cp .env.example .env && sh utils/generate-keys.sh --update-env && chmod 600 .env
```

`supabase-docker/.env`（**不設** `COMPOSE_PROJECT_NAME`，用預設 `supabase`）：

```dotenv
COMPOSE_FILE=docker-compose.yml:../deploy/supabase.override.yml
SUPABASE_PUBLIC_URL=https://tcweekly.tzuchi-org.tw
API_EXTERNAL_URL=https://tcweekly.tzuchi-org.tw/auth/v1     # 必須含 /auth/v1；GoTrue 的 Google redirect = ${API_EXTERNAL_URL}/callback
SITE_URL=https://tcweekly.tzuchi-org.tw
ADDITIONAL_REDIRECT_URLS=https://tcweekly.tzuchi-org.tw   # dashboard redirectTo = window.location.origin
ENABLE_EMAIL_SIGNUP=false
ENABLE_PHONE_SIGNUP=false
ENABLE_ANONYMOUS_USERS=false
DISABLE_SIGNUP=false          # Google 首次登入要建帳號；閘門是 allowed_users + RLS
GOOGLE_ENABLED=true
GOOGLE_CLIENT_ID=...
GOOGLE_SECRET=...
```

```bash
docker compose pull && docker compose up -d
docker compose ps                                   # 全部 healthy
```

**必做：確認內網化真的生效**（fail-open：`COMPOSE_FILE` 漏設、被 `sh run.sh config add/remove` 改掉、或手動 `-f docker-compose.yml`，
upstream 預設就會把 Envoy（含 Studio、`/pg`、`/rest`、`/realtime`、`/storage`）與 Supavisor（Postgres）發佈到 `0.0.0.0`，
等於整個 Supabase 對外——這正是本架構要避免的）：

```bash
grep '^COMPOSE_FILE=' .env                          # 必須含 ../deploy/supabase.override.yml
docker compose ps --format '{{.Name}}\t{{.Ports}}' | grep -E '0\.0\.0\.0|:::' && echo '!! 有 port 綁到非 loopback，立即 down 並修正 .env' || echo OK
ss -ltn | grep -E ':(8000|5432|6543)\b'              # Local Address 只能是 127.0.0.1
```

雲端防火牆（2.0）是第二層防線，兩者都要有。之後每次在 `supabase-docker/` 執行 `up` 或 `run.sh config` 後都重跑這三行。

### 2.3 App schema

```bash
cd .. && db/apply.sh
docker exec -i supabase-db psql -U postgres -c \
  "insert into public.allowed_users (email, role) values ('<admin email>', 'admin');"
docker exec -i supabase-db psql -U postgres -c \
  "select id, public from storage.buckets; select count(*) from public.category;"   # weekly/books = t；8
```

### 2.4 Library stack

```bash
cp .env.example .env && chmod 600 .env
```

根 `.env`：`SUPABASE_PUBLIC_URL=https://tcweekly.tzuchi-org.tw`、`ANON_KEY` / `SERVICE_ROLE_KEY`（同 supabase `.env`）、
`CLAUDE_CODE_OAUTH_TOKEN`、`ALLOWED_ORIGINS`、`ALLOWED_PDF_HOSTS`、`SUPABASE_NETWORK=supabase_default`、
`PUBLISH_IP=0.0.0.0`、`HTTPS_PORT=443`（`SITE_ADDRESS` / `ORIGIN_ALLOW` 不要設，用預設）。
放好 `worker/drive-service-account.json`、`worker/firebase-service-account.json`（`chmod 600`）——**一定要在 `docker compose up` 之前**，
否則 Docker 會在該路徑建出同名「目錄」，之後要先 `rm -r` 那個目錄再放檔案。

> Claude 登入狀態改存在 named volume `library_claude-credentials`（掛到 `/root/.claude`），**不會沿用**舊的
> `supabase-docker/volumes/claude-credentials/` bind mount。新環境要設 `CLAUDE_CODE_OAUTH_TOKEN` 或重新 `claude auth login`；
> 要沿用舊登入可在 worker 起來後 `docker cp supabase-docker/volumes/claude-credentials/. weekly-worker:/root/.claude/`。

```bash
docker compose up -d --build
docker compose ps                                   # worker healthy、caddy running
docker exec library-caddy wget -qO- http://worker:3001/health   # VM 上的內部檢查（從 VM 本機連 Caddy 不是 Cloudflare IP，會被 abort）
docker exec -it weekly-worker claude auth login     # 只有沒設 CLAUDE_CODE_OAUTH_TOKEN 時；dashboard /claude/status 確認
```

### 2.5 Google 與 Cloudflare

- Google Cloud Console → OAuth client → Authorized redirect URIs：`https://tcweekly.tzuchi-org.tw/auth/v1/callback`（`= ${API_EXTERNAL_URL}/callback`）。
  Authorized JavaScript origins 不需要（implicit flow 由 GoTrue 302 導回）。舊的 librarypj callback 可刪除。
- Cloudflare：`tcweekly` A 記錄 → VM（橘雲）、SSL 模式 **Full**（非 strict、非 Flexible；對應 Caddy 自簽憑證，升級 Full (strict) 見 §7）。
  **不再需要 WebSockets**（進度改 SSE，一般 HTTP 長連線）；不要對 `/worker/events/*` 開 Rocket Loader、快取規則或 Response Buffering。

### 2.6 Smoke test（從外部，經 Cloudflare）

DNS 生效後從外部（非 VM）執行；Caddy 只收 Cloudflare IP，不能用 VM IP / HTTP 直連，VM 上 `curl --resolve ...127.0.0.1` 也會被 abort。

```bash
D=https://tcweekly.tzuchi-org.tw
code() { curl -s -o /dev/null -w "%{http_code}  $*\n" "$@"; }
```

**應被擋（404，除非另註）**——Supabase 不對外：

```bash
code $D/rest/v1/weekly -H "apikey: <ANON_KEY>"
code -X POST $D/rest/v1/rpc/get_latest_weekly_for_edm -H "apikey: <ANON_KEY>"
code "$D/realtime/v1/websocket?apikey=<ANON_KEY>&vsn=1.0.0"
code $D/storage/v1/object/list/weekly
code -X POST $D/storage/v1/object/sign/weekly/x.png
code $D/storage/v1/object/public/other/x
code -X PUT $D/storage/v1/object/public/weekly/x.png
code -X PUT $D/auth/v1/user
code $D/auth/v1/settings
code -X POST "$D/auth/v1/token?grant_type=password" -H 'Content-Type: application/json' -d '{}'
code -X POST "$D/auth/v1/token?grant_type=refresh_token&grant_type=password" -H 'Content-Type: application/json' -d '{}'
code -X POST $D/auth/v1/signup -H 'Content-Type: application/json' -d '{}'
code $D/auth/v1/admin/users
code $D/pg/ ; code $D/functions/v1/ ; code $D/graphql/v1
code --path-as-is "$D/x/%2e%2e/pg"                               # 400
code $D/worker/books ; code $D/worker/drive/status ; code $D/worker/me    # 401（未帶 Bearer）
code $D/worker/events/import/1                                          # 401
nc -zv -w3 <VM IP> 80 ; nc -zv -w3 <VM IP> 8000 ; nc -zv -w3 <VM IP> 5432 ; nc -zv -w3 <VM IP> 6543   # 連不上（443 若限 Cloudflare IP 段，直連也應不通）
```

**應成功**：

```bash
code "$D/auth/v1/authorize?provider=google&redirect_to=$D"       # 302 → accounts.google.com
code $D/worker/health ; code $D/api/v1/weekly ; code $D/api/v1/weekly/latest/edm ; code $D/api/v1/docs/
P=$D/storage/v1/object/public/books/<某本 pdf_path>                 # 從 /api/v1 回傳的 pdf_url 取
curl -sI $P | grep -iE '^(HTTP|content-type|content-security|accept-ranges)'   # 200、application/pdf、無 CSP、accept-ranges: bytes
curl -s -o /dev/null -w '%{http_code}\n' -H 'Range: bytes=0-1023' $P            # 206
curl -sI $D/storage/v1/object/public/weekly/<某張圖> | grep -i content-security   # 帶 ...; sandbox
curl -sI $D/storage/v1/object/public/weekly/articles/<期>/mp3/<id>.mp3            # HEAD 200（dashboard 試聽前會 HEAD）
# SSE：從 dashboard 的 sessionStorage 取 access_token
curl -sN -H "Authorization: Bearer <access_token>" $D/worker/events/import/<期數>   # 立刻看到 event: ready，之後每 15s 一行 `: ping`
```

瀏覽器：`/` → Google 登入（非 allowed_users 帳號被擋在 dashboard 外）、週報列表/詳情/文稿編輯儲存、狀態切換、匯入一期（進度條與 Claude 串流即時更新）、
試聽/生成語音、電子書列表與分類計數、上傳一本書（進度）、`/books/r/<uuid>` 翻頁（PDF 206）、dashboard「開啟 PDF」（Chrome 能顯示）、
系統日誌、刪除一期週報後 Storage 檔案確實消失、`/push` 推播。DevTools Network 應**沒有**任何 `/rest/v1`、`/realtime/v1`、`/storage/v1/object/(list|sign)` 請求。

### 2.7 網域與連線限制

- 唯一對外網域 `https://tcweekly.tzuchi-org.tw`；`librarypj.tzuchi-org.tw` 不再由本部署使用。
- Caddy 只聽 443（HTTPS）。80 不發佈、也不轉址（全域 `auto_https disable_redirects`）；其他 Host 或直接用 IP 連，TLS 握手失敗。
- TLS 為 Caddy 自簽憑證（`tls internal`），Cloudflare 橘雲 + SSL 模式 **Full**。
- 只接受 Cloudflare IP 段的連線（`ORIGIN_ALLOW`，預設即 CF IP 段，其他 abort）。本機整套測試見 §1.3。
- 在 VM 上做檢查：`docker exec library-caddy wget -qO- http://worker:3001/health`（容器內部直連 worker），或暫時在根 `.env` 設 `ORIGIN_ALLOW=` 放寬並 `docker compose up -d`，測完務必還原。
- 外部消費者：tzuchi-weekly 的 `API_BASE_URL` 與 CSP 必須由 `https://librarypj.tzuchi-org.tw` 改為 `https://tcweekly.tzuchi-org.tw`；
  **EDM 改用 `GET https://tcweekly.tzuchi-org.tw/api/v1/weekly/latest/edm`**（公開、不需 key、扁平 JSON），舊的 `/rest/v1/rpc/get_latest_weekly_for_edm` + anon key 已不再對外。
- DB 內存相對路徑，API 用 `SUPABASE_PUBLIC_URL` 組絕對 URL；文稿 `content` 若內嵌舊 librarypj 絕對 URL 的圖片，需另行處理（本部署不再提供該網域）。

---

## 3. 日常更新

```bash
git pull
docker compose up -d --build        # repo 根：重建 worker / dashboard
docker compose restart caddy        # deploy/Caddyfile 有變更時（單檔 bind mount：git pull 換 inode，caddy reload 讀不到新檔）
db/apply.sh                         # db/schema 有變更時（冪等）
```

`deploy/supabase.override.yml` 或 `supabase-docker/.env` 有變更時：`cd supabase-docker && docker compose up -d`。

## 4. Studio 存取

Studio、`/pg`（postgres-meta）、`/functions`、`/graphql`、auth admin API 都**不對外**。透過 SSH tunnel：

```bash
ssh -L 8000:127.0.0.1:8000 <vm>     # GCE：gcloud compute ssh <vm> -- -L 8000:127.0.0.1:8000
# 瀏覽器開 http://localhost:8000（basic auth：DASHBOARD_USERNAME / DASHBOARD_PASSWORD）
```

DB 直連同理：`ssh -L 5432:127.0.0.1:5432 <vm>`（經 supavisor；使用者名稱格式見 upstream 文件 `postgres.<POOLER_TENANT_ID>`）。

## 5. 備份

```bash
mkdir -p backups                                                   # backups/ 已被 .gitignore
docker exec supabase-db pg_dump -U postgres -Fc postgres > backups/db-$(date +%F).dump
sudo tar czf backups/storage-$(date +%F).tgz -C supabase-docker/volumes storage
```

建議 cron（每日 03:00，保留 14 天）：

```cron
0 3 * * * cd /path/to/library && docker exec supabase-db pg_dump -U postgres -Fc postgres > backups/db-$(date +\%F).dump && tar czf backups/storage-$(date +\%F).tgz -C supabase-docker/volumes storage && find backups -mtime +14 -delete
```

（storage 檔案屬容器內使用者，root crontab 執行 tar 較單純。）

還原：dump 含 Supabase 內部 schema（auth、storage…），整庫 `pg_restore --clean` 會與 Supabase 自有物件衝突。務必先在拋棄式環境演練；一般做法是全新 stack 起好、`db/apply.sh` 後，只還原資料（例如 `pg_restore --data-only -n public -n auth -n storage`），storage 檔案解回 `supabase-docker/volumes/storage`。

macOS 本機 storage 在 named volume `library-supabase_storage-data`：`docker run --rm -v library-supabase_storage-data:/s -v "$PWD/backups":/b alpine tar czf /b/storage-$(date +%F).tgz -C /s .`

## 6. 升級 Supabase

`supabase-docker/` 是 upstream 原樣，升級就是換成新版 upstream 檔案：

```bash
cd supabase-docker
sh update.sh --dry-run --from 95dd618e9582b26c5abc7a5899826beb7260520b   # 沒有 .supabase-version 時需 --from（目前基準）
sh update.sh --from 95dd618e9582b26c5abc7a5899826beb7260520b             # 3-way merge；不動 .env 與資料目錄，新 key 會追加到 .env
```

或手動：把新版 upstream `docker/` 用 `rsync -a`（**不加 `--delete`**）覆蓋進 `supabase-docker/`，再 `diff -rq` 確認除 `.env`、資料目錄外零差異。之後：

1. `docker compose config` 確認 `deploy/supabase.override.yml` 仍能合併（service 名稱 `auth`、`storage`、`api-gw`、`supavisor` 若改名要跟著改 override）。
2. `docker compose pull && docker compose up -d`，然後 `cd .. && db/apply.sh`。
3. 更新本檔與 `CLAUDE.md` 中的 upstream commit。
4. Commit 時注意：upstream 的 `supabase-docker/.gitignore` 忽略 `volumes/storage`、`volumes/snippets`，但 upstream 本身有追蹤這兩個目錄的 `.gitkeep`，
   要用 `git add -f supabase-docker/volumes/storage/.gitkeep supabase-docker/volumes/snippets/.gitkeep` 才會進版控（之後一般 `git add` 不會再漏）。
5. 升級後重跑 2.2 的「內網化驗證」三行。

PostgreSQL 大版本升級（例如 17 → 18）不能只換 image，依 upstream self-hosting 升級指南做（先備份）。

## 7. Cloudflare 注意事項

- 不需要 WebSockets（進度改 worker SSE，每 15s ping，`Cache-Control: no-cache, no-transform`）；不要對 `/worker/events/*` 套用快取、Rocket Loader 或 Response Buffering。
- 免費方案限制：**上傳 100MB**、**回應 100 秒**。大 PDF 上傳或長同步請求會被 Cloudflare 切斷（worker 端 timeout 是 300s，但 CF 先到）。
- **TLS**：Caddy 自簽憑證（`tls internal`），Cloudflare SSL 模式 **Full**（加密但不驗證憑證）。Caddy 只聽 443，不需開 80。
- **升級 Full (strict)**（Cloudflare Origin Certificate）：
  1. Cloudflare → SSL/TLS → Origin Server 建立憑證，存成 `deploy/certs/origin.pem`、`origin.key`（已被 .gitignore，`chmod 600`）
  2. Caddyfile 把 `tls internal` 換成 `tls /etc/caddy/certs/origin.pem /etc/caddy/certs/origin.key`（見 Caddyfile 註解）→ `docker compose restart caddy`
  3. 最後才把 Cloudflare SSL 模式切 Full (strict)（順序反了會全站 525/526）
- GCE firewall 只需 443（理想上限 Cloudflare IP 段）與 22。
- Caddy 只接受 Cloudflare IP 段（`ORIGIN_ALLOW`）並只在此時採信 `Cf-Connecting-Ip`；Cloudflare 公布的 IP 段更新時要同步 `deploy/Caddyfile` 的 `trusted_proxies` 與 `ORIGIN_ALLOW` 預設值。

## 8. 已知取捨

- `/rest`、`/realtime`、Storage API 完全不對外：外部系統不能再用 anon key 直接讀資料。**EDM 必須改用 `GET /api/v1/weekly/latest/edm`**；
  DB 函式 `get_latest_weekly_for_edm()` 保留但只能內部呼叫。已知消費者 tzuchi-weekly 只用 `/api/v1` 與公開檔案 URL，不受影響。
- 舊版「public broadcast channel 可被持 anon key 者竊聽/廣播」的風險已消失：`/realtime` 不對外，進度改由 worker SSE（需 Bearer + `allowed_users`）。
  CLI 匯入（`npm run import`）仍在**內網**用 Realtime broadcast，由 server 行程訂閱後轉成 SSE。
- SSE 連線只在建立時驗 token，但每條連線最長存活 `min(30 分鐘, token 到期)`，到期由 worker 結束、dashboard 自動重連並重驗（停用帳號最晚 30 分鐘內斷線）；每位使用者同時最多 50 條，超過回 429。
- dashboard 每個訂閱各開一條 SSE（不像舊 Realtime 共用一條 WebSocket）。因一律經 Cloudflare HTTPS（HTTP/2），不受 HTTP/1.1 每 host 6 條連線限制。
- 對外仍開放的 GoTrue 端點（`authorize`、`callback`、`token` refresh/pkce、`user` GET、`logout`）都是登入必需；`/auth/v1/signup`、`otp`、`recover`、`verify`、
  `token?grant_type=password|id_token`、admin 等一律 404。另外仍建議 `ENABLE_EMAIL_SIGNUP=false`、`ENABLE_PHONE_SIGNUP=false`、`ENABLE_ANONYMOUS_USERS=false` 作為第二道防線。
  Caddy 以清理後的路徑比對（`/auth/v1//user` 視同 `/auth/v1/user`，上游仍是同一端點）。
- `weekly` bucket 是 public：原始／整理後 markdown 草稿（`uploading_original`、`uploading_clean`）可被知道路徑者經公開 URL 讀取（舊版即如此；
  worker 代理對非 PDF 一律加 `sandbox` CSP，md/svg/html 不會在本站 origin 執行）。要收緊需把草稿移到 private bucket，尚未實作。
- `allowed_users.role`（admin/editor/viewer）目前**不**被 RLS 或 worker 強制；任何 `is_active` 的 allowed user 都能讀寫（`GET /worker/me` 會回傳 role 供前端顯示）。
- 公開檔案的 CSP 由 worker 代理決定（不轉送 Envoy 的 `sandbox` CSP）：只有 `books` bucket 的 PDF（content-type `application/pdf` 或 `.pdf` 副檔名；後者強制回 `application/pdf`）不設 CSP（Chrome PDF viewer 才能顯示），其餘設
  `default-src 'none'; media-src 'self'; style-src 'unsafe-inline'; sandbox`。舊版 Caddy 規則 1b 已刪除。快取沿用上游 `max-age=3600`（圖會被同 key 覆寫，不加長）。
- 公開檔案代理不受 worker 全域 rate limit（公開靜態檔，一頁就有數十張圖／MP3，且許多瀏覽器可能共用同一個 NAT／Cloudflare 出口 IP；tzuchi-weekly 是 `images.unoptimized`，由瀏覽器直接載入）；大量流量時 worker 會多一跳，CPU/記憶體以串流為主。
