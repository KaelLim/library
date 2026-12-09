-- =============================================================
-- 05_seed.sql — 固定參考資料（冪等：on conflict do nothing）
-- 不帶 conflict target：id 或 name（unique）任一衝突都跳過，既有庫不會因同名不同 id 而整個交易中止，
-- 重跑也不覆寫之後在 DB 手動調整過的 name/slug/sort_order。要修正既有列請另寫 migrations/NNN_*.sql。
-- 以 postgres 身分執行。不 seed allowed_users（部署時手動插入管理者）。
-- =============================================================

-- 文稿分類：category_id 1–8 固定不變（AI 解析只能從中選擇；/api/v1 EDM section{N} 依此對應）
insert into public.category (id, name, sort_order) values
  (1, '全球焦點',     1),
  (2, '證嚴上人開示', 2),
  (3, '慈濟要聞',     3),
  (4, '慈善志業要聞', 4),
  (5, '里仁為美',     5),
  (6, '大醫行願',     6),
  (7, '春風化雨',     7),
  (8, '人文馨香',     8)
on conflict do nothing;

-- 電子書分類 1–11（值取自 legacy init/002_books.sql；slug='public' 會曝光在 /api/v1/public/books/*）
insert into public.books_category (id, name, name_en, slug, folder_id, sort_order) values
  (1,  '書籍',             'Other Publications',                       'book',              '7405576', 1),
  (2,  '慈濟週報',         'Tzu Chi Weekly',                           'weekly',            '7742461', 2),
  (3,  '慈濟道侶',         'Tzu Chi Companion',                        'daolu',             '7405577', 3),
  (4,  '慈濟月刊',         'Tzu Chi Monthly',                          'monthly',           '7405573', 4),
  (5,  '宗門足跡',         'Dharma Wisdom',                            'footprint',         '7405572', 5),
  (6,  '慈濟年鑑',         'Tzu Chi Almanac',                          'yearbook',          '7405570', 6),
  (7,  '慈濟六十紀念套書', 'Tzu Chi 60th Anniversary Book Collection', 'sixty-anniversary', null,      7),
  (8,  '認識慈濟',         'About Tzu Chi',                            'about',             null,      8),
  (9,  '人道關懷與永續',   'Relief, Care, Sustainability',             'sustainability',    null,      9),
  (10, '刊物出版',         'Journals',                                 'journals',          null,      10),
  (11, '公開出版',         'Public',                                   'public',            null,      11)
on conflict do nothing;

-- 手動指定 id 後把 sequence 推到 max(id)，避免之後 insert 撞 PK
do $$
begin
  perform setval(pg_get_serial_sequence('public.category', 'id'),
                 (select max(id) from public.category));
  perform setval(pg_get_serial_sequence('public.books_category', 'id'),
                 (select max(id) from public.books_category));
end
$$;
