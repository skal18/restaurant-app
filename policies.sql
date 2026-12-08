begin;

-- schema.sql の実行後、Supabase SQL Editor などで管理者として実行する。
create schema if not exists restaurant_private;
revoke all privileges on schema restaurant_private from public, anon, authenticated, service_role;
grant usage on schema restaurant_private to authenticated;

-- 許可する Auth ユーザーを管理者が登録する。初期状態は空。
create table restaurant_private.restaurant_editors (
  user_id uuid primary key references auth.users (id) on delete cascade
);

alter table restaurant_private.restaurant_editors enable row level security;
revoke all privileges on table restaurant_private.restaurant_editors
  from public, anon, authenticated, service_role;

-- 許可リストそのものを公開せず、呼び出し元のユーザーIDの登録有無だけを返す。
create function restaurant_private.is_restaurant_editor()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from restaurant_private.restaurant_editors
    where user_id = (select auth.uid())
  );
$$;

revoke all privileges on function restaurant_private.is_restaurant_editor()
  from public, anon, authenticated, service_role;
grant execute on function restaurant_private.is_restaurant_editor() to authenticated;

alter table public.restaurants enable row level security;
revoke all privileges on table public.restaurants from public, anon, authenticated, service_role;
grant select on table public.restaurants to anon, authenticated;
grant insert, update, delete on table public.restaurants to authenticated;

create policy restaurants_read
  on public.restaurants for select
  to anon, authenticated
  using (true);

create policy restaurants_insert
  on public.restaurants for insert
  to authenticated
  with check ((select restaurant_private.is_restaurant_editor()));

create policy restaurants_update
  on public.restaurants for update
  to authenticated
  using ((select restaurant_private.is_restaurant_editor()))
  with check ((select restaurant_private.is_restaurant_editor()));

create policy restaurants_delete
  on public.restaurants for delete
  to authenticated
  using ((select restaurant_private.is_restaurant_editor()));

commit;

-- 管理者が編集を許可する例。UUID は Authentication > Users の実際の User UID に置き換える。
-- insert into restaurant_private.restaurant_editors (user_id)
-- values ('00000000-0000-0000-0000-000000000000') on conflict (user_id) do nothing;
