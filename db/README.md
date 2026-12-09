# db/ — Library app schema（PostgreSQL 17 / upstream Supabase）

`supabase-docker/` 是**未修改**的 upstream Supabase self-hosted 設定，不再放任何 app SQL。
週報與電子書系統的 schema、RLS、Storage bucket/policy、固定資料都在這裡，部署後以 `db/apply.sh` 套用。

## 套用

```bash
# 前提：cd supabase-docker && docker compose up -d，且 storage（建 storage.objects）與 auth（建 auth.jwt()）都已 healthy
db/apply.sh                         # 預設容器 supabase-db
DB_CONTAINER=<容器名> db/apply.sh   # 其他容器名

# 第一次套用後加入管理者（allowed_users 不 seed）
docker exec -i supabase-db psql -U postgres -c \
  "insert into public.allowed_users (email, role) values ('<email>', 'admin');"
```

`apply.sh` 可重跑（全部 SQL 冪等）；每個檔案單一交易、遇錯即停。

## 檔案順序

| 順序 | 檔案 | 執行身分 | 內容 |
|---|---|---|---|
| 1 | `schema/01_tables.sql` | `postgres` | 表、欄位、constraint、index、comment |
| 2 | `schema/02_functions.sql` | `postgres` | `is_allowed_user()`、`increment_book_hits(book_id bigint)`、`get_latest_weekly_for_edm()`、`archive_old_audit_logs()` + EXECUTE 權限 |
| 3 | `schema/03_rls.sql` | `postgres` | 所有 public 表 RLS + policies |
| 4 | `schema/05_seed.sql` | `postgres` | `category` 1–8、`books_category` 1–11、sequence（`on conflict do nothing`：只補缺，不覆寫既有列） |
| 5 | `schema/04_storage.sql` | `supabase_admin` | buckets `weekly`/`books`（public）+ `storage.objects` policies |

`04_storage.sql` 放最後、改用 `supabase_admin`：`storage.objects` 屬 `supabase_storage_admin`，`postgres` 不能在其上建 policy；它也依賴 02 的 `public.is_allowed_user()`。

## 授權模型

- **anon**：對所有 public 表零存取（沒有任何 `to anon` 的 policy）。唯一例外是 security definer RPC `get_latest_weekly_for_edm()`（只回傳已發佈週報，供 EDM 以 anon key 呼叫）。
- **authenticated**：讀與寫都需要 `public.is_allowed_user()`——JWT email 在 `public.allowed_users` 且 `is_active`。`allowed_users` 本身只能讀到自己那一列（dashboard 登入檢查用）。`category`、`audit_logs` 僅可讀。
- **service_role**（worker）：完整存取。公開網站與 `/api/v1/*` 都經 worker 的 service key，不受 RLS 影響。
- **Storage**：buckets `weekly`、`books` 為 public（`/storage/v1/object/public/...` 公開讀取不需 policy）；authenticated 對這兩個 bucket 的 select/insert/update/delete 同樣需要 `is_allowed_user()`。
- `increment_book_hits`、`archive_old_audit_logs` 只給 service_role 執行。
- `allowed_users.role`（admin/editor/viewer）**目前不強制**：RLS 只看 `is_allowed_user()`，viewer 也能寫入／刪除。要啟用需改 03/04 的寫入 policy（例如 `role in ('admin','editor')`），並先確認既有使用者的 role（新庫預設 `viewer`）。

## 變更 schema

1. 新增 `migrations/NNN_<描述>.sql`（給既有資料庫的增量變更，自行在 DB 執行）。
2. **同步修改** `schema/` 對應檔案，讓 `schema/` 永遠代表「全新資料庫的終態」，且維持冪等。
3. 新增 audit action：修改 `01_tables.sql` 的 `audit_logs_action_check`（drop + add）。

## legacy/

`legacy/` 是舊 `supabase-docker/volumes/db/init/*.sql` 與 `volumes/db/migrations/001–010` 的原檔（歷史參考，**不套用**）。`schema/` 即為它們合併後的終態，差異：

- 移除所有 anon 讀取 policy；authenticated 讀取改為需 allowed_users（舊版任何登入者皆可讀）。
- `push_subscriptions` 不再允許 anon insert/update（訂閱由 worker 處理）。
- `archive_old_audit_logs()` 加 `set search_path = ''` 且只給 service_role（舊版任何角色可 RPC 刪 log）。
- 補上舊版只存在於正式 DB、沒有 SQL 檔的物件：`increment_book_hits` RPC、`books` bucket、`storage.objects` policies。
- 不含 legacy 的資料 UPDATE（001 book_id 回填、003 role 升級）。
