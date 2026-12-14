import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const [pglitePath] = process.argv.slice(2);
if (!pglitePath) throw new Error('Pass the path to the PGlite dist/index.js as the first argument.');
const { PGlite } = await import(pathToFileURL(resolve(pglitePath)).href);

// In-memory database. Only local repository SQL and synthetic fixtures are read.
const db = new PGlite();
const results = [];
const editor = '11111111-1111-4111-8111-111111111111';
const reader = '22222222-2222-4222-8222-222222222222';
const morningJob = '44444444-4444-4444-8444-444444444444';
const id = index => '33333333-3333-4333-8333-' + String(index).padStart(12, '0');
const url = index => 'https://tabelog.com/tokyo/A1301/A130101/' + (31000000 + index) + '/';
const query = async (sql, parameters) => (await db.query(sql, parameters)).rows;
const test = async (label, fn) => {
  try { await fn(); results.push({ label, outcome: 'PASS' }); }
  catch (error) { results.push({ label, outcome: 'FAIL', error: error.message }); }
  finally { await db.exec('rollback; reset role; reset request.jwt.claim.sub'); }
};
const auth = async (user) => {
  await db.exec('set role authenticated');
  await query("select set_config('request.jwt.claim.sub', $1, false)", [user]);
};
const candidate = i => ({
  id: id(i), address: 'QA Avenue ' + i, name: 'QA Restaurant ' + i, tabelog_url: url(i),
  latitude: 35.5, longitude: 139.7, coordinate_source: 'address_base_registry',
  coordinate_precision: 'basic_number_reference_point', coordinate_acquired_at: '2026-12-12T00:00:00Z',
});
const submit = async candidates => (await query(
  'select public.apply_restaurant_coordinate_review($1::jsonb) as result', [JSON.stringify(candidates)],
))[0].result;
const apply = i => submit([candidate(i)]);
const state = async i => (await query(
  'select latitude, longitude, coordinate_source from public.restaurants where id=$1', [id(i)],
))[0];
const history = async i => query(
  'select origin, automation_source, changes from restaurant_private.restaurant_changes where restaurant_id=$1 order by event_id desc', [id(i)],
);
const sources = async i => {
  const [{ origin, automation_source }] = await history(i);
  return { origin, automation_source };
};

await db.exec(`
  create role anon;
  create role authenticated;
  create role service_role bypassrls;
  create schema auth;
  grant usage on schema auth to anon, authenticated, service_role;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as
    $$select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
  create schema storage;
  create table storage.buckets(id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);
  create table storage.objects(bucket_id text, name text);
  alter table storage.objects enable row level security;
`);
for (const file of [
  'schema.sql', 'policies.sql', 'add_visit_details.sql', 'add_muse_import.sql',
  'add_restaurant_photos.sql', 'add_restaurant_enrichment.sql', 'add_restaurant_coordinates.sql',
  'add_restaurant_coordinate_provenance.sql', 'add_restaurant_profiles_and_history.sql',
]) await db.exec(await readFile(file, 'utf8'));

await query('insert into auth.users values ($1),($2),($3)', [editor, reader, morningJob]);
await query('insert into restaurant_private.restaurant_editors values ($1)', [editor]);
for (let i = 1; i <= 28; i++) {
  const { id: shop, name, address, tabelog_url } = candidate(i);
  await query('insert into public.restaurants(id,name,address,tabelog_url) values ($1,$2,$3,$4)', [shop,name,address,tabelog_url]);
}
await db.exec(await readFile('add_restaurant_user_records.sql', 'utf8'));
await db.exec(await readFile('update_restaurant_coordinate_review_guards.sql', 'utf8'));
await db.exec(await readFile('add_gsi_restaurant_coordinates.sql', 'utf8'));
await query(`insert into public.restaurant_user_records
  (restaurant_id,user_id,status,rating,notes,actual_cost,visit_period,visited_on)
  values ($1,$2,'visited',4.1,'QA private notes',1600,'lunch','2026-12-01')`, [id(1), reader]);
await query('insert into public.restaurant_photos values ($1,$2,1)', [id(1), id(1) + '/qa.webp']);

const snapshot = () => query(`
  select (select jsonb_agg(to_jsonb(p) order by restaurant_id, user_id) from public.restaurant_user_records p) as personal,
    (select jsonb_agg(to_jsonb(l) order by restaurant_id) from restaurant_private.legacy_restaurant_user_records l) as legacy,
    (select jsonb_agg(to_jsonb(p) order by restaurant_id, position) from public.restaurant_photos p) as photos,
    (select to_jsonb(r) from public.restaurants r where id = '${id(9)}') as unrelated,
    (select jsonb_agg(to_jsonb(r) - array['latitude','longitude','coordinate_source','coordinate_precision','coordinate_acquired_at','updated_at'] order by id)
       from public.restaurants r where id = '${id(1)}') as shared_fields
`);
const before = await snapshot();

