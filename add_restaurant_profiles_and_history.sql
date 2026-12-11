begin;

-- Apply after policies.sql, add_restaurant_photos.sql, add_restaurant_enrichment.sql
-- and the current restaurant field migrations. Existing rows are not backfilled.
-- User IDs also provide a stable key for future restaurant/user ratings or notes.
-- For a Data API worker, use a dedicated Auth account with existing editor permission.
-- An administrator registers its verified Auth UUID in restaurant_private.restaurant_ai_writers
-- with source 'chatgpt_supabase' or 'morning_enrichment'. No accounts are enrolled by this file.
--   insert into restaurant_private.restaurant_ai_writers (user_id, source)
--   values ('<dedicated-auth-user-uuid>', 'morning_enrichment');
-- For a connector or scheduler using a shared administrative SQL login, use ONE SQL transaction:
--   begin;
--   select restaurant_private.set_restaurant_automation_source('chatgpt_supabase');
--   -- Run the actual INSERT or UPDATE here, in the same SQL execution.
--   select restaurant_private.set_restaurant_automation_source(null);
--   commit;
-- Use 'morning_enrichment' for the morning job. 'system_maintenance' is reserved for
-- maintenance. The setter is owner-only and this file does not create a schedule.
create table public.restaurant_user_profiles (
  user_id uuid primary key references auth.users (id) on delete cascade default auth.uid(),
  display_name text not null check (
    char_length(display_name) between 1 and 40
    and display_name = btrim(display_name)
    and display_name ~ '[^[:space:]　]'
    and display_name !~ '[@＠[:cntrl:]]'
  )
);

alter table public.restaurant_user_profiles enable row level security;
revoke all on public.restaurant_user_profiles from public, anon, authenticated, service_role;
grant select on public.restaurant_user_profiles to authenticated;
grant insert (user_id, display_name), update (user_id, display_name) on public.restaurant_user_profiles to authenticated;
create policy restaurant_profiles_read_self on public.restaurant_user_profiles for select to authenticated
  using (user_id = (select auth.uid()));
create policy restaurant_profiles_insert_self on public.restaurant_user_profiles for insert to authenticated
  with check (user_id = (select auth.uid()));
create policy restaurant_profiles_update_self on public.restaurant_user_profiles for update to authenticated
  using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));

-- Both IDs intentionally survive deletion of a user or restaurant.
create table restaurant_private.restaurant_changes (
  event_id bigint generated always as identity primary key,
  restaurant_id uuid not null,
  actor_id uuid,
  database_actor name,
  actor_name_at_change text,
  occurred_at timestamptz not null default clock_timestamp(),
  event_type text not null check (event_type in ('created', 'edited', 'deleted', 'photos')),
  origin text not null,
  automation_source text,
  changes jsonb not null,
  ai_fields text[] not null default '{}',
  check (case
    when origin = 'ai' then coalesce(automation_source in ('chatgpt_supabase', 'morning_enrichment'), false)
    when origin = 'system' then automation_source is not distinct from 'system_maintenance'
    when origin in ('human', 'unattributed') then automation_source is null
    else false
  end)
);
create index restaurant_changes_restaurant_event_idx
  on restaurant_private.restaurant_changes (restaurant_id, event_id desc);
create unique index restaurant_changes_creator_idx
  on restaurant_private.restaurant_changes (restaurant_id) where event_type = 'created';

-- User-entered field flags document declared AI material and never determine the writer.
create table restaurant_private.restaurant_ai_fields (
  transaction_id bigint not null,
  restaurant_id uuid not null,
  fields text[] not null,
  primary key (transaction_id, restaurant_id)
);
create table restaurant_private.restaurant_ai_writers (
  user_id uuid primary key references auth.users (id) on delete cascade,
  source text not null check (source in ('chatgpt_supabase', 'morning_enrichment'))
);
create table restaurant_private.restaurant_automation_transactions (
  transaction_id bigint primary key,
  source text not null check (source in ('chatgpt_supabase', 'morning_enrichment', 'system_maintenance'))
);
alter table restaurant_private.restaurant_changes enable row level security;
alter table restaurant_private.restaurant_ai_fields enable row level security;
alter table restaurant_private.restaurant_ai_writers enable row level security;
alter table restaurant_private.restaurant_automation_transactions enable row level security;
revoke all on restaurant_private.restaurant_changes, restaurant_private.restaurant_ai_fields,
  restaurant_private.restaurant_ai_writers, restaurant_private.restaurant_automation_transactions
  from public, anon, authenticated, service_role;

create function restaurant_private.set_restaurant_automation_source(p_source text)
returns void language plpgsql security invoker set search_path = '' as $$
declare
  current_transaction bigint := txid_current();
