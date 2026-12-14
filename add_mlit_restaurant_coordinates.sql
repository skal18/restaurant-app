begin;

-- Apply after coordinate provenance and profiles/edit history. The GSI migration is optional.
alter table public.restaurants
  add column coordinate_dataset_file text,
  drop constraint restaurants_coordinate_provenance,
  add constraint restaurants_coordinate_provenance check ((
    (coordinate_source is null and coordinate_precision is null and coordinate_acquired_at is null)
    or (coordinate_source = 'manual' and coordinate_acquired_at is not null
      and ((latitude is null and longitude is null and coordinate_precision is null)
        or (latitude is not null and longitude is not null and coordinate_precision = 'manual_unspecified')))
    or (latitude is not null and longitude is not null and coordinate_acquired_at is not null
      and ((coordinate_source = 'address_base_registry'
        and coordinate_precision in ('basic_number_reference_point', 'residence_number_reference_point'))
        or (coordinate_source = 'gsi_residential_address'
          and coordinate_precision = 'basic_number_reference_point')
        or (coordinate_source = 'mlit_block_location_reference'
          and coordinate_precision in ('block_reference_point', 'parcel_reference_point', 'nearby_parcel_reference_point'))))
  ) is true),
  add constraint restaurants_coordinate_dataset_file check ((
    case when coordinate_source = 'mlit_block_location_reference'
      then coordinate_dataset_file ~ '^([0-9]{2}|[0-9]{5})_[0-9]{4}[.]csv$'
      else coordinate_dataset_file is null end
  ) is true);

create or replace function restaurant_private.record_restaurant_coordinate_edit()
returns trigger language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'UPDATE' then
    if new.latitude is not distinct from old.latitude and new.longitude is not distinct from old.longitude then
      if old.coordinate_source in ('gsi_residential_address', 'mlit_block_location_reference') then
        new.coordinate_source := old.coordinate_source;
        new.coordinate_precision := old.coordinate_precision;
        new.coordinate_acquired_at := old.coordinate_acquired_at;
        new.coordinate_dataset_file := old.coordinate_dataset_file;
      elsif new.coordinate_source in ('gsi_residential_address', 'mlit_block_location_reference') then
        raise insufficient_privilege;
      end if;
      return new;
    end if;
    if old.latitude is null and old.longitude is null and old.coordinate_source is null then
      if new.coordinate_source = 'address_base_registry' then return new; end if;
      if new.coordinate_source in ('gsi_residential_address', 'mlit_block_location_reference') then
        if not exists (
          select 1 from restaurant_private.restaurant_automation_transactions
          where transaction_id = txid_current()
            and (source = 'morning_enrichment'
              or (source = 'system_maintenance' and new.coordinate_source = 'mlit_block_location_reference'))
        ) then raise insufficient_privilege; end if;
        return new;
      end if;
    end if;
  elsif new.latitude is null and new.longitude is null then
    return new;
  end if;

  new.coordinate_source := 'manual';
  new.coordinate_dataset_file := null;
  new.coordinate_precision := case when new.latitude is not null then 'manual_unspecified' end;
  new.coordinate_acquired_at := statement_timestamp();
  return new;
end;
$$;

drop trigger restaurants_record_coordinate_edit on public.restaurants;
create trigger restaurants_record_coordinate_edit
before insert or update of latitude, longitude, coordinate_source, coordinate_precision, coordinate_acquired_at, coordinate_dataset_file
on public.restaurants for each row execute function restaurant_private.record_restaurant_coordinate_edit();

-- Enroll a dedicated Auth account in the existing restaurant_ai_writers table with
-- source 'morning_enrichment'. This RPC does not require general editor access.
create function restaurant_private.apply_mlit_restaurant_coordinates(p_candidates jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  applied_count integer;
begin
  if not exists (
    select 1 from restaurant_private.restaurant_ai_writers
    where user_id = auth.uid() and source = 'morning_enrichment'
  ) then raise insufficient_privilege; end if;

  if jsonb_typeof(p_candidates) is distinct from 'array' then raise invalid_parameter_value; end if;
  if jsonb_array_length(p_candidates) not between 1 and 100
    or exists (
      select 1 from jsonb_to_recordset(p_candidates) as c(
        id uuid, name text, address text, tabelog_url text, latitude double precision,
        longitude double precision, coordinate_acquired_at timestamptz,
        coordinate_precision text, coordinate_dataset_file text
      )
      where c.id is null or nullif(btrim(c.name), '') is null or nullif(btrim(c.address), '') is null
        or restaurant_private.tabelog_shop_key(c.tabelog_url) is null
        or (c.latitude between 20 and 46 and c.longitude between 122 and 154) is not true
        or c.coordinate_acquired_at is null or not isfinite(c.coordinate_acquired_at)
        or (c.coordinate_precision in ('block_reference_point', 'parcel_reference_point')) is not true
        or (c.coordinate_dataset_file ~ '^[0-9]{2}_[0-9]{4}[.]csv$') is not true
    ) or exists (
      select c.id from jsonb_to_recordset(p_candidates) as c(id uuid)
      group by c.id having count(*) > 1
    ) then raise invalid_parameter_value; end if;

  perform restaurant_private.set_restaurant_automation_source('morning_enrichment');
  update public.restaurants as r
  set latitude = c.latitude, longitude = c.longitude, coordinate_source = 'mlit_block_location_reference',
      coordinate_precision = c.coordinate_precision, coordinate_acquired_at = c.coordinate_acquired_at,
      coordinate_dataset_file = c.coordinate_dataset_file
  from jsonb_to_recordset(p_candidates) as c(
    id uuid, name text, address text, tabelog_url text, latitude double precision,
    longitude double precision, coordinate_acquired_at timestamptz,
    coordinate_precision text, coordinate_dataset_file text
  )
  where r.id = c.id and r.name = c.name and r.address = c.address and r.tabelog_url = c.tabelog_url
    and not r.needs_enrichment
    and r.latitude is null and r.longitude is null and r.coordinate_source is null
    and r.coordinate_precision is null and r.coordinate_acquired_at is null and r.coordinate_dataset_file is null;
  get diagnostics applied_count = row_count;
  perform restaurant_private.set_restaurant_automation_source(null);
  return jsonb_build_object('applied', applied_count, 'skipped', jsonb_array_length(p_candidates) - applied_count);
end;
$$;

revoke all on function restaurant_private.apply_mlit_restaurant_coordinates(jsonb) from public, anon, authenticated, service_role;
grant execute on function restaurant_private.apply_mlit_restaurant_coordinates(jsonb) to authenticated;

create function public.apply_mlit_restaurant_coordinates(p_candidates jsonb)
returns jsonb language sql security invoker set search_path = ''
begin atomic
  select restaurant_private.apply_mlit_restaurant_coordinates(p_candidates);
end;

revoke all on function public.apply_mlit_restaurant_coordinates(jsonb) from public, anon, authenticated, service_role;
grant execute on function public.apply_mlit_restaurant_coordinates(jsonb) to authenticated;
notify pgrst, 'reload schema';
commit;
