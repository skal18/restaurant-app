begin;

-- schema.sql を適用済みの環境で実行する。既存店舗は座標未設定のまま残る。
alter table public.restaurants
  add column latitude double precision,
  add column longitude double precision,
  add constraint restaurants_coordinate_pair check (
    (latitude is null and longitude is null)
    or (
      latitude is not null and longitude is not null
      and latitude between -90 and 90
      and longitude between -180 and 180
    )
  );

notify pgrst, 'reload schema';
commit;