begin
  if p_source is null then
    delete from restaurant_private.restaurant_automation_transactions where transaction_id = current_transaction;
    return;
  end if;
  if p_source not in ('chatgpt_supabase', 'morning_enrichment', 'system_maintenance') then
    raise invalid_parameter_value;
  end if;
  -- A missed explicit clear cannot affect another transaction. Prune old committed markers.
  delete from restaurant_private.restaurant_automation_transactions
  where transaction_id < txid_snapshot_xmin(txid_current_snapshot());
  insert into restaurant_private.restaurant_automation_transactions (transaction_id, source)
  values (current_transaction, p_source);
end;
$$;
revoke all on function restaurant_private.set_restaurant_automation_source(text)
  from public, anon, authenticated, service_role;

create function restaurant_private.set_restaurant_ai_fields(p_id uuid, p_fields text[])
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if p_fields is null then
    delete from restaurant_private.restaurant_ai_fields
    where transaction_id = txid_current() and restaurant_id = p_id;
  elsif cardinality(p_fields) > 0 and p_fields <@ array[
    'name', 'area', 'genre', 'genre_detail', 'station', 'walk', 'hours', 'holiday', 'address',
    'lunch', 'dinner', 'tabelog_rating', 'tabelog_url'
  ]::text[] then
    insert into restaurant_private.restaurant_ai_fields (transaction_id, restaurant_id, fields)
    values (txid_current(), p_id, p_fields);
  else
    raise invalid_parameter_value;
  end if;
end;
$$;
revoke all on function restaurant_private.set_restaurant_ai_fields(uuid, text[]) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.set_restaurant_ai_fields(uuid, text[]) to authenticated;

create function restaurant_private.append_restaurant_change(p_id uuid, p_type text, p_changes jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare
  actor uuid := auth.uid();
  actor_name text;
  verified_source text;
  ai text[];
begin
  select ctx.source into verified_source
  from restaurant_private.restaurant_automation_transactions ctx
  where ctx.transaction_id = txid_current();
  if verified_source is null and actor is not null then
    select writer.source into verified_source
    from restaurant_private.restaurant_ai_writers writer where writer.user_id = actor;
  end if;

  select display_name into actor_name from public.restaurant_user_profiles where user_id = actor;
  actor_name := coalesce(actor_name, case verified_source
    when 'chatgpt_supabase' then 'ChatGPTのSupabase連携'
    when 'morning_enrichment' then '毎朝の自動補完'
    when 'system_maintenance' then '管理用処理'
  end);
  if verified_source is null and actor is not null then
    select array_agg(key order by key) into ai
    from restaurant_private.restaurant_ai_fields as ctx
    cross join lateral jsonb_object_keys(p_changes) as item(key)
    where ctx.transaction_id = txid_current() and ctx.restaurant_id = p_id and key = any(ctx.fields);
  end if;

  insert into restaurant_private.restaurant_changes (
    restaurant_id, actor_id, database_actor, actor_name_at_change, event_type, origin, automation_source, changes, ai_fields
  ) values (p_id, actor, case when actor is null then session_user end, actor_name, p_type,
    case when verified_source = 'system_maintenance' then 'system'
      when verified_source is not null then 'ai'
      when actor is not null then 'human' else 'unattributed' end,
    verified_source, p_changes, coalesce(ai, '{}'::text[]));
end;
$$;
revoke all on function restaurant_private.append_restaurant_change(uuid, text, jsonb)
  from public, anon, authenticated, service_role;

create function restaurant_private.record_restaurant_change()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  previous jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) else '{}'::jsonb end;
  current_values jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) else '{}'::jsonb end;
  difference jsonb;
  photos jsonb;
begin
  -- Include editable data only. Future internal columns are not automatically logged.
  select coalesce(jsonb_object_agg(key, jsonb_build_object('before', previous -> key, 'after', current_values -> key)), '{}')
  into difference
  from unnest(array[
    'name', 'rating', 'tabelog_rating', 'area', 'genre', 'station', 'walk', 'lunch', 'dinner', 'noise',
    'scenes', 'hours', 'holiday', 'address', 'tabelog_url', 'notes', 'status', 'actual_cost', 'visit_period',
    'genre_detail', 'muse_details', 'latitude', 'longitude', 'coordinate_source', 'coordinate_precision', 'coordinate_acquired_at'
  ]) as keys(key)
  where coalesce(previous -> key, 'null'::jsonb) <> coalesce(current_values -> key, 'null'::jsonb);

  if tg_op = 'INSERT' then
    perform restaurant_private.append_restaurant_change(new.id, 'created', difference);
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if difference <> '{}'::jsonb then
      perform restaurant_private.append_restaurant_change(new.id, 'edited', difference);
    end if;
    return new;
  end if;

  -- Capture visible photos before the existing ON DELETE CASCADE removes them.
  select jsonb_agg(jsonb_build_object('path', object_path, 'position', position) order by position)
    into photos from public.restaurant_photos where restaurant_id = old.id;
  if photos is not null then
    perform restaurant_private.append_restaurant_change(old.id, 'photos', jsonb_build_object('removed', photos));
  end if;
  perform restaurant_private.append_restaurant_change(old.id, 'deleted', difference);
  return old;
