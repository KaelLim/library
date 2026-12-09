# Database Schema（摘要）

> **權威 schema 在 `db/schema/*.sql`**（以 `db/apply.sh` 套用，冪等），本檔僅為摘要；兩者不一致時以 `db/schema/` 為準。
> 下方 SQL 是早期版本，以下欄位/表/授權未反映在其中，請看 `db/schema/`：

- `weekly`：`import_step`、`import_progress`、`drive_folder_url`（Drive 高解析圖資料夾 URL）
- `allowed_users`：`role`（`admin`/`editor`/`viewer`，預設 `viewer`）；沒有 `name` 欄位
- `audit_logs.action`：15 個值（見 `01_tables.sql` 的 `audit_logs_action_check`）
- `books_category`：`name_en`；`slug='public'` 的分類會曝光在 `/api/v1/public/books/*`；固定 seed id 1–11
- `books`：`book_id uuid`（= `/books/r/<book_id>`）、`copyright` check；**沒有** `book_url`、`cover_image`
- `push_subscriptions`（`token` unique、`active`）：FCM 訂閱，由 worker 以 service key 管理
- 函式：`is_allowed_user()`、`increment_book_hits(book_id bigint)`（僅 service_role）、`get_latest_weekly_for_edm()`（anon 有 EXECUTE 權限，但 `/rest/v1` 已不對外 → **僅內部**；EDM 改用 worker `GET /api/v1/weekly/latest/edm`）、`archive_old_audit_logs()`（僅 service_role）
- Storage：public buckets `weekly`、`books`（`04_storage.sql`）

**授權模型（RLS）**：所有 public 表啟用 RLS。anon 對表零存取；authenticated 讀寫皆需 `public.is_allowed_user()`（JWT email 在 `allowed_users` 且 `is_active`），`category`/`audit_logs` 僅可讀，`allowed_users` 只看得到自己；service_role（worker）完整存取。`storage.objects` 在 `weekly`/`books` 兩 bucket 同樣需 `is_allowed_user()`（公開讀取走 public bucket URL `/storage/v1/object/public/<bucket>/<path>`，對外由 worker 代理；瀏覽器已無路徑直達 PostgREST/Storage API，RLS 為縱深防禦）。詳見 `db/README.md`。

```sql
create table public.weekly (
  week_number integer not null,
  status text not null default 'draft',
  publish_date date null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint weekly_pkey primary key (week_number),
  constraint weekly_status_check check (
    status in ('draft', 'published', 'archived')
  )
);

create table public.category (
  id bigserial not null,
  name text not null,
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint category_pkey primary key (id),
  constraint category_name_key unique (name)
);

create table public.articles (
  id bigserial not null,
  weekly_id integer not null,
  category_id bigint not null,
  platform text not null default 'docs',
  title text not null,
  description text null,
  content text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint articles_pkey primary key (id),
  constraint articles_weekly_id_fkey foreign key (weekly_id) references weekly (week_number) on delete cascade,
  constraint articles_category_id_fkey foreign key (category_id) references category (id) on delete restrict,
  constraint articles_platform_check check (
    platform in ('docs', 'digital')
  )
);

create index idx_articles_weekly_id on public.articles using btree (weekly_id);
create index idx_articles_category_id on public.articles using btree (category_id);
create index idx_articles_platform on public.articles using btree (platform);

create table public.allowed_users (
  id bigserial not null,
  email text not null,
  name text null,
  is_active boolean not null default true,
  created_at timestamptz not null default now(),
  constraint allowed_users_pkey primary key (id),
  constraint allowed_users_email_key unique (email)
);

create table public.audit_logs (
  id bigserial not null,
  user_email text null,
  action text not null,
  table_name text null,
  record_id bigint null,
  old_data jsonb null,
  new_data jsonb null,
  metadata jsonb null,
  created_at timestamptz not null default now(),
  constraint audit_logs_pkey primary key (id),
  constraint audit_logs_action_check check (
    action in ('login', 'logout', 'insert', 'update', 'delete', 'import', 'ai_transform')
  )
);

create index idx_audit_logs_action on public.audit_logs using btree (action);
create index idx_audit_logs_table_record on public.audit_logs using btree (table_name, record_id);
create index idx_audit_logs_created_at on public.audit_logs using btree (created_at desc);
create index idx_audit_logs_user_email on public.audit_logs using btree (user_email);

-- =============================================
-- 電子書系統
-- =============================================

create table public.books_category (
  id bigserial not null,
  name text not null,
  slug text,
  folder_id text,                     -- FlipHTML5 資料夾 ID
  sort_order integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint books_category_pkey primary key (id),
  constraint books_category_name_key unique (name)
);

create table public.books (
  id bigserial not null,
  category_id bigint references public.books_category(id) on delete set null,

  -- FlipHTML5 相關
  book_url text,
  book_id text,
  thumbnail_url text,

  -- 書籍資訊
  title text not null,
  introtext text,
  catalogue text,

  -- 作者/出版
  author text,
  author_introtext text,
  publisher text,
  book_date date,
  isbn text,

  -- 檔案
  pdf_path text,
  cover_image text,

  -- 設定
  language text default 'zh-TW',
  turn_page text default 'left',
  copyright text,
  download boolean default true,
  online_purchase text,

  -- 統計
  hits integer default 0,

  -- 時間戳
  publish_date date,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),

  constraint books_pkey primary key (id),
  constraint books_turn_page_check check (turn_page in ('left', 'right'))
);

create index idx_books_category_id on public.books using btree (category_id);
create index idx_books_created_at on public.books using btree (created_at desc);
create index idx_books_title on public.books using btree (title);
```
