begin;

create table public.restaurant_user_records (
  restaurant_id uuid not null constraint restaurant_user_records_restaurant_fk
    references public.restaurants(id) on delete restrict,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  status text not null default 'wishlist' check (status in ('visited', 'wishlist')),
  rating numeric check (rating between 0 and 5 and rating = trunc(rating, 1)),
  notes text,
  actual_cost integer check (actual_cost >= 0),
  visit_period text check (visit_period in ('lunch', 'dinner', 'other')),
  visited_on date check (isfinite(visited_on) and visited_on between date '0001-01-01' and date '9999-12-31'),
  share_notes boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (restaurant_id, user_id)
);

create index restaurant_user_records_owner_idx on public.restaurant_user_records (user_id, restaurant_id);
create index restaurant_user_records_shared_idx on public.restaurant_user_records (restaurant_id, user_id)
where rating is not null or actual_cost is not null or (share_notes and nullif(btrim(notes), '') is not null);

alter table public.restaurant_user_records enable row level security;
revoke all on public.restaurant_user_records from public, anon, authenticated, service_role;
grant select, delete on public.restaurant_user_records to authenticated;
grant insert (restaurant_id, user_id, status, rating, notes, actual_cost, visit_period, visited_on, share_notes),
      update (restaurant_id, user_id, status, rating, notes, actual_cost, visit_period, visited_on, share_notes)
  on public.restaurant_user_records to authenticated;
create policy restaurant_user_records_select on public.restaurant_user_records for select to authenticated
  using (user_id = (select auth.uid()));
create policy restaurant_user_records_insert on public.restaurant_user_records for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy restaurant_user_records_update on public.restaurant_user_records for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy restaurant_user_records_delete on public.restaurant_user_records for delete to authenticated
  using (user_id = (select auth.uid()));

create function restaurant_private.prepare_restaurant_user_record_update()
returns trigger language plpgsql set search_path = '' as $$
begin
  if (new.restaurant_id, new.user_id) is distinct from (old.restaurant_id, old.user_id) then
    raise exception 'Restaurant record identity is immutable' using errcode = '23514';
  end if;
  new.updated_at := statement_timestamp();
  return new;
end;
$$;
revoke all on function restaurant_private.prepare_restaurant_user_record_update() from public, anon, authenticated, service_role;
create trigger restaurant_user_records_prepare_update
  before update on public.restaurant_user_records for each row
  execute function restaurant_private.prepare_restaurant_user_record_update();

-- Both API projections require the underlying restaurant to be publicly readable,
-- as defined by the existing restaurant SELECT policy.
create function restaurant_private.restaurant_rating_summaries(p_ids uuid[])
returns table (restaurant_id uuid, average_rating numeric, rating_count bigint)
language sql stable security definer set search_path = '' as $$
  select r.restaurant_id, round(avg(r.rating), 1), count(*)
  from public.restaurant_user_records as r
  where r.restaurant_id = any(p_ids) and r.rating is not null
  group by r.restaurant_id;
$$;
revoke all on function restaurant_private.restaurant_rating_summaries(uuid[]) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.restaurant_rating_summaries(uuid[]) to anon, authenticated;

create function public.restaurant_rating_summaries(p_ids uuid[])
returns table (restaurant_id uuid, average_rating numeric, rating_count bigint)
language sql stable security invoker set search_path = ''
begin atomic
  select s.* from restaurant_private.restaurant_rating_summaries(p_ids) as s
  join public.restaurants as r on r.id = s.restaurant_id;
