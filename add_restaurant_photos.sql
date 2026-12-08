begin;

-- schema.sql と policies.sql の適用後、SQL Editor で管理者として実行する。
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('restaurant-photos', 'restaurant-photos', false, 2097152, array['image/webp', 'image/jpeg']);

create table public.restaurant_photos (
  restaurant_id uuid not null references public.restaurants (id) on delete cascade,
  object_path text primary key check (object_path like restaurant_id::text || '/%'),
  position integer not null check (position between 1 and 10),
  unique (restaurant_id, position)
);

alter table public.restaurant_photos enable row level security;
revoke all on table public.restaurant_photos from public, anon, authenticated, service_role;
grant select on table public.restaurant_photos to anon, authenticated;
create policy restaurant_photos_read on public.restaurant_photos for select to anon, authenticated using (true);

-- 予約中のファイルは期限後に、写真や店舗の削除で不要になったファイルは直ちに削除できる。
create table restaurant_private.restaurant_photo_jobs (
  object_path text primary key,
  restaurant_id uuid not null,
  reserved_by uuid,
  ready_at timestamptz not null
);

alter table restaurant_private.restaurant_photo_jobs enable row level security;
revoke all on restaurant_private.restaurant_photo_jobs from public, anon, authenticated, service_role;

create function restaurant_private.photo_job_allows_upload(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select restaurant_private.is_restaurant_editor() and exists (
    select 1 from restaurant_private.restaurant_photo_jobs j
    where j.object_path = p_path and j.reserved_by = auth.uid() and j.ready_at > statement_timestamp()
  );
$$;

create function restaurant_private.photo_job_allows_cleanup(p_path text)
returns boolean language sql stable security definer set search_path = '' as $$
  select restaurant_private.is_restaurant_editor() and exists (
    select 1 from restaurant_private.restaurant_photo_jobs j
    where j.object_path = p_path and j.ready_at <= statement_timestamp()
  ) and not exists (select 1 from public.restaurant_photos p where p.object_path = p_path);
$$;

revoke all on function restaurant_private.photo_job_allows_upload(text) from public, anon, authenticated, service_role;
revoke all on function restaurant_private.photo_job_allows_cleanup(text) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.photo_job_allows_upload(text) to authenticated;
grant execute on function restaurant_private.photo_job_allows_cleanup(text) to authenticated;

create policy restaurant_storage_read on storage.objects for select to anon, authenticated using (
  bucket_id = 'restaurant-photos' and exists (
    select 1 from public.restaurant_photos p where p.object_path = storage.objects.name
  )
);
create policy restaurant_storage_read_cleanup on storage.objects for select to authenticated using (
  bucket_id = 'restaurant-photos' and restaurant_private.photo_job_allows_cleanup(name)
);
create policy restaurant_storage_insert on storage.objects for insert to authenticated with check (
  bucket_id = 'restaurant-photos' and restaurant_private.photo_job_allows_upload(name)
);
create policy restaurant_storage_delete on storage.objects for delete to authenticated using (
  bucket_id = 'restaurant-photos' and restaurant_private.photo_job_allows_cleanup(name)
);

create function restaurant_private.queue_removed_restaurant_photo()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  insert into restaurant_private.restaurant_photo_jobs (object_path, restaurant_id, ready_at)
  values (old.object_path, old.restaurant_id, statement_timestamp())
  on conflict (object_path) do update set reserved_by = null, ready_at = excluded.ready_at;
  return old;
end;
$$;

revoke all on function restaurant_private.queue_removed_restaurant_photo() from public, anon, authenticated, service_role;
create trigger queue_removed_restaurant_photo
after delete on public.restaurant_photos
for each row execute function restaurant_private.queue_removed_restaurant_photo();

create function restaurant_private.queue_unfinished_restaurant_photos()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  update restaurant_private.restaurant_photo_jobs
  set reserved_by = null, ready_at = statement_timestamp()
  where restaurant_id = old.id and reserved_by is not null;
  return old;
end;
$$;

revoke all on function restaurant_private.queue_unfinished_restaurant_photos() from public, anon, authenticated, service_role;
create trigger queue_unfinished_restaurant_photos
after delete on public.restaurants
for each row execute function restaurant_private.queue_unfinished_restaurant_photos();

create function public.reserve_restaurant_photo(p_restaurant_id uuid, p_extension text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  photo_path text;
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if p_extension is null or p_extension not in ('webp', 'jpg') then raise exception 'Unsupported image format'; end if;
  perform 1 from public.restaurants where id = p_restaurant_id for update;
  if not found then raise exception 'Restaurant not found'; end if;
  if (select count(*) from restaurant_private.restaurant_photo_jobs
      where restaurant_id = p_restaurant_id and ready_at > statement_timestamp()) >= 10 then
    raise exception 'Too many pending uploads';
  end if;
  photo_path := p_restaurant_id::text || '/' || gen_random_uuid()::text || '.' || p_extension;
  insert into restaurant_private.restaurant_photo_jobs (object_path, restaurant_id, reserved_by, ready_at)
  values (photo_path, p_restaurant_id, auth.uid(), statement_timestamp() + interval '1 hour');
  return photo_path;
end;
$$;

create function public.replace_restaurant_photos(p_restaurant_id uuid, p_previous text[], p_paths text[])
returns void language plpgsql security definer set search_path = '' as $$
declare
  current_paths text[];
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if p_paths is null or cardinality(p_paths) > 10
     or (select count(distinct path) from unnest(p_paths) as paths(path)) <> cardinality(p_paths) then
    raise exception 'Expected at most ten distinct photo paths';
  end if;
  perform 1 from public.restaurants where id = p_restaurant_id for update;
  if not found then raise exception 'Restaurant not found'; end if;

  select coalesce(array_agg(object_path order by position), '{}'::text[]) into current_paths
  from public.restaurant_photos where restaurant_id = p_restaurant_id;
  if current_paths = p_paths then return; end if;
  if current_paths is distinct from p_previous then
    raise exception 'Photo order was changed by another editor';
  end if;

  perform 1 from restaurant_private.restaurant_photo_jobs j
  where j.object_path = any(p_paths) for update;
  if exists (
    select 1 from unnest(p_paths) as paths(path)
    where not (path = any(current_paths)) and (
      not exists (
        select 1 from restaurant_private.restaurant_photo_jobs j
        where j.object_path = path and j.restaurant_id = p_restaurant_id
          and j.reserved_by = auth.uid() and j.ready_at > clock_timestamp()
      )
      or not exists (
        select 1 from storage.objects o where o.bucket_id = 'restaurant-photos' and o.name = path
      )
    )
  ) then raise exception 'Some photos have not been uploaded or their reservations expired'; end if;

  delete from public.restaurant_photos where restaurant_id = p_restaurant_id;
  insert into public.restaurant_photos (restaurant_id, object_path, position)
  select p_restaurant_id, path, ordinality::integer from unnest(p_paths) with ordinality as paths(path, ordinality);
  delete from restaurant_private.restaurant_photo_jobs where object_path = any(p_paths);
end;
$$;

-- Storage API が実ファイルを削除した後にだけ、削除予約を取り除く。
create function public.restaurant_photo_cleanup(p_abandon text[] default '{}', p_finished text[] default '{}')
returns text[] language plpgsql security definer set search_path = '' as $$
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  update restaurant_private.restaurant_photo_jobs
  set reserved_by = null, ready_at = statement_timestamp()
  where object_path = any(p_abandon) and reserved_by = auth.uid();

  delete from restaurant_private.restaurant_photo_jobs j
  where j.object_path = any(p_finished) and j.ready_at <= statement_timestamp()
    and not exists (select 1 from storage.objects o where o.bucket_id = 'restaurant-photos' and o.name = j.object_path);

  return array(
    select j.object_path from restaurant_private.restaurant_photo_jobs j
    where j.ready_at <= statement_timestamp()
      and not exists (select 1 from public.restaurant_photos p where p.object_path = j.object_path)
    order by j.ready_at, j.object_path limit 30
  );
end;
$$;

revoke all on function public.reserve_restaurant_photo(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.replace_restaurant_photos(uuid, text[], text[]) from public, anon, authenticated, service_role;
revoke all on function public.restaurant_photo_cleanup(text[], text[]) from public, anon, authenticated, service_role;
grant execute on function public.reserve_restaurant_photo(uuid, text) to authenticated;
grant execute on function public.replace_restaurant_photos(uuid, text[], text[]) to authenticated;
grant execute on function public.restaurant_photo_cleanup(text[], text[]) to authenticated;

notify pgrst, 'reload schema';
commit;