end;
$$;
revoke all on function restaurant_private.record_restaurant_change() from public, anon, authenticated, service_role;
create trigger restaurants_record_creation_and_edits
  after insert or update on public.restaurants for each row execute function restaurant_private.record_restaurant_change();
create trigger restaurants_record_deletion
  before delete on public.restaurants for each row execute function restaurant_private.record_restaurant_change();

-- Keep the existing replacement and Storage rules. Its delete/reinsert strategy is not a change log.
alter function public.replace_restaurant_photos(uuid, text[], text[]) set schema restaurant_private;
revoke all on function restaurant_private.replace_restaurant_photos(uuid, text[], text[])
  from public, anon, authenticated, service_role;

create function restaurant_private.replace_restaurant_photos_and_record(p_restaurant_id uuid, p_previous text[], p_paths text[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  previous_paths text[];
  current_paths text[];
  difference jsonb := '{}';
  added jsonb;
  removed jsonb;
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  perform 1 from public.restaurants where id = p_restaurant_id for update;
  if not found then raise exception 'Restaurant not found'; end if;
  select coalesce(array_agg(object_path order by position), '{}'::text[]) into previous_paths
  from public.restaurant_photos where restaurant_id = p_restaurant_id;
  perform restaurant_private.replace_restaurant_photos(p_restaurant_id, p_previous, p_paths);
  select coalesce(array_agg(object_path order by position), '{}'::text[]) into current_paths
  from public.restaurant_photos where restaurant_id = p_restaurant_id;
  if current_paths = previous_paths then return; end if;

  select jsonb_agg(jsonb_build_object('path', path, 'position', position) order by position) into added
  from unnest(current_paths) with ordinality as photos(path, position) where not (path = any(previous_paths));
  select jsonb_agg(jsonb_build_object('path', path, 'position', position) order by position) into removed
  from unnest(previous_paths) with ordinality as photos(path, position) where not (path = any(current_paths));
  if added is not null then difference := difference || jsonb_build_object('added', added); end if;
  if removed is not null then difference := difference || jsonb_build_object('removed', removed); end if;
  if array(select path from unnest(previous_paths) as previous(path) where path = any(current_paths))
    is distinct from array(select path from unnest(current_paths) as current_order(path) where path = any(previous_paths)) then
    difference := difference || jsonb_build_object('reordered', true);
  end if;
  perform restaurant_private.append_restaurant_change(p_restaurant_id, 'photos', difference);
end;
$$;
revoke all on function restaurant_private.replace_restaurant_photos_and_record(uuid, text[], text[])
  from public, anon, authenticated, service_role;
grant execute on function restaurant_private.replace_restaurant_photos_and_record(uuid, text[], text[]) to authenticated;

create function public.replace_restaurant_photos(p_restaurant_id uuid, p_previous text[], p_paths text[])
returns void language sql security invoker set search_path = '' as $$
  select restaurant_private.replace_restaurant_photos_and_record(p_restaurant_id, p_previous, p_paths);
$$;
revoke all on function public.replace_restaurant_photos(uuid, text[], text[]) from public, anon, authenticated, service_role;
grant execute on function public.replace_restaurant_photos(uuid, text[], text[]) to authenticated;

create function public.enrich_restaurant_from_ai(p_id uuid, p_url text, p_fields jsonb)
returns boolean language plpgsql security invoker set search_path = '' as $$
declare
  changed boolean;
begin
  if jsonb_typeof(p_fields) is distinct from 'object' then raise invalid_parameter_value; end if;
  perform restaurant_private.set_restaurant_ai_fields(p_id, array(select jsonb_object_keys(p_fields)));
  changed := public.enrich_restaurant(p_id, p_url, p_fields);
  perform restaurant_private.set_restaurant_ai_fields(p_id, null);
  return changed;
end;
$$;
revoke all on function public.enrich_restaurant_from_ai(uuid, text, jsonb) from public, anon, authenticated, service_role;
grant execute on function public.enrich_restaurant_from_ai(uuid, text, jsonb) to authenticated;

create function public.create_restaurant_from_ai(p_record jsonb, p_ai_fields text[])
returns public.restaurants language plpgsql security invoker set search_path = '' as $$
declare
  restaurant_id uuid := gen_random_uuid();
  saved public.restaurants;
begin
  if jsonb_typeof(p_record) is distinct from 'object' then raise invalid_parameter_value; end if;
  perform restaurant_private.set_restaurant_ai_fields(restaurant_id, p_ai_fields);
  -- Preserve the normal form's fields and defaults; no IDs, timestamps, or metadata are accepted.
  insert into public.restaurants (
    id, name, rating, tabelog_rating, tabelog_url, area, genre, genre_detail, station, walk, lunch, dinner, noise,
    scenes, hours, holiday, address, notes, status, actual_cost, visit_period, latitude, longitude
  )
  select restaurant_id, r.name, r.rating, r.tabelog_rating, r.tabelog_url, r.area, r.genre, r.genre_detail, r.station, r.walk,
    r.lunch, r.dinner, r.noise, coalesce(r.scenes, '{}'::text[]), r.hours, r.holiday, r.address, r.notes,
    coalesce(r.status, 'wishlist'), r.actual_cost, r.visit_period, r.latitude, r.longitude
  from jsonb_populate_record(null::public.restaurants, p_record) as r
  returning * into saved;
  perform restaurant_private.set_restaurant_ai_fields(restaurant_id, null);
  return saved;
end;
$$;
revoke all on function public.create_restaurant_from_ai(jsonb, text[]) from public, anon, authenticated, service_role;
grant execute on function public.create_restaurant_from_ai(jsonb, text[]) to authenticated;

-- Public projection contains display names only, never user IDs or detailed history.
create function restaurant_private.restaurant_activity_summaries(p_ids uuid[])
returns table (restaurant_id uuid, creator_name text, creator_recorded boolean,
               editor_name text, editor_recorded boolean, edited_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select r.id, coalesce(creator.display_name, case when creation.automation_source is not null then creation.actor_name_at_change end),
    creation.actor_id is not null or creation.automation_source is not null,
    coalesce(editor.display_name, case when edited.automation_source is not null then edited.actor_name_at_change end),
    edited.actor_id is not null or edited.automation_source is not null, edited.occurred_at
  from public.restaurants as r
  left join restaurant_private.restaurant_changes as creation
    on creation.restaurant_id = r.id and creation.event_type = 'created'
  left join public.restaurant_user_profiles as creator on creator.user_id = creation.actor_id
  left join lateral (
    select h.actor_id, h.occurred_at, h.actor_name_at_change, h.automation_source from restaurant_private.restaurant_changes as h
    where h.restaurant_id = r.id and h.event_type in ('edited', 'photos')
    order by h.event_id desc limit 1
  ) as edited on true
  left join public.restaurant_user_profiles as editor on editor.user_id = edited.actor_id
  where r.id = any(p_ids);
$$;
revoke all on function restaurant_private.restaurant_activity_summaries(uuid[]) from public, anon, authenticated, service_role;
-- The private schema is only granted to authenticated. Grant entry via the public API
-- without granting anonymous callers USAGE on the private schema.
grant execute on function restaurant_private.restaurant_activity_summaries(uuid[]) to anon, authenticated;

create function public.restaurant_activity_summaries(p_ids uuid[])
returns table (restaurant_id uuid, creator_name text, creator_recorded boolean,
               editor_name text, editor_recorded boolean, edited_at timestamptz)
language sql stable security invoker set search_path = ''
begin atomic
  select * from restaurant_private.restaurant_activity_summaries(p_ids);
end;
revoke all on function public.restaurant_activity_summaries(uuid[]) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_activity_summaries(uuid[]) to anon, authenticated;

create function restaurant_private.read_restaurant_history(p_id uuid, p_before bigint default null)
returns table (event_id bigint, occurred_at timestamptz, event_type text, origin text,
               actor_name text, actor_recorded boolean, changes jsonb, ai_fields text[], automation_source text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  return query
    select h.event_id, h.occurred_at, h.event_type, h.origin, coalesce(h.actor_name_at_change, profile.display_name),
      h.actor_id is not null, h.changes, h.ai_fields, h.automation_source
    from restaurant_private.restaurant_changes h
    left join public.restaurant_user_profiles profile on profile.user_id = h.actor_id
    where h.restaurant_id = p_id and (p_before is null or h.event_id < p_before)
    order by h.event_id desc limit 21;
end;
$$;
revoke all on function restaurant_private.read_restaurant_history(uuid, bigint) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.read_restaurant_history(uuid, bigint) to authenticated;

create function public.restaurant_edit_history(p_id uuid, p_before bigint default null)
returns table (event_id bigint, occurred_at timestamptz, event_type text, origin text,
               actor_name text, actor_recorded boolean, changes jsonb, ai_fields text[], automation_source text)
language sql stable security invoker set search_path = '' as $$
  select * from restaurant_private.read_restaurant_history(p_id, p_before);
$$;
revoke all on function public.restaurant_edit_history(uuid, bigint) from public, anon, authenticated, service_role;
grant execute on function public.restaurant_edit_history(uuid, bigint) to authenticated;

notify pgrst, 'reload schema';
commit;
