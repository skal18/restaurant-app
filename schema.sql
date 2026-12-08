begin;

create table public.restaurants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (name ~ '[^[:space:]　]'),
  rating numeric check (rating between 0 and 5 and rating = trunc(rating, 1)),
  tabelog_rating numeric check (
    tabelog_rating between 0 and 5 and tabelog_rating = trunc(tabelog_rating, 2)
  ),
  area text,
  genre text,
  station text,
  walk integer check (walk >= 0),
  lunch integer check (lunch >= 0),
  dinner integer check (dinner >= 0),
  noise smallint check (noise between 1 and 5),
  scenes text[] not null default '{}' check (
    scenes <@ array['一人', '友達', 'デート', '家族']::text[]
  ),
  hours text,
  holiday text,
  address text,
  tabelog_url text,
  notes text,
  status text not null default 'wishlist' check (status in ('visited', 'wishlist')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 店舗が更新されるたびに、データベース側で更新日時を記録する。
create function public.set_restaurants_updated_at()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  new.updated_at := statement_timestamp();
  return new;
end;
$$;

create trigger restaurants_set_updated_at
before update on public.restaurants
for each row execute function public.set_restaurants_updated_at();

-- 初期状態ではData API用のロールに権限を付与せず、RLSの許可ポリシーも作成しない。
alter table public.restaurants enable row level security;
revoke all privileges on table public.restaurants from public, anon, authenticated, service_role;
revoke all privileges on function public.set_restaurants_updated_at() from public, anon, authenticated, service_role;

commit;