await test('Editor registration and human history', async () => {
  await auth(editor);
  assert.deepEqual(await apply(1), { applied: 1, skipped: 0 });
  assert.deepEqual(await state(1), { latitude: 35.5, longitude: 139.7, coordinate_source: 'address_base_registry' });
  const [event] = await query('select origin, automation_source, changes from public.restaurant_edit_history($1::uuid)', [id(1)]);
  assert.equal(event.origin, 'human');
  assert.equal(event.automation_source, null);
  assert.equal(event.changes.coordinate_source.after, 'address_base_registry');
});
await test('Address changed after review', async () => {
  await query('update public.restaurants set address=$2 where id=$1', [id(2), 'Changed address']);
  const prior = await history(2);
  await auth(editor);
  assert.deepEqual(await apply(2), { applied: 0, skipped: 1 });
  await db.exec('reset role');
  assert.deepEqual(await history(2), prior);
});
await test('Name changed after review', async () => {
  await query('update public.restaurants set name=$2 where id=$1', [id(3), 'Changed name']);
  await auth(editor);
  assert.deepEqual(await apply(3), { applied: 0, skipped: 1 });
});
await test('Tabelog URL changed after review', async () => {
  await query('update public.restaurants set tabelog_url=$2 where id=$1', [id(4), url(40)]);
  await auth(editor);
  assert.deepEqual(await apply(4), { applied: 0, skipped: 1 });
});
await test('Existing coordinate unchanged', async () => {
  await query('update public.restaurants set latitude=34, longitude=135 where id=$1', [id(5)]);
  const prior = await state(5);
  await auth(editor);
  assert.deepEqual(await apply(5), { applied: 0, skipped: 1 });
  assert.deepEqual(await state(5), prior);
});
await test('Manually cleared coordinate not restored', async () => {
  await auth(editor);
  await query('update public.restaurants set latitude=34, longitude=135 where id=$1', [id(6)]);
  await query('update public.restaurants set latitude=null, longitude=null where id=$1', [id(6)]);
  assert.deepEqual(await apply(6), { applied: 0, skipped: 1 });
  assert.deepEqual(await state(6), { latitude: null, longitude: null, coordinate_source: 'manual' });
});
await test('Unauthorized role cannot register coordinates', async () => {
  await db.exec('set role anon');
  await assert.rejects(apply(7), { code: '42501' });
  await db.exec('reset role');
  await auth(reader);
  await assert.rejects(apply(7), { code: '42501' });
  assert.equal((await state(7)).latitude, null);
});
await test('Trusted transaction history system / system_maintenance', async () => {
  await db.exec("begin; select restaurant_private.set_restaurant_automation_source('system_maintenance')");
  await auth(editor);
  assert.deepEqual(await apply(7), { applied: 1, skipped: 0 });
  await db.exec('commit; reset role');
  assert.deepEqual(await sources(7), { origin: 'system', automation_source: 'system_maintenance' });
});
await test('Invalid automation source rolls back coordinate and history', async () => {
  const original = await state(8);
  const prior = await history(8);
  await db.exec('begin');
  await auth(editor);
  assert.deepEqual(await apply(8), { applied: 1, skipped: 0 });
  await db.exec('reset role');
  await assert.rejects(db.exec("select restaurant_private.set_restaurant_automation_source('address_base_registry')"), { code: '22023' });
  await db.exec('rollback; reset request.jwt.claim.sub');
  assert.deepEqual(await state(8), original);
  assert.deepEqual(await history(8), prior);
});
await test('Users cannot set the trusted automation source directly', async () => {
  await auth(editor);
  await assert.rejects(db.exec("select restaurant_private.set_restaurant_automation_source('system_maintenance')"), { code: '42501' });
});
await test('Personal, legacy, photos and unrelated data unchanged; personal RLS intact', async () => {
  assert.deepEqual(await snapshot(), before);
  await auth(editor);
  assert.equal((await query('select * from public.restaurant_user_records')).length, 0);
  await auth(reader);
  assert.equal((await query('select * from public.restaurant_user_records')).length, 1);
});

