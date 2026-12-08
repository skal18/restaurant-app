begin;

-- schema.sql と policies.sql の適用後、SQL Editorで管理者として一度実行する。
create function restaurant_private.tabelog_shop_key(p_url text)
returns text language sql immutable strict set search_path = '' as $$
  select substring(lower(btrim(p_url)) from
    '^https?://(?:(?:www|s)[.])?tabelog[.]com/(?:[a-z]{2}/)?[a-z]+/a[0-9]+/a[0-9]+/([0-9]+)(?:[/?#]|$)');
$$;
revoke all on function restaurant_private.tabelog_shop_key(text) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.tabelog_shop_key(text) to authenticated;

do $$
begin
  if (select atttypid from pg_attribute
      where attrelid = 'public.restaurants'::regclass and attname = 'walk' and not attisdropped) <> 'numeric'::regtype then
    alter table public.restaurants alter column walk type numeric using walk::numeric;
  end if;
end;
$$;

alter table public.restaurants
  alter column name drop not null,
  add column if not exists genre_detail text,
  add column needs_enrichment boolean generated always as (
    nullif(btrim(name), '') is null or nullif(btrim(area), '') is null or nullif(btrim(genre), '') is null
  ) stored,
  add constraint restaurants_nameless_requires_tabelog check (
    name is not null or restaurant_private.tabelog_shop_key(tabelog_url) is not null
  );

create index restaurants_tabelog_shop_key_idx
  on public.restaurants (restaurant_private.tabelog_shop_key(tabelog_url));

-- 新規登録・URL変更の両方を確認する。既存の重複行は変更しない。
create function restaurant_private.prevent_restaurant_url_duplicate()
returns trigger language plpgsql set search_path = '' as $$
declare
  new_key text := restaurant_private.tabelog_shop_key(new.tabelog_url);
begin
  if new_key is null then return new; end if;
  if tg_op = 'UPDATE' and new_key = restaurant_private.tabelog_shop_key(old.tabelog_url) then
    return new;
  end if;
  -- 同じ店舗番号の書き込みを直列化してから、確定済みデータを確認する。
  perform pg_advisory_xact_lock(hashtextextended('restaurant-tabelog:' || new_key, 0));
  if exists (
    select 1 from public.restaurants r
    where restaurant_private.tabelog_shop_key(r.tabelog_url) = new_key and r.id <> new.id
  ) then
    raise unique_violation using message = 'Tabelog restaurant already exists', constraint = 'restaurants_tabelog_shop_key';
  end if;
  return new;
end;
$$;
revoke all on function restaurant_private.prevent_restaurant_url_duplicate() from public, anon, authenticated, service_role;
grant execute on function restaurant_private.prevent_restaurant_url_duplicate() to authenticated;
create trigger restaurants_tabelog_no_duplicates
before insert or update of tabelog_url on public.restaurants
for each row execute function restaurant_private.prevent_restaurant_url_duplicate();

-- ブラウザーや将来の認可済みツールから呼べる、仮登録専用の操作。
create function public.create_restaurant_draft(p_url text)
returns public.restaurants language plpgsql security invoker set search_path = '' as $$
declare
  saved public.restaurants;
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if length(p_url) > 2048 or restaurant_private.tabelog_shop_key(p_url) is null then
    raise invalid_parameter_value using message = 'A Tabelog restaurant URL is required';
  end if;
  insert into public.restaurants (tabelog_url)
  values (split_part(split_part(btrim(p_url), '?', 1), '#', 1))
  returning * into saved;
  return saved;
end;
$$;

