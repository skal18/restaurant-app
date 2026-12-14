begin;

-- Run as the database administrator after add_mlit_restaurant_coordinates.sql.
-- The venue address is 1-10. This approved exception uses the nearby 金港町1番 point.
select restaurant_private.set_restaurant_automation_source('system_maintenance');

update public.restaurants
set latitude = 35.466893,
    longitude = 139.626592,
    coordinate_source = 'mlit_block_location_reference',
    coordinate_precision = 'nearby_parcel_reference_point',
    coordinate_acquired_at = timestamptz '2026-12-15 03:01:00+09',
    coordinate_dataset_file = '14_2025.csv'
where id = '269ae601-8944-4a31-a4fc-a8fd71791bc7'::uuid
  and name = 'Frutti di Mare 横浜'
  and address = '神奈川県横浜市神奈川区金港町1-10 横浜ベイクォーター 3F'
  and tabelog_url = 'https://tabelog.com/kanagawa/A1401/A140101/14098123/'
  and latitude is null and longitude is null
  and coordinate_source is null and coordinate_precision is null
  and coordinate_acquired_at is null and coordinate_dataset_file is null
returning id, name, latitude, longitude, coordinate_source, coordinate_precision;

select restaurant_private.set_restaurant_automation_source(null);
commit;
