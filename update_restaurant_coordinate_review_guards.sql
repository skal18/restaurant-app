begin;

-- Apply after add_restaurant_coordinate_provenance.sql. Keep the existing RPC privileges.
create or replace function public.apply_restaurant_coordinate_review(p_candidates jsonb)
returns jsonb language plpgsql security invoker set search_path = '' as $$
declare
  candidate_count integer;
  updated_count integer;
begin
  if not restaurant_private.is_restaurant_editor() then raise insufficient_privilege; end if;
  if jsonb_typeof(p_candidates) is distinct from 'array' then raise invalid_parameter_value; end if;
  candidate_count := jsonb_array_length(p_candidates);
  if candidate_count = 0 then raise invalid_parameter_value; end if;

  -- A recorded null differs from a missing snapshot field in an older file.
  if exists (
    select 1 from jsonb_array_elements(p_candidates) as c(item)
    where jsonb_typeof(c.item) is distinct from 'object'
      or jsonb_typeof(c.item->'id') is distinct from 'string'
      or jsonb_typeof(c.item->'address') is distinct from 'string'
      or coalesce(jsonb_typeof(c.item->'name'), '') not in ('string', 'null')
      or coalesce(jsonb_typeof(c.item->'tabelog_url'), '') not in ('string', 'null')
  ) then
    raise invalid_parameter_value using message = 'A complete restaurant identity snapshot is required';
  end if;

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

  -- PostgreSQL rechecks these conditions under the row lock after a concurrent change.
  update public.restaurants as r
  set latitude = c.latitude, longitude = c.longitude, coordinate_source = c.coordinate_source,
      coordinate_precision = c.coordinate_precision, coordinate_acquired_at = c.coordinate_acquired_at
  from jsonb_to_recordset(p_candidates) as c(
    id uuid, address text, name text, tabelog_url text, latitude double precision, longitude double precision,
    coordinate_source text, coordinate_precision text, coordinate_acquired_at timestamptz
  )
  where r.id = c.id and r.address = c.address
    and r.name is not distinct from c.name and r.tabelog_url is not distinct from c.tabelog_url
    and r.latitude is null and r.longitude is null and r.coordinate_source is null
    and r.coordinate_precision is null and r.coordinate_acquired_at is null;
  get diagnostics updated_count = row_count;
  return jsonb_build_object('applied', updated_count, 'skipped', candidate_count - updated_count);
end;
$$;

notify pgrst, 'reload schema';
commit;