await test('Combined identity change is skipped', async () => {
  await query('update public.restaurants set address=$2, name=$3, tabelog_url=$4 where id=$1',
    [id(10), 'New address', 'New name', url(50)]);
  await auth(editor);
  assert.deepEqual(await apply(10), { applied: 0, skipped: 1 });
});
await test('Missing fields reject the entire batch', async () => {
  const checklist = Object.keys(candidate(11));
  await auth(editor);
  for (const key of checklist) {
    const partial = candidate(12);
    delete partial[key];
    await assert.rejects(submit([candidate(11), partial]), { code: '22023' }, key);
  }
  for (const key of ['name', 'tabelog_url']) {
    await assert.rejects(submit([{ ...candidate(11), [key]: 123 }]), { code: '22023' }, key);
  }
  assert.equal((await state(11)).latitude, null);
  assert.equal((await state(12)).latitude, null);
});
await test('An explicitly recorded null matches only a current null', async () => {
  await query('update public.restaurants set tabelog_url=null where id=$1', [id(13)]);
  await query('update public.restaurants set name=null where id=$1', [id(14)]);
  await auth(editor);
  assert.deepEqual(await submit([{ ...candidate(13), tabelog_url: null }, { ...candidate(14), name: null }]),
    { applied: 2, skipped: 0 });
  assert.deepEqual(await submit([{ ...candidate(15), tabelog_url: null }]), { applied: 0, skipped: 1 });
});
await test('Any populated provenance field blocks the update', async () => {
  // These one-field rows represent legacy or corrupted data and are normally prevented by the CHECK.
  // Relax the CHECK only inside this fixture transaction to test each UPDATE guard independently.
  await db.exec('begin; alter table public.restaurants drop constraint restaurants_coordinate_provenance');
  await query("update public.restaurants set coordinate_source='manual' where id=$1", [id(16)]);
  await query("update public.restaurants set coordinate_precision='basic_number_reference_point' where id=$1", [id(17)]);
  await query('update public.restaurants set coordinate_acquired_at=now() where id=$1', [id(18)]);
  await auth(editor);
  assert.deepEqual(await submit([candidate(16), candidate(17), candidate(18)]), { applied: 0, skipped: 3 });
  for (const index of [16, 17, 18]) assert.equal((await state(index)).latitude, null);
});
await test('Duplicates in one batch and a second execution cannot overwrite or add history', async () => {
  await auth(editor);
  await assert.rejects(submit([candidate(19), candidate(19)]), { code: '22023' });
  assert.equal((await state(19)).latitude, null);
  assert.deepEqual(await apply(19), { applied: 1, skipped: 0 });
  assert.deepEqual(await submit([{ ...candidate(19), latitude: 36 }]), { applied: 0, skipped: 1 });
  assert.equal((await state(19)).latitude, 35.5);
  await db.exec('reset role');
  assert.equal((await history(19)).length, 2); // Creation and one coordinate update.
});
await test('AI transaction records origin and source, with no effect on the next transaction', async () => {
  await db.exec("begin; select restaurant_private.set_restaurant_automation_source('morning_enrichment')");
  await auth(editor);
  assert.deepEqual(await submit([candidate(20), { ...candidate(21), name: 'stale' }]), { applied: 1, skipped: 1 });
  await db.exec('commit; reset role');
  assert.deepEqual(await sources(20), { origin: 'ai', automation_source: 'morning_enrichment' });
  await auth(editor);
  assert.deepEqual(await apply(21), { applied: 1, skipped: 0 });
  await db.exec('reset role');
  assert.deepEqual(await sources(21), { origin: 'human', automation_source: null });
});
await test('AI source setup failure prevents registration in that transaction', async () => {
  const prior = await history(22);
  await db.exec("begin; select restaurant_private.set_restaurant_automation_source('morning_enrichment')");
  await assert.rejects(db.exec("select restaurant_private.set_restaurant_automation_source('morning_enrichment')"), { code: '23505' });
  await assert.rejects(apply(22), { code: '25P02' });
  await db.exec('rollback');
  assert.deepEqual(await history(22), prior);
  assert.equal((await state(22)).latitude, null);
});
await test('Clients cannot forge AI origin through JSON or session settings', async () => {
  await auth(editor);
  await assert.rejects(db.exec("select restaurant_private.set_restaurant_automation_source('morning_enrichment')"), { code: '42501' });
  await assert.rejects(query("insert into restaurant_private.restaurant_automation_transactions values (txid_current(), 'morning_enrichment')"), { code: '42501' });
  await query("select set_config('restaurant.automation_source', 'morning_enrichment', false)");
  assert.deepEqual(await submit([{ ...candidate(23), origin: 'ai', automation_source: 'morning_enrichment' }]),
    { applied: 1, skipped: 0 });
  await db.exec('reset role');
  assert.deepEqual(await sources(23), { origin: 'human', automation_source: null });
});

