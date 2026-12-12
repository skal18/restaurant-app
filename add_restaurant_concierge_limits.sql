begin;

create schema restaurant_concierge_private;
revoke all on schema restaurant_concierge_private from public, anon, authenticated, service_role;

create table restaurant_concierge_private.concierge_daily_usage (
  usage_day date primary key,
  calls integer not null default 0 check (calls between 0 and 30)
);

create table restaurant_concierge_private.concierge_user_daily_usage (
  usage_day date not null references restaurant_concierge_private.concierge_daily_usage (usage_day) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  calls integer not null check (calls between 1 and 10),
  primary key (usage_day, user_id)
);

alter table restaurant_concierge_private.concierge_daily_usage enable row level security;
alter table restaurant_concierge_private.concierge_user_daily_usage enable row level security;
revoke all on restaurant_concierge_private.concierge_daily_usage, restaurant_concierge_private.concierge_user_daily_usage
  from public, anon, authenticated, service_role;
grant usage on schema restaurant_concierge_private to service_role;
grant select, insert, update, delete on restaurant_concierge_private.concierge_daily_usage to service_role;
grant select, insert, update on restaurant_concierge_private.concierge_user_daily_usage to service_role;

create function public.reserve_concierge_request(p_user_id uuid, p_user_limit integer, p_total_limit integer)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  -- Match the Gemini project's daily quota reset, including daylight saving time.
  v_day date := (clock_timestamp() at time zone 'America/Los_Angeles')::date;
  v_reset timestamptz := (v_day + 1)::timestamp at time zone 'America/Los_Angeles';
  v_total integer;
  v_user integer;
begin
  if p_user_id is null or p_user_limit is null or p_total_limit is null
     or p_user_limit not between 1 and 10 or p_total_limit not between 1 and 30 then
    raise exception 'Invalid concierge limits';
  end if;

  insert into restaurant_concierge_private.concierge_daily_usage (usage_day)
  values (v_day) on conflict do nothing;

  -- Serialize all reservations for this day, including users without an existing counter.
  select calls into strict v_total
    from restaurant_concierge_private.concierge_daily_usage where usage_day = v_day for update;

  if v_total >= p_total_limit then
    return jsonb_build_object('code', 'daily_total', 'resetAt', v_reset);
  end if;

  insert into restaurant_concierge_private.concierge_user_daily_usage as u (usage_day, user_id, calls)
  values (v_day, p_user_id, 1)
  on conflict (usage_day, user_id) do update set calls = u.calls + 1
    where u.calls < p_user_limit
  returning calls into v_user;

  if not found then
    return jsonb_build_object('code', 'daily_user', 'resetAt', v_reset);
  end if;

  update restaurant_concierge_private.concierge_daily_usage set calls = v_total + 1 where usage_day = v_day;
  if v_total = 0 then
    delete from restaurant_concierge_private.concierge_daily_usage where usage_day < v_day - 30;
  end if;
  return jsonb_build_object('code', 'reserved', 'userRemaining', p_user_limit - v_user, 'resetAt', v_reset);
end;
$$;

revoke all on function public.reserve_concierge_request(uuid, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.reserve_concierge_request(uuid, integer, integer) to service_role;

commit;
