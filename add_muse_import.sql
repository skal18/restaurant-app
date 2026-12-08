begin;

-- 既存の行とIDを残したまま、小数の徒歩分数とMuseの追加項目を保存できるようにする。
alter table public.restaurants
  alter column walk type numeric using walk::numeric,
  add column if not exists genre_detail text,
  add column if not exists muse_details jsonb check (jsonb_typeof(muse_details) = 'object');

notify pgrst, 'reload schema';

commit;
