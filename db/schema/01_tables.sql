-- =============================================================
-- 01_tables.sql — Library app schema：表、欄位、constraint、index、comment
-- 以 postgres 身分執行（public 物件由 postgres 擁有）。全檔冪等，可重跑。
-- 終態 = legacy init（data.sql、002_books.sql、004_push_subscriptions.sql）
--        + legacy migrations 001–010 合併後的結果（見 db/legacy/）。
-- 不含 legacy 的資料 UPDATE（001 book_id 回填、003 role 升級）——新庫無資料。
-- =============================================================

-- -------------------------------------------------------------
-- weekly：週報期數
-- -------------------------------------------------------------
create table if not exists public.weekly (
  week_number      integer     not null,
  status           text        not null default 'draft',
  publish_date     date,
  import_step      text,
  import_progress  text,
  drive_folder_url text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint weekly_pkey primary key (week_number),
  constraint weekly_status_check check (status in ('draft', 'published', 'archived'))
);

-- legacy 006（既有庫收斂用；新庫為 no-op）
alter table public.weekly add column if not exists drive_folder_url text;

comment on column public.weekly.drive_folder_url is
  'Google Drive 高解析度圖片資料夾 URL，import 時寫入，補圖功能可重用。';

-- -------------------------------------------------------------
-- category：文稿分類（固定 8 個，id 1–8，見 05_seed.sql）
-- -------------------------------------------------------------
create table if not exists public.category (
  id         bigserial   not null,
  name       text        not null,
  sort_order integer     not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint category_pkey primary key (id),
  constraint category_name_key unique (name)
);

-- -------------------------------------------------------------
-- articles：文稿（platform: docs 原稿 / digital AI 改寫版）
-- -------------------------------------------------------------
create table if not exists public.articles (
  id          bigserial   not null,
  weekly_id   integer     not null references public.weekly (week_number) on delete cascade,
  category_id bigint      not null references public.category (id) on delete restrict,
  platform    text        not null default 'docs',
  title       text        not null,
  description text,
  content     text        not null default '',
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  constraint articles_pkey primary key (id),
  constraint articles_platform_check check (platform in ('docs', 'digital'))
);

create index if not exists idx_articles_weekly_id   on public.articles using btree (weekly_id);
create index if not exists idx_articles_category_id on public.articles using btree (category_id);
create index if not exists idx_articles_platform    on public.articles using btree (platform);

-- -------------------------------------------------------------
-- audit_logs：稽核日誌（寫入只由 worker 以 service key）
-- -------------------------------------------------------------
create table if not exists public.audit_logs (
  id         bigserial   not null,
  user_email text,
  action     text        not null,
  table_name text,
  record_id  integer,
  old_data   jsonb,
  new_data   jsonb,
  metadata   jsonb,
  created_at timestamptz not null default now(),
  constraint audit_logs_pkey primary key (id)
);

-- action 白名單（legacy 010 終態，15 個值）。新增 action 時：drop + add 這條 constraint。
alter table public.audit_logs drop constraint if exists audit_logs_action_check;
alter table public.audit_logs add constraint audit_logs_action_check check (
  action in (
    'login', 'logout', 'insert', 'update', 'delete', 'import',
    'ai_transform', 'create_book', 'update_book_cover',
    'upload_pdf', 'upload_image',
    'batch_generate_descriptions', 'batch_generate_thumbnails',
    'send_push', 'image_match'
  )
);

create index if not exists idx_audit_logs_created_at on public.audit_logs using btree (created_at desc);
create index if not exists idx_audit_logs_action     on public.audit_logs using btree (action);

-- -------------------------------------------------------------
-- allowed_users：允許登入 dashboard 的 Google 帳號（RLS 授權閘門，見 02/03）
-- -------------------------------------------------------------
create table if not exists public.allowed_users (
  id         bigserial   not null,
  email      text        not null,
  is_active  boolean     not null default true,
  role       text        not null default 'viewer',
  created_at timestamptz not null default now(),
  constraint allowed_users_pkey primary key (id),
  constraint allowed_users_email_key unique (email)
);

-- legacy 003（既有庫收斂用）
alter table public.allowed_users add column if not exists role text not null default 'viewer';
alter table public.allowed_users drop constraint if exists allowed_users_role_check;
alter table public.allowed_users add constraint allowed_users_role_check
  check (role in ('admin', 'editor', 'viewer'));

comment on column public.allowed_users.role is
  'RBAC role: admin (full access), editor (write), viewer (read-only). '
  'NOT enforced yet: RLS only checks is_allowed_user(); worker requireRole() middleware not enabled.';

-- -------------------------------------------------------------
-- books_category：電子書分類（id 1–11，見 05_seed.sql）
-- -------------------------------------------------------------
create table if not exists public.books_category (
  id         bigserial   not null,
  name       text        not null,
  name_en    text,
  slug       text,
  folder_id  text,                    -- 舊 FlipHTML5 資料夾 ID（歷史欄位）
  sort_order integer     not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint books_category_pkey primary key (id),
  constraint books_category_name_key unique (name)
);

-- legacy 008（既有庫收斂用）
alter table public.books_category add column if not exists name_en text;

comment on column public.books_category.name_en is
  '分類的英文名稱（additive，不影響既有欄位）。新分類若沒有英文則留 NULL，前端會 fallback 為純中文顯示。';
comment on column public.books_category.slug is
  '分類英文 slug；slug=''public'' 的分類會額外曝光在 /api/v1/public/books/* 公開 API。';

-- -------------------------------------------------------------
-- books：電子書（PDF 存 Storage bucket "books"；無 book_url 欄位，legacy 001 已移除）
-- -------------------------------------------------------------
create table if not exists public.books (
  id               bigserial   not null,
  category_id      bigint      references public.books_category (id) on delete set null,
  book_id          uuid        default gen_random_uuid(),  -- 與 pdf_path 的 UUID 一致；/books/r/<book_id>
  title            text        not null,
  introtext        text,
  catalogue        text,
  author           text,
  author_introtext text,
  publisher        text,
  book_date        date,
  isbn             text,
  pdf_path         text,                                   -- bucket 相對路徑或外部 URL
  thumbnail_url    text,
  language         text        default 'zh-TW',
  turn_page        text        default 'left',             -- left：中文右翻左 / right：英文左翻右
  copyright        text,
  download         boolean     default true,
  online_purchase  text,
  hits             integer     default 0,                  -- public.increment_book_hits() 遞增
  publish_date     date,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint books_pkey primary key (id),
  constraint books_turn_page_check check (turn_page in ('left', 'right')),
  constraint books_copyright_check check (copyright in ('慈濟基金會所有', '移轉授權使用'))
);

create index if not exists idx_books_category_id on public.books using btree (category_id);
create index if not exists idx_books_created_at  on public.books using btree (created_at desc);
create index if not exists idx_books_title       on public.books using btree (title);
create index if not exists idx_books_pdf_path    on public.books using btree (pdf_path);
create index if not exists idx_books_book_id     on public.books using btree (book_id);  -- legacy 005

-- -------------------------------------------------------------
-- push_subscriptions：FCM 推播訂閱（由 worker /api/v1/push/* 以 service key 管理）
-- -------------------------------------------------------------
create table if not exists public.push_subscriptions (
  id         serial      not null,
  token      text        not null,
  active     boolean     not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint push_subscriptions_pkey primary key (id),
  constraint push_subscriptions_token_key unique (token)
);

create index if not exists idx_push_subscriptions_active
  on public.push_subscriptions (active) where active = true;
