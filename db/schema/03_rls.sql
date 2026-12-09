-- =============================================================
-- 03_rls.sql — public 表 RLS 與 policies（授權模型）
-- 以 postgres 身分執行。全檔冪等（drop policy if exists 後 create）。
--
-- 規則：
--   * anon 對所有 public 表「零存取」——不建任何 to anon 的表 policy。
--     公開消費者（tzuchi-weekly、資訊網、EDM 的 /api/v1/*）都經 worker 的 service key；
--     EDM 的 PostgREST RPC 走 security definer 函式 get_latest_weekly_for_edm()，不受影響。
--   * authenticated 的「讀」與「寫」都必須通過 (select public.is_allowed_user())，
--     即 JWT email 在 public.allowed_users 且 is_active。
--     （若保留 anon/authenticated 無條件讀，未授權帳號改用 anon key 就能讀到草稿。）
--   * service_role 本來就 bypass RLS；仍保留 service_role_all_* 以與舊版一致。
--   * 例外：allowed_users_read_self——dashboard 登入時以使用者 JWT 查「自己」是否 is_active
--     （auth-store.ts、services/auth.ts），沒有這條登入一定失敗。
-- =============================================================

alter table public.weekly             enable row level security;
alter table public.articles           enable row level security;
alter table public.category           enable row level security;
alter table public.audit_logs         enable row level security;
alter table public.allowed_users      enable row level security;
alter table public.books_category     enable row level security;
alter table public.books              enable row level security;
alter table public.push_subscriptions enable row level security;

-- -------------------------------------------------------------
-- 清掉 legacy（003_rls.sql、002_books.sql、004_push_subscriptions.sql）所有 policy 名稱
-- -------------------------------------------------------------
drop policy if exists "anon_read_weekly"                      on public.weekly;
drop policy if exists "authenticated_read_weekly"             on public.weekly;
drop policy if exists "authenticated_write_weekly"            on public.weekly;
drop policy if exists "anon_read_articles"                    on public.articles;
drop policy if exists "authenticated_read_articles"           on public.articles;
drop policy if exists "authenticated_write_articles"          on public.articles;
drop policy if exists "anon_read_category"                    on public.category;
drop policy if exists "authenticated_read_category"           on public.category;
drop policy if exists "authenticated_read_audit_logs"         on public.audit_logs;
drop policy if exists "anon_read_books_category"              on public.books_category;
drop policy if exists "authenticated_write_books_category"    on public.books_category;
drop policy if exists "Allow authenticated read books_category" on public.books_category;
drop policy if exists "Allow service_role all books_category" on public.books_category;
drop policy if exists "anon_read_books"                       on public.books;
drop policy if exists "authenticated_write_books"             on public.books;
drop policy if exists "Allow authenticated read books"        on public.books;
drop policy if exists "Allow service_role all books"          on public.books;
drop policy if exists "push_subscriptions_anon_insert"        on public.push_subscriptions;
drop policy if exists "push_subscriptions_anon_update"        on public.push_subscriptions;
drop policy if exists "push_subscriptions_auth_all"           on public.push_subscriptions;

-- -------------------------------------------------------------
-- weekly：allowed 使用者可讀寫（dashboard update/delete）
-- -------------------------------------------------------------
drop policy if exists library_allowed_all_weekly on public.weekly;
create policy library_allowed_all_weekly on public.weekly
  for all to authenticated
  using ((select public.is_allowed_user()))
  with check ((select public.is_allowed_user()));

drop policy if exists service_role_all_weekly on public.weekly;
create policy service_role_all_weekly on public.weekly
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- articles：allowed 使用者可讀寫（dashboard update）
-- -------------------------------------------------------------
drop policy if exists library_allowed_all_articles on public.articles;
create policy library_allowed_all_articles on public.articles
  for all to authenticated
  using ((select public.is_allowed_user()))
  with check ((select public.is_allowed_user()));

drop policy if exists service_role_all_articles on public.articles;
create policy service_role_all_articles on public.articles
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- books：allowed 使用者可讀寫（dashboard delete）
-- -------------------------------------------------------------
drop policy if exists library_allowed_all_books on public.books;
create policy library_allowed_all_books on public.books
  for all to authenticated
  using ((select public.is_allowed_user()))
  with check ((select public.is_allowed_user()));

drop policy if exists service_role_all_books on public.books;
create policy service_role_all_books on public.books
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- books_category：allowed 使用者可讀寫
-- -------------------------------------------------------------
drop policy if exists library_allowed_all_books_category on public.books_category;
create policy library_allowed_all_books_category on public.books_category
  for all to authenticated
  using ((select public.is_allowed_user()))
  with check ((select public.is_allowed_user()));

drop policy if exists service_role_all_books_category on public.books_category;
create policy service_role_all_books_category on public.books_category
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- category：allowed 使用者唯讀；分類固定，只有 service_role 能寫
-- -------------------------------------------------------------
drop policy if exists library_allowed_read_category on public.category;
create policy library_allowed_read_category on public.category
  for select to authenticated
  using ((select public.is_allowed_user()));

drop policy if exists service_role_all_category on public.category;
create policy service_role_all_category on public.category
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- audit_logs：allowed 使用者唯讀（/logs 頁）；寫入只由 worker（service key）
-- -------------------------------------------------------------
drop policy if exists library_allowed_read_audit_logs on public.audit_logs;
create policy library_allowed_read_audit_logs on public.audit_logs
  for select to authenticated
  using ((select public.is_allowed_user()));

drop policy if exists service_role_all_audit_logs on public.audit_logs;
create policy service_role_all_audit_logs on public.audit_logs
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- allowed_users：登入者只能讀「自己那一列」；管理只走 service_role / postgres
-- -------------------------------------------------------------
drop policy if exists allowed_users_read_self on public.allowed_users;
create policy allowed_users_read_self on public.allowed_users
  for select to authenticated
  using (email = (select auth.jwt() ->> 'email'));

drop policy if exists service_role_all_allowed_users on public.allowed_users;
create policy service_role_all_allowed_users on public.allowed_users
  for all to service_role using (true) with check (true);

-- -------------------------------------------------------------
-- push_subscriptions：訂閱/退訂由 worker /api/v1/push/*（service key）處理
-- -------------------------------------------------------------
drop policy if exists library_allowed_all_push_subscriptions on public.push_subscriptions;
create policy library_allowed_all_push_subscriptions on public.push_subscriptions
  for all to authenticated
  using ((select public.is_allowed_user()))
  with check ((select public.is_allowed_user()));

drop policy if exists service_role_all_push_subscriptions on public.push_subscriptions;
create policy service_role_all_push_subscriptions on public.push_subscriptions
  for all to service_role using (true) with check (true);