-- 空欄だけを埋める。評価・メモなど本人が記録する項目は入力として受け付けない。
create function public.enrich_restaurant(p_id uuid, p_url text, p_fields jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  current_row public.restaurants;
  patch record;
  merged record;
  source_key text := restaurant_private.tabelog_shop_key(p_url);
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if jsonb_typeof(p_fields) is distinct from 'object' or octet_length(p_fields::text) > 24000 then
    raise invalid_parameter_value using message = 'Expected restaurant fields as a JSON object';
  end if;
  if exists (
    select 1 from jsonb_each(p_fields) as field(key, value)
    where case
      when key in ('name', 'area', 'genre', 'genre_detail', 'station', 'hours', 'holiday', 'address')
        then jsonb_typeof(value) not in ('string', 'null')
      when key in ('walk', 'tabelog_rating', 'lunch', 'dinner')
        then jsonb_typeof(value) not in ('number', 'null')
      else true
    end
  ) then raise invalid_parameter_value using message = 'Unknown field or invalid value type'; end if;

  select * into current_row from public.restaurants where id = p_id for update;
  if not found or source_key is null or source_key is distinct from restaurant_private.tabelog_shop_key(current_row.tabelog_url) then
    raise invalid_parameter_value using message = 'Restaurant ID and Tabelog URL do not match';
  end if;

  select * into patch from jsonb_to_record(p_fields) as data(
    name text, area text, genre text, genre_detail text, station text,
    hours text, holiday text, address text, walk numeric, tabelog_rating numeric, lunch numeric, dinner numeric
  );
  if patch.walk < 0 or patch.walk > 2147483647
    or patch.tabelog_rating not between 0 and 5 or patch.tabelog_rating <> trunc(patch.tabelog_rating, 2)
    or patch.lunch < 0 or patch.lunch > 2147483647 or patch.lunch <> trunc(patch.lunch)
    or patch.dinner < 0 or patch.dinner > 2147483647 or patch.dinner <> trunc(patch.dinner) then
    raise invalid_parameter_value using message = 'Numeric value outside the allowed range';
  end if;

  select
    coalesce(case when btrim(current_row.name) <> '' then current_row.name end, nullif(btrim(patch.name), ''), current_row.name) as name,
    coalesce(case when btrim(current_row.area) <> '' then current_row.area end, nullif(btrim(patch.area), ''), current_row.area) as area,
    coalesce(case when btrim(current_row.genre) <> '' then current_row.genre end, nullif(btrim(patch.genre), ''), current_row.genre) as genre,
    coalesce(case when btrim(current_row.genre_detail) <> '' then current_row.genre_detail end, nullif(btrim(patch.genre_detail), ''), current_row.genre_detail) as genre_detail,
    coalesce(case when btrim(current_row.station) <> '' then current_row.station end, nullif(btrim(patch.station), ''), current_row.station) as station,
    coalesce(case when btrim(current_row.hours) <> '' then current_row.hours end, nullif(btrim(patch.hours), ''), current_row.hours) as hours,
    coalesce(case when btrim(current_row.holiday) <> '' then current_row.holiday end, nullif(btrim(patch.holiday), ''), current_row.holiday) as holiday,
    coalesce(case when btrim(current_row.address) <> '' then current_row.address end, nullif(btrim(patch.address), ''), current_row.address) as address,
    coalesce(current_row.walk, patch.walk) as walk,
    coalesce(current_row.tabelog_rating, patch.tabelog_rating) as tabelog_rating,
    coalesce(current_row.lunch, patch.lunch) as lunch,
    coalesce(current_row.dinner, patch.dinner) as dinner
  into merged;

  if row(current_row.name, current_row.area, current_row.genre, current_row.genre_detail, current_row.station,
      current_row.hours, current_row.holiday, current_row.address, current_row.walk,
      current_row.tabelog_rating, current_row.lunch, current_row.dinner)
    is not distinct from row(merged.name, merged.area, merged.genre, merged.genre_detail, merged.station,
      merged.hours, merged.holiday, merged.address, merged.walk, merged.tabelog_rating, merged.lunch, merged.dinner) then
    return false;
  end if;
  update public.restaurants set
    name = merged.name, area = merged.area, genre = merged.genre, genre_detail = merged.genre_detail,
    station = merged.station, hours = merged.hours, holiday = merged.holiday, address = merged.address,
    walk = merged.walk, tabelog_rating = merged.tabelog_rating, lunch = merged.lunch, dinner = merged.dinner
  where id = p_id;
  return found;
end;
$$;

revoke all on function public.create_restaurant_draft(text) from public, anon, authenticated, service_role;
revoke all on function public.enrich_restaurant(uuid, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.create_restaurant_draft(text) to authenticated;
grant execute on function public.enrich_restaurant(uuid, text, jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
