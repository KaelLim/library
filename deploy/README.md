# 部署手冊（Supabase upstream + Library stack）

## 架構

```
Cloudflare（橘雲）──► library-caddy :80/:443 ──┬─► api-gw:8000（Supabase Envoy；只放行 auth/rest/realtime/storage 白名單端點）
                     （repo 根 docker-compose） ├─► worker:3001（/worker/* 去前綴、/api/v1*、/books/r*）
                                                └─► dashboard:8973（其他）
```

- **兩個獨立 compose project**
  - `supabase-docker/`（project `supabase`）：Supabase 官方 self-hosting `docker/` 目錄**原樣**（upstream `supabase/supabase@95dd618`，PG 17、Envoy gateway）。**不要改裡面任何檔案**。
  - repo 根 `docker-compose.yml`（project `library`）：`weekly-worker`、`weekly-dashboard`、`library-caddy`，以 external network 加入 `supabase_default`。
- **Supabase 的客製只有** `deploy/supabase.override.yml`（Google OAuth、Storage 1GB 上限、所有 host port 只綁 `127.0.0.1`），由 `supabase-docker/.env` 的 `COMPOSE_FILE` 載入（需 Docker Compose ≥ 2.24）。macOS 另加 `deploy/supabase.override.mac.yml`（storage 改 named volume）。
- **App schema** 在 `db/`，以 `db/apply.sh` 套用（冪等）。見 `db/README.md`。
- 授權：Caddy 只做路由；`/worker/*` 由 worker `requireAuth`（Bearer + `allowed_users`）授權；RLS 讀寫皆需 `public.is_allowed_user()`，anon 對表零存取。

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
ADDITIONAL_REDIRECT_URLS=http://localhost:8973,http://localhost:8080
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
| `worker/.env` | `SUPABASE_URL=http://localhost:8000`、`SUPABASE_SERVICE_KEY`=新 `SERVICE_ROLE_KEY`、`SUPABASE_PUBLIC_URL=http://localhost:8000` |
| `dashboard/.env` | `VITE_SUPABASE_URL=`（留空 → 同源，經 vite proxy 轉 :8000）、`VITE_SUPABASE_ANON_KEY`=新 `ANON_KEY`；刪掉舊的 `VITE_WORKER_URL` |

```bash
cd worker && npm run dev        # :3001
cd dashboard && npm run dev     # http://localhost:8973
```

閱讀器在此模式直接開 `http://localhost:3001/books/r/<uuid>`（PDF 走相對 `/storage` 會 404，要完整測請用 1.3）。
`books` 的 `npm run dev` 會與 Supabase gateway 搶 `127.0.0.1:8000`。

### 1.3 整套同源測試（含閱讀器、tzuchi-weekly 本機）

```bash
cp .env.example .env            # repo 根
```

根 `.env`：`SUPABASE_PUBLIC_URL=http://localhost:8080`、`ANON_KEY` / `SERVICE_ROLE_KEY`（同 `supabase-docker/.env`）、
`PUBLISH_IP=127.0.0.1`、`HTTP_PORT=8080`、`HTTPS_PORT=8443`、`SUPABASE_NETWORK=library-supabase_default`。
確認 `worker/firebase-service-account.json`、`worker/drive-service-account.json` 已存在（不存在時 Docker 會在 host 建出同名資料夾）。

```bash
docker compose up -d --build    # → http://localhost:8080
```

此時不要同時跑 `npm run dev` 的 worker（兩個 worker 會各自處理匯入）。

tzuchi-weekly 本機：`.env.development` 的 `API_BASE_URL` 與 `next.config.mjs` CSP 中的 `http://localhost:8000` 改為 `http://localhost:8080`。

`batch-import.mjs` 預設 `BASE_URL=http://localhost:8080`（經 Caddy）。注意 `/worker/import` 需要 dashboard 使用者的 Bearer access token，腳本目前沒帶 `Authorization`，使用前需自行補上。

---

## 2. VM 部署（GCE，Rocky Linux，Docker Compose ≥ 2.24）

### 2.0 防火牆

GCE firewall 只開：tcp:22（管理 IP / IAP）、tcp:80（及 443，若用 TLS）限 Cloudflare IP 段。
刪掉任何 8000 / 8443 / 5432 / 6543 / 4000 規則。Docker 發佈的 port 會繞過 firewalld，不能只靠 VM 內防火牆。

### 2.1 停舊服務（破壞性，先確認）

舊的 host-network Caddy / nginx（佔 :80）、舊 `weekly` project（`docker compose -p weekly down -v`）、舊 `supabase-docker/volumes/db/data` 與 `volumes/storage`。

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
API_EXTERNAL_URL=https://tcweekly.tzuchi-org.tw/auth/v1
SITE_URL=https://tcweekly.tzuchi-org.tw
ADDITIONAL_REDIRECT_URLS=https://tcweekly.tzuchi-org.tw,https://librarypj.tzuchi-org.tw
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
upstream 預設就會把 Envoy（含 Studio、`/pg`）與 Supavisor（Postgres）發佈到 `0.0.0.0`）：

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
`PUBLISH_IP=0.0.0.0`、`HTTP_PORT=80`、`HTTPS_PORT=443`。
放好 `worker/drive-service-account.json`、`worker/firebase-service-account.json`（`chmod 600`）——**一定要在 `docker compose up` 之前**，
否則 Docker 會在該路徑建出同名「目錄」，之後要先 `rm -r` 那個目錄再放檔案。

