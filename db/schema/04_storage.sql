-- =============================================================
-- 04_storage.sql — Storage buckets + storage.objects policies
-- 以 supabase_admin 身分執行（storage.objects 屬 supabase_storage_admin，
-- postgres 無權在其上建 policy）。前提：storage-api 已啟動過（建好 storage schema），
-- 且 02_functions.sql 已建立 public.is_allowed_user()。全檔冪等。
--
-- 依據（程式碼用法）：
--   * weekly bucket：worker 以 service key 上傳圖片/MP3/markdown、download；
--     dashboard services/weekly.ts 以使用者 JWT 對 weekly 做 list（需 SELECT）與
--     remove（需 SELECT + DELETE）——刪除一期週報時清檔。
--   * books bucket：worker 以 service key 上傳 PDF/縮圖、remove。
--   * 公開讀取（/storage/v1/object/public/<bucket>/…，網站圖片、mp3、PDF 閱讀器）
--     靠 bucket public = true，不需要也不建立任何 anon policy。
--   * authenticated 的 policy 同樣要求 public.is_allowed_user()，範圍只限這兩個 bucket。
-- =============================================================

insert into storage.buckets (id, name, public)
values ('weekly', 'weekly', true),
       ('books',  'books',  true)
on conflict (id) do update set public = excluded.public;

drop policy if exists library_allowed_select on storage.objects;
drop policy if exists library_allowed_insert on storage.objects;
drop policy if exists library_allowed_update on storage.objects;
drop policy if exists library_allowed_delete on storage.objects;

create policy library_allowed_select on storage.objects
  for select to authenticated
  using (bucket_id in ('weekly', 'books') and (select public.is_allowed_user()));

create policy library_allowed_insert on storage.objects
  for insert to authenticated
  with check (bucket_id in ('weekly', 'books') and (select public.is_allowed_user()));

create policy library_allowed_update on storage.objects
  for update to authenticated
  using (bucket_id in ('weekly', 'books') and (select public.is_allowed_user()))
  with check (bucket_id in ('weekly', 'books') and (select public.is_allowed_user()));

create policy library_allowed_delete on storage.objects
  for delete to authenticated
  using (bucket_id in ('weekly', 'books') and (select public.is_allowed_user()));
