begin;

alter table restaurant_concierge_private.concierge_daily_usage
  drop constraint concierge_daily_usage_calls_check,
  add constraint concierge_daily_usage_calls_check check (calls between 0 and 300);

alter table restaurant_concierge_private.concierge_user_daily_usage
  drop constraint concierge_user_daily_usage_calls_check,
  add constraint concierge_user_daily_usage_calls_check check (calls between 1 and 50);

-- Only recent reservation times are needed. Daily totals stay in the existing tables.
create table restaurant_concierge_private.concierge_recent_requests (
  reserved_at timestamptz not null
);

alter table restaurant_concierge_private.concierge_recent_requests enable row level security;
revoke all on restaurant_concierge_private.concierge_recent_requests from public, anon, authenticated, service_role;
grant select, insert, delete on restaurant_concierge_private.concierge_recent_requests to service_role;

create or replace function public.reserve_concierge_request(p_user_id uuid, p_user_limit integer, p_total_limit integer)
returns jsonb
language plpgsql security invoker set search_path = ''
as $$
declare
  v_now timestamptz;
  v_day date;
  v_reset timestamptz;
  v_total integer;
  v_user integer;
  v_minute_count integer;
  v_first_request timestamptz;
begin
  if p_user_id is null or p_user_limit is null or p_total_limit is null
     or p_user_limit not between 1 and 50 or p_total_limit not between 1 and 300 then
    raise exception 'Invalid concierge limits';
  end if;

  -- Keep this lock independent of the Pacific date so the minute window spans midnight.
  perform pg_advisory_xact_lock(614078512013006451::bigint);
  v_now := clock_timestamp();
  v_day := (v_now at time zone 'America/Los_Angeles')::date;
  v_reset := (v_day + 1)::timestamp at time zone 'America/Los_Angeles';

  insert into restaurant_concierge_private.concierge_daily_usage (usage_day)
  values (v_day) on conflict do nothing;
  select calls into strict v_total
    from restaurant_concierge_private.concierge_daily_usage where usage_day = v_day for update;

  if v_total >= p_total_limit then
    return jsonb_build_object('code', 'daily_total', 'resetAt', v_reset);
  end if;

  select calls into v_user from restaurant_concierge_private.concierge_user_daily_usage
    where usage_day = v_day and user_id = p_user_id;
  if coalesce(v_user, 0) >= p_user_limit then
    return jsonb_build_object('code', 'daily_user', 'resetAt', v_reset);
  end if;

  delete from restaurant_concierge_private.concierge_recent_requests
    where reserved_at <= v_now - interval '60 seconds';
  select count(*), min(reserved_at) into v_minute_count, v_first_request
    from restaurant_concierge_private.concierge_recent_requests;
  if v_minute_count >= 15 then
    return jsonb_build_object('code', 'minute_total',
      'retryAfterSeconds', greatest(1, ceil(extract(epoch from (v_first_request + interval '60 seconds' - v_now)))::integer));
  end if;

  insert into restaurant_concierge_private.concierge_user_daily_usage as u (usage_day, user_id, calls)
  values (v_day, p_user_id, 1)
  on conflict (usage_day, user_id) do update set calls = u.calls + 1
  returning calls into v_user;
  update restaurant_concierge_private.concierge_daily_usage set calls = v_total + 1 where usage_day = v_day;
  insert into restaurant_concierge_private.concierge_recent_requests (reserved_at) values (v_now);

  if v_total = 0 then
    delete from restaurant_concierge_private.concierge_daily_usage where usage_day < v_day - 30;
  end if;
  return jsonb_build_object('code', 'reserved', 'userRemaining', p_user_limit - v_user, 'resetAt', v_reset);
end;
$$;

revoke all on function public.reserve_concierge_request(uuid, integer, integer) from public, anon, authenticated, service_role;
grant execute on function public.reserve_concierge_request(uuid, integer, integer) to service_role;

commit;
