begin;

-- schema.sql の適用後に実行する。既存行では両方とも未入力（NULL）になる。
alter table public.restaurants
  add column if not exists actual_cost integer check (actual_cost >= 0),
  add column if not exists visit_period text check (visit_period in ('lunch', 'dinner', 'other'));

notify pgrst, 'reload schema';

commit;
