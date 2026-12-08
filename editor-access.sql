begin;

-- policies.sql の適用後に実行する。ログイン中の本人の権限だけを返す。
create or replace function public.can_edit_restaurants()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select restaurant_private.is_restaurant_editor();
$$;

revoke all privileges on function public.can_edit_restaurants()
  from public, anon, authenticated, service_role;
grant execute on function public.can_edit_restaurants() to authenticated;

notify pgrst, 'reload schema';

commit;