end;
revoke all on function public.restaurant_rating_summaries(uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_rating_summaries(uuid[]) to anon, authenticated;

create function restaurant_private.restaurant_shared_reviews(p_id uuid, p_offset integer)
returns table (display_name text, rating numeric, notes text, actual_cost integer, visit_period text, is_mine boolean)
language sql stable security definer set search_path = '' as $$
  select p.display_name, r.rating,
    case when r.share_notes then nullif(btrim(r.notes), '') end,
    r.actual_cost, case when r.actual_cost is not null then r.visit_period end,
    r.user_id = (select auth.uid())
  from public.restaurant_user_records as r
  left join public.restaurant_user_profiles as p on p.user_id = r.user_id
  where (select auth.uid()) is not null and r.restaurant_id = p_id
    and (r.rating is not null or r.actual_cost is not null or (r.share_notes and nullif(btrim(r.notes), '') is not null))
  order by r.user_id
  limit 21 offset greatest(p_offset, 0);
$$;
revoke all on function restaurant_private.restaurant_shared_reviews(uuid, integer) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.restaurant_shared_reviews(uuid, integer) to authenticated;

create function public.restaurant_shared_reviews(p_id uuid, p_offset integer default 0)
returns table (display_name text, rating numeric, notes text, actual_cost integer, visit_period text, is_mine boolean)
language sql stable security invoker set search_path = ''
begin atomic
  select s.* from restaurant_private.restaurant_shared_reviews(p_id, p_offset) as s
  where exists (select 1 from public.restaurants where id = p_id);
end;
revoke all on function public.restaurant_shared_reviews(uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_shared_reviews(uuid, integer) to authenticated;

-- Preserve the original values under an owner-only administrative schema.
-- Archive rows deliberately survive restaurant deletion.
create table restaurant_private.legacy_restaurant_user_records (
  restaurant_id uuid primary key,
  restaurant_name text,
  rating numeric,
  notes text,
  actual_cost integer,
  visit_period text,
  original_status text not null,
  raw_visit_date jsonb,
  raw_revisit jsonb,
  archived_at timestamptz not null default now(),
  migrated_user_id uuid,
  migrated_at timestamptz
);
revoke all on restaurant_private.legacy_restaurant_user_records from public, anon, authenticated, service_role;

lock table public.restaurants in access exclusive mode;
insert into restaurant_private.legacy_restaurant_user_records (
  restaurant_id, restaurant_name, rating, notes, actual_cost, visit_period, original_status, raw_visit_date, raw_revisit
)
select id, name, rating, notes, actual_cost, visit_period, status, muse_details->'visitDate', muse_details->'revisit'
from public.restaurants;

alter table public.restaurants disable trigger restaurants_record_creation_and_edits;
alter table public.restaurants disable trigger restaurants_set_updated_at;
update public.restaurants
set rating = null, notes = null, actual_cost = null, visit_period = null, status = 'wishlist',
    muse_details = muse_details - 'visitDate' - 'revisit'
where rating is not null or notes is not null or actual_cost is not null or visit_period is not null
  or status <> 'wishlist' or muse_details ?| array['visitDate', 'revisit'];
alter table public.restaurants enable trigger restaurants_set_updated_at;
alter table public.restaurants enable trigger restaurants_record_creation_and_edits;

alter table public.restaurants add constraint restaurants_personal_values_separated check (
  rating is null and notes is null and actual_cost is null and visit_period is null and status = 'wishlist'
  and not coalesce(muse_details ?| array['visitDate', 'revisit'], false)
);

-- Leave stored audit events intact. Hide legacy personal values from the
-- shared edit-history API, including nested values from the Muse import.
create or replace function restaurant_private.read_restaurant_history(p_id uuid, p_before bigint default null)
returns table (event_id bigint, occurred_at timestamptz, event_type text, origin text,
               actor_name text, actor_recorded boolean, changes jsonb, ai_fields text[], automation_source text)
language plpgsql stable security definer set search_path = '' as $$
declare
  personal_keys constant text[] := array['rating', 'notes', 'status', 'actual_cost', 'visit_period'];
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  return query
    select h.event_id, h.occurred_at, h.event_type, h.origin, coalesce(h.actor_name_at_change, profile.display_name),
      h.actor_id is not null,
      (h.changes - personal_keys - 'muse_details')
        || case when clean.before_value is distinct from clean.after_value
                then jsonb_build_object('muse_details', jsonb_build_object('before', clean.before_value, 'after', clean.after_value))
                else '{}'::jsonb end,
      array(select field from unnest(h.ai_fields) as fields(field) where not (field = any(personal_keys))),
      h.automation_source
    from restaurant_private.restaurant_changes as h
    left join public.restaurant_user_profiles as profile on profile.user_id = h.actor_id
    cross join lateral (
      select
        case when jsonb_typeof(h.changes #> '{muse_details,before}') = 'object'
             then nullif((h.changes #> '{muse_details,before}') - 'visitDate' - 'revisit', '{}'::jsonb) end as before_value,
        case when jsonb_typeof(h.changes #> '{muse_details,after}') = 'object'
             then nullif((h.changes #> '{muse_details,after}') - 'visitDate' - 'revisit', '{}'::jsonb) end as after_value
    ) as clean
    where h.restaurant_id = p_id and (p_before is null or h.event_id < p_before)
    order by h.event_id desc limit 21;
end;
$$;

-- Called by the database administrator after confirming the restaurant and owner.
create function restaurant_private.migrate_legacy_restaurant_record(p_restaurant_id uuid, p_user_id uuid)
returns text language plpgsql set search_path = '' as $$
declare
  legacy restaurant_private.legacy_restaurant_user_records%rowtype;
  raw_date text;
  visit_date date;
begin
  select * into legacy from restaurant_private.legacy_restaurant_user_records
  where restaurant_id = p_restaurant_id for update;
  if not found then return 'no_archive'; end if;
  if legacy.migrated_at is not null then
    if legacy.migrated_user_id = p_user_id then return 'already_migrated'; end if;
    return 'mapped_to_another_user';
  end if;
  if not exists (select 1 from auth.users where id = p_user_id) then return 'user_not_found'; end if;
  if not exists (select 1 from public.restaurants where id = p_restaurant_id for key share) then
    return 'restaurant_not_found';
  end if;

  raw_date := legacy.raw_visit_date #>> '{}';
  if raw_date ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' then
    begin
      visit_date := raw_date::date;
    exception when datetime_field_overflow or invalid_datetime_format then
      visit_date := null;
    end;
  end if;
  insert into public.restaurant_user_records (
    restaurant_id, user_id, status, rating, notes, actual_cost, visit_period, visited_on
  ) values (
    p_restaurant_id, p_user_id, legacy.original_status, legacy.rating, legacy.notes,
    legacy.actual_cost, legacy.visit_period, visit_date
  ) on conflict (restaurant_id, user_id) do nothing;
  if not found then return 'record_exists'; end if;

  update restaurant_private.legacy_restaurant_user_records
  set migrated_user_id = p_user_id, migrated_at = now() where restaurant_id = p_restaurant_id;
  return 'migrated';
end;
$$;
revoke all on function restaurant_private.migrate_legacy_restaurant_record(uuid, uuid) from public, anon, authenticated, service_role;

notify pgrst, 'reload schema';
commit;
