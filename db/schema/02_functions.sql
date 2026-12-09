-- =============================================================
-- 02_functions.sql — app 函式 + EXECUTE 權限
-- 以 postgres 身分執行。全檔冪等（create or replace + 明寫 grant/revoke）。
-- 注意：Supabase 對 public schema 設了 default privileges，新函式 EXECUTE
-- 會自動給 anon/authenticated/service_role，所以下面的 revoke 必須明寫。
-- =============================================================

-- -------------------------------------------------------------
-- is_allowed_user()：授權閘門——目前 JWT 的 email 在 allowed_users 且啟用
-- 被 03_rls.sql（public 表）與 04_storage.sql（storage.objects）引用。
-- security definer：呼叫者（authenticated）不必能讀 allowed_users 全表。
-- -------------------------------------------------------------
create or replace function public.is_allowed_user()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.allowed_users au
    where au.email = (auth.jwt() ->> 'email')
      and au.is_active
  );
$$;

comment on function public.is_allowed_user() is
  'RLS 授權閘門：目前 JWT 的 email 存在於 public.allowed_users 且 is_active。';

revoke all on function public.is_allowed_user() from public, anon;
grant execute on function public.is_allowed_user() to authenticated, service_role;

-- -------------------------------------------------------------
-- increment_book_hits(book_id bigint)：電子書點擊數 +1
-- 呼叫端：worker services/supabase.ts incrementBookHits()
--   getSupabase().rpc('increment_book_hits', { book_id: <books.id bigint> })（service key）
-- 參數名必須是 book_id（PostgREST 依具名參數比對）；函式內一律以
-- increment_book_hits.book_id 限定，避免與 books.book_id（uuid 欄位）撞名。
-- -------------------------------------------------------------
create or replace function public.increment_book_hits(book_id bigint)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.books b
     set hits = coalesce(b.hits, 0) + 1
   where b.id = increment_book_hits.book_id;
$$;

comment on function public.increment_book_hits(bigint) is
  '電子書點擊數 +1（參數為 books.id）。僅 service_role 可執行。';

revoke all on function public.increment_book_hits(bigint) from public, anon, authenticated;
grant execute on function public.increment_book_hits(bigint) to service_role;

-- -------------------------------------------------------------
-- get_latest_weekly_for_edm()：EDM 用，回傳最新一期已發佈週報（digital 文稿 + 圖片陣列）
-- 呼叫方式（PostgREST RPC）：GET /rest/v1/rpc/get_latest_weekly_for_edm，apikey: <anon key>
-- 本體照搬 legacy migrations/004_edm_latest_weekly.sql。只回傳 published 資料，
-- 所以開放 anon（security definer 繞過 RLS，anon 不需要表的讀取權）。
-- -------------------------------------------------------------
create or replace function public.get_latest_weekly_for_edm()
returns jsonb
language sql
stable
security definer
set search_path = public
as $$
  with latest as (
    select week_number, status, publish_date, created_at, updated_at
    from public.weekly
    where status = 'published'
    order by week_number desc
    limit 1
  ),
  arts as (
    select
      a.id,
      a.weekly_id,
      a.category_id,
      a.title,
      a.description,
      a.content,
      a.created_at,
      a.updated_at,
      c.name as category_name,
      c.sort_order as category_sort_order,
      coalesce(
        (select jsonb_agg(m[1] order by ord)
         from regexp_matches(
           a.content,
           '!\[[^\]]*\]\(([^[:space:])]+)\)',
           'g'
         ) with ordinality as t(m, ord)),
        '[]'::jsonb
      ) as images
    from public.articles a
    join public.category c on c.id = a.category_id
    where a.weekly_id = (select week_number from latest)
      and a.platform = 'digital'
  ),
  cats as (
    select
      category_id,
      max(category_name) as name,
      max(category_sort_order) as sort_order,
      jsonb_agg(
        jsonb_build_object(
          'id', id,
          'title', title,
          'description', description,
          'content', content,
          'images', images,
          'created_at', created_at,
          'updated_at', updated_at
        ) order by id asc
      ) as articles
    from arts
    group by category_id
  )
  select jsonb_build_object(
    'week_number', l.week_number,
    'status', l.status,
    'publish_date', l.publish_date,
    'created_at', l.created_at,
    'updated_at', l.updated_at,
    'article_count', (select count(*) from arts),
    'categories', coalesce(
      (select jsonb_agg(
        jsonb_build_object(
          'id', category_id,
          'name', name,
          'sort_order', sort_order,
          'articles', articles
        ) order by sort_order asc, category_id asc
      ) from cats),
      '[]'::jsonb
    )
  )
  from latest l;
$$;

comment on function public.get_latest_weekly_for_edm() is
  'EDM 用：回傳最新一期已發佈週報（含 digital 文稿與圖片陣列）。';

grant execute on function public.get_latest_weekly_for_edm() to anon, authenticated, service_role;

-- -------------------------------------------------------------
-- archive_old_audit_logs()：刪除 6 個月前的 audit_logs，回傳刪除筆數
-- 本體照搬 legacy migrations/003_security_hardening.sql，加 set search_path = ''。
-- 舊版任何角色都能 RPC 呼叫（可被用來刪 log）→ 這裡只給 service_role。
-- 排程範例（pg_cron）：
--   select cron.schedule('archive-audit-logs', '0 3 1 * *', $$select public.archive_old_audit_logs()$$);
-- -------------------------------------------------------------
create or replace function public.archive_old_audit_logs()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  deleted_count integer;
begin
  delete from public.audit_logs
  where created_at < now() - interval '6 months';
  get diagnostics deleted_count = row_count;
  return deleted_count;
end;
$$;

comment on function public.archive_old_audit_logs() is
  'Delete audit_logs older than 6 months. Schedule monthly via pg_cron. service_role only.';

revoke all on function public.archive_old_audit_logs() from public, anon, authenticated;
grant execute on function public.archive_old_audit_logs() to service_role;
