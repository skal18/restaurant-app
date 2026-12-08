begin;

-- schema.sql と policies.sql を適用済みの環境で、管理者として実行する。
-- RLS ポリシーが参照する非公開スキーマと、その許可リストはそのまま使う。
grant usage on schema restaurant_private to authenticated;
grant execute on function restaurant_private.is_restaurant_editor() to authenticated;

-- Data API は public の入口を呼び出す。本人が編集可能かどうかだけを返す。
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

-- REST API が新しい関数定義を認識できるようにする。
notify pgrst, 'reload schema';

commit;