> Claude 登入狀態改存在 named volume `library_claude-credentials`（掛到 `/root/.claude`），**不會沿用**舊的
> `supabase-docker/volumes/claude-credentials/` bind mount。新環境要設 `CLAUDE_CODE_OAUTH_TOKEN` 或重新 `claude auth login`；
> 要沿用舊登入可在 worker 起來後 `docker cp supabase-docker/volumes/claude-credentials/. weekly-worker:/root/.claude/`。

```bash
docker compose up -d --build
docker compose ps                                   # worker healthy、caddy running
docker exec -it weekly-worker claude auth login     # 只有沒設 CLAUDE_CODE_OAUTH_TOKEN 時；dashboard /claude/status 確認
```

### 2.5 Google 與 Cloudflare

- Google Console redirect URI：`https://tcweekly.tzuchi-org.tw/auth/v1/callback`（`= ${API_EXTERNAL_URL}/callback`）。
- Cloudflare：`tcweekly` A 記錄 → VM（橘雲）、SSL 模式 **Flexible**（對應預設純 HTTP Caddyfile）、**WebSockets 開啟**（匯入進度用 Realtime）。

### 2.6 Smoke test（從外部）

應成功：`/`、Google 登入（非 allowed_users 帳號被擋在 dashboard 外，且 `/rest/v1/weekly` 回 `[]`）、週報列表、匯入進度（WS）、
`/worker/health`、`/api/v1/weekly`、`/api/v1/docs/`、上傳一本書後 `/books/r/<uuid>` 翻頁（PDF 206）、
`/storage/v1/object/public/weekly/...` 圖片、試聽 mp3、dashboard「開啟 PDF」、刪除一期週報後 Storage 檔案確實消失、`/api/v1/push/send`。

應失敗：`/pg/`、`/functions/v1/`、`/graphql/v1`、`/auth/v1/admin/users`、`/rest/v1/`（皆 404）、`/x/%2e%2e/pg`（400）、
`<VM IP>:8000` / `:5432` / `:6543`（連不上）、未帶 token 的 `/worker/books`、`/worker/drive/status`（401）、用 anon key 打 `/rest/v1/weekly`（`[]`）。

Envoy 會對所有 `/storage/v1/*` 回應改寫 `Content-Security-Policy: ...; sandbox`，Chrome 的 PDF viewer 在 sandbox 文件中不執行。
`deploy/Caddyfile` 規則 1b（預設啟用）只對 `/storage/v1/object/public/books/*.pdf` 移除該 header；smoke test 時用
`curl -sI https://<domain>/storage/v1/object/public/books/<某本>.pdf | grep -i content-security` 應無輸出，而 weekly bucket 的圖片仍帶 sandbox。

### 2.7 之後切換到 librarypj

DNS `librarypj` → Cloudflare → VM；根 `.env` 改 `SUPABASE_PUBLIC_URL=https://librarypj.tzuchi-org.tw` → `docker compose up -d worker`。
若 `API_EXTERNAL_URL`/`SITE_URL` 也改 librarypj，Google Console 要加對應 callback，並 `cd supabase-docker && docker compose up -d`。
EDM 需改用新的 anon key。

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

- **WebSockets 必須開啟**（Realtime 匯入進度）。
- 免費方案限制：**上傳 100MB**、**回應 100 秒**。大 PDF 上傳或長同步請求會被 Cloudflare 切斷（worker 端 timeout 是 300s，但 CF 先到）。
- **SSL 模式與 Caddyfile TLS block 必須同步切換**：預設 Flexible + 純 HTTP。要升 Full (strict)：
  1. Origin Certificate 放 `deploy/certs/origin.pem`、`origin.key`（已被 .gitignore）
  2. 取消 `deploy/Caddyfile` 末尾 TLS block 註解、GCE firewall 開 443
  3. `docker compose restart caddy`
  4. 再把 Cloudflare 切 Full (strict)
- Caddy 只在來源屬 Cloudflare IP 段時採信 `Cf-Connecting-Ip`；Cloudflare 公布的 IP 段更新時要同步 `deploy/Caddyfile` 的 `trusted_proxies`。

## 8. 已知取捨

- anon key 對所有表零存取：外部系統若直接用 anon key 打 `/rest/v1/<table>` 會拿到 `[]`。已知消費者（tzuchi-weekly、EDM `/api/v1`、EDM RPC `get_latest_weekly_for_edm`）不受影響。
- EDM RPC 不再有 Kong 的 5 分鐘快取。
- `/realtime` 的 public broadcast channel（`import:<id>`）任何持 anon key 者（anon key 內嵌在 dashboard bundle）都可加入收聽，
  可看到未發佈週報的 Claude 串流輸出，也能在 WS 上對該 channel 廣播。Caddy 已不放行 `realtime/v1/api/broadcast`（HTTP 廣播），
  但 WS 內廣播仍可行。根治需改 private channel（worker `session-streamer.ts` 與 dashboard `realtime.ts` 加 `config: { private: true }`）
  + `realtime.messages` RLS（`is_allowed_user()`），尚未實作。
- `weekly` bucket 是 public：原始／整理後 markdown 草稿（`uploading_original`、`uploading_clean`）可被知道路徑者直接讀取（舊版即如此）。
  要收緊需把草稿移到 private bucket 或改由 worker 發 signed URL，尚未實作。
- `allowed_users.role`（admin/editor/viewer）目前**不**被 RLS 或 worker 強制；任何 `is_active` 的 allowed user 都能讀寫。
- Envoy 對 `/storage/v1` 回應加 `CSP: sandbox`（books PDF 由 Caddy 規則 1b 移除，見 2.6）；Envoy 拒絕路徑含 `%2F` 與名稱含底線的 header（app 目前未用）。
