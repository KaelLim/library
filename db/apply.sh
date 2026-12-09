#!/usr/bin/env bash
# 冪等套用 Library app schema 到 upstream Supabase 的 DB 容器（可重跑）。
#
# 用法（repo 根目錄或任何位置）：
#   db/apply.sh
#   DB_CONTAINER=<容器名> db/apply.sh      # 預設 supabase-db
#
# 前提：supabase-docker 的 stack 已 up，storage（建 storage.objects）與 auth（建 auth.jwt()）都已 healthy。
# 順序：01_tables → 02_functions → 03_rls → 05_seed（postgres 身分，public 物件由 postgres 擁有）
#       → 04_storage（supabase_admin 身分；storage.objects 屬 supabase_storage_admin）。
# 每個檔案以單一交易執行，任何錯誤即中止（ON_ERROR_STOP）。
set -euo pipefail

DB_CONTAINER="${DB_CONTAINER:-supabase-db}"
DB_NAME="${DB_NAME:-postgres}"
DIR="$(cd "$(dirname "$0")" && pwd)/schema"

# psql_as <role> [psql 參數...]：在 DB 容器內以 unix socket 連線執行 psql（stdin 為 SQL）
psql_as() {
  local role="$1"; shift
  docker exec -i -e PGOPTIONS="-c client_min_messages=warning" "$DB_CONTAINER" psql -X -q -v ON_ERROR_STOP=1 -U "$role" -d "$DB_NAME" "$@"
}

if ! docker inspect "$DB_CONTAINER" >/dev/null 2>&1; then
  echo "找不到 DB 容器 '$DB_CONTAINER'（可用 DB_CONTAINER=... 覆寫）" >&2
  exit 1
fi

# storage-api 首次啟動才會建 storage.objects；沒有就停
if [ "$(echo "select to_regclass('storage.objects') is not null;" | psql_as postgres -tA)" != "t" ]; then
  echo "storage.objects 不存在：請先 cd supabase-docker && docker compose up -d 並等 storage healthy" >&2
  exit 1
fi

# auth.jwt() 由 GoTrue（auth 服務）首次 migration 建立，不在 DB image 裡；02_functions / 03_rls 依賴它。
# auth 與 storage 平行啟動，storage 好了不代表 auth 已 migrate 完。
if [ "$(echo "select to_regprocedure('auth.jwt()') is not null;" | psql_as postgres -tA)" != "t" ]; then
  echo "auth.jwt() 不存在：auth（GoTrue）尚未完成 migration，請等 supabase-auth 容器 healthy 後再執行" >&2
  exit 1
fi

for f in 01_tables 02_functions 03_rls 05_seed; do
  echo "==> $f.sql (postgres)"
  psql_as postgres --single-transaction < "$DIR/$f.sql"
done

echo "==> 04_storage.sql (supabase_admin)"
psql_as supabase_admin --single-transaction < "$DIR/04_storage.sql"

echo "完成。若尚未加入管理者："
echo "  docker exec -i $DB_CONTAINER psql -U postgres -c \"insert into public.allowed_users (email, role) values ('<email>', 'admin');\""