await test('GSI job fills blank coordinates and protects existing and manually cleared coordinates', async () => {
  await query("insert into restaurant_private.restaurant_ai_writers values ($1, 'morning_enrichment')", [morningJob]);
  await query("update public.restaurants set area='QA', genre='QA' where id = any($1::uuid[])", [[24, 25, 26, 27].map(id)]);
  await query('update public.restaurants set latitude=35, longitude=139 where id=any($1::uuid[])', [[id(25), id(26)]]);
  await query('update public.restaurants set latitude=null, longitude=null where id=$1', [id(26)]);
  const matches = [24, 25, 26, 27, 28].map(candidate);
  matches[3].address = 'Stale address';
  const submitGsi = async () => (await query('select public.apply_gsi_restaurant_coordinates($1::jsonb) as result',
    [JSON.stringify(matches)]))[0].result;
  await auth(editor);
  await assert.rejects(submitGsi(), { code: '42501' });
  await db.exec('reset role');
  await auth(morningJob);
  assert.deepEqual(await submitGsi(), {applied: 1, skipped: 4});
  assert.deepEqual(await submitGsi(), {applied: 0, skipped: 5});
  await db.exec('reset role');
  assert.deepEqual(await sources(24), {origin: 'ai', automation_source: 'morning_enrichment'});
  assert.deepEqual(await state(24), {latitude: 35.5, longitude: 139.7, coordinate_source: 'gsi_residential_address'});
  assert.deepEqual(await state(25), {latitude: 35, longitude: 139, coordinate_source: 'manual'});
  assert.deepEqual(await state(26), {latitude: null, longitude: null, coordinate_source: 'manual'});
  for (const i of [27, 28]) assert.deepEqual(await state(i), {latitude: null, longitude: null, coordinate_source: null});
});

await test('MLIT registration and the one-time exception preserve coordinates and provenance', async () => {
  await db.exec(await readFile('add_mlit_restaurant_coordinates.sql', 'utf8'));
  const {id: shop, name, address, tabelog_url} = candidate(29);
  await query("insert into public.restaurants(id,name,address,tabelog_url,area,genre) values ($1,$2,$3,$4,'QA','QA')",
    [shop, name, address, tabelog_url]);
  const payload = [29, 24, 25, 26, 27, 28].map(i => ({
    ...candidate(i), coordinate_precision: 'block_reference_point', coordinate_dataset_file: '13_2025.csv',
  }));
  payload[4].address = 'Stale address';
  const submitMlit = async (rows = payload) => (await query(
    'select public.apply_mlit_restaurant_coordinates($1::jsonb) as result', [JSON.stringify(rows)],
  ))[0].result;
  await auth(editor);
  await assert.rejects(submitMlit(), {code: '42501'});
  await db.exec('reset role');
  await auth(morningJob);
  await assert.rejects(submitMlit([{...payload[0], coordinate_precision: 'nearby_parcel_reference_point'}]), {code: '22023'});
  assert.deepEqual(await submitMlit(), {applied: 1, skipped: 5});
  assert.deepEqual(await submitMlit(), {applied: 0, skipped: 6});
  await db.exec('reset role');
  assert.deepEqual(await sources(29), {origin: 'ai', automation_source: 'morning_enrichment'});
  assert.deepEqual(await state(29), {latitude: 35.5, longitude: 139.7, coordinate_source: 'mlit_block_location_reference'});
  assert.deepEqual(await state(24), {latitude: 35.5, longitude: 139.7, coordinate_source: 'gsi_residential_address'});
  assert.deepEqual(await state(25), {latitude: 35, longitude: 139, coordinate_source: 'manual'});
  assert.deepEqual(await state(26), {latitude: null, longitude: null, coordinate_source: 'manual'});
  const frutti = '269ae601-8944-4a31-a4fc-a8fd71791bc7';
  await query('insert into public.restaurants(id,name,address,tabelog_url) values ($1,$2,$3,$4)', [
    frutti, 'Frutti di Mare 横浜', '神奈川県横浜市神奈川区金港町1-10 横浜ベイクォーター 3F',
    'https://tabelog.com/kanagawa/A1401/A140101/14098123/',
  ]);
  const manual = await readFile('register_frutti_di_mare_mlit_coordinates.sql', 'utf8');
  const fruttiState = () => query(
    'select latitude, longitude, coordinate_source, coordinate_precision, coordinate_dataset_file from public.restaurants where id=$1', [frutti],
  );
  await db.exec(manual);
  assert.deepEqual(await fruttiState(), [{
    latitude: 35.466893, longitude: 139.626592, coordinate_source: 'mlit_block_location_reference',
    coordinate_precision: 'nearby_parcel_reference_point', coordinate_dataset_file: '14_2025.csv',
  }]);
  await auth(editor);
  await query('update public.restaurants set latitude=null, longitude=null where id=$1', [frutti]);
  await db.exec('reset role');
  await db.exec(manual);
  assert.deepEqual(await fruttiState(), [{
    latitude: null, longitude: null, coordinate_source: 'manual', coordinate_precision: null, coordinate_dataset_file: null,
  }]);
});

await db.close();
console.log(JSON.stringify(results, null, 2));
if (results.some(result => result.outcome === 'FAIL')) process.exitCode = 1;
