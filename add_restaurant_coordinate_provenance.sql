begin;

-- Apply after add_restaurant_coordinates.sql (or when latitude and longitude already exist).
alter table public.restaurants
  add column coordinate_source text,
  add column coordinate_precision text,
  add column coordinate_acquired_at timestamptz,
  add constraint restaurants_coordinate_provenance check ((
    (coordinate_source is null and coordinate_precision is null and coordinate_acquired_at is null)
    or (
      coordinate_source = 'manual' and coordinate_acquired_at is not null
      and ((latitude is null and longitude is null and coordinate_precision is null)
        or (latitude is not null and longitude is not null and coordinate_precision = 'manual_unspecified'))
    )
    or (
      coordinate_source = 'address_base_registry' and coordinate_acquired_at is not null
      and latitude is not null and longitude is not null
      and coordinate_precision in ('basic_number_reference_point', 'residence_number_reference_point')
    )
  ) is true);

create function restaurant_private.record_restaurant_coordinate_edit()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.latitude is not distinct from old.latitude and new.longitude is not distinct from old.longitude then
      return new;
    end if;
    if old.latitude is null and old.longitude is null and old.coordinate_source is null
        and new.coordinate_source = 'address_base_registry' then
      return new;
    end if;
  elsif new.latitude is null and new.longitude is null then
    return new;
  end if;

  -- A deliberate clear is also a manual decision and prevents future automatic fills.
  new.coordinate_source := 'manual';
  new.coordinate_precision := case when new.latitude is not null then 'manual_unspecified' end;
  new.coordinate_acquired_at := statement_timestamp();
  return new;
end;
$$;

revoke all on function restaurant_private.record_restaurant_coordinate_edit()
  from public, anon, authenticated, service_role;

create trigger restaurants_record_coordinate_edit
before insert or update of latitude, longitude on public.restaurants
for each row execute function restaurant_private.record_restaurant_coordinate_edit();

create function public.apply_restaurant_coordinate_review(p_candidates jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  candidate_count integer;
  updated_count integer;
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if jsonb_typeof(p_candidates) is distinct from 'array' then raise invalid_parameter_value; end if;
  candidate_count := jsonb_array_length(p_candidates);
  if candidate_count = 0 then raise invalid_parameter_value; end if;

  if exists (
    select 1 from jsonb_to_recordset(p_candidates) as c(
      id uuid, address text, latitude double precision, longitude double precision,
      coordinate_source text, coordinate_precision text, coordinate_acquired_at timestamptz
    )
    where c.id is null or nullif(btrim(c.address), '') is null
      or (c.latitude between 20 and 46 and c.longitude between 122 and 154) is not true
      or c.coordinate_source is distinct from 'address_base_registry'
      or (c.coordinate_precision in ('basic_number_reference_point', 'residence_number_reference_point')) is not true
      or c.coordinate_acquired_at is null or not isfinite(c.coordinate_acquired_at)
  ) or exists (
    select c.id from jsonb_to_recordset(p_candidates) as c(id uuid)
    group by c.id having count(*) > 1
  ) then
    raise invalid_parameter_value;
  end if;

  -- This predicate is rechecked under the row lock if a concurrent edit changes the row.
  update public.restaurants as r
  set latitude = c.latitude, longitude = c.longitude, coordinate_source = c.coordinate_source,
      coordinate_precision = c.coordinate_precision, coordinate_acquired_at = c.coordinate_acquired_at
  from jsonb_to_recordset(p_candidates) as c(
    id uuid, address text, latitude double precision, longitude double precision,
    coordinate_source text, coordinate_precision text, coordinate_acquired_at timestamptz
  )
  where r.id = c.id and r.address = c.address
    and r.latitude is null and r.longitude is null and r.coordinate_source is null;
  get diagnostics updated_count = row_count;
  return jsonb_build_object('applied', updated_count, 'skipped', candidate_count - updated_count);
end;
$$;

revoke all on function public.apply_restaurant_coordinate_review(jsonb)
  from public, anon, authenticated, service_role;
grant execute on function public.apply_restaurant_coordinate_review(jsonb) to authenticated;

notify pgrst, 'reload schema';
commit;
