"""Exercise row-lock rechecking in two independent psql sessions on a fresh loopback DB."""

import os
from pathlib import Path
import subprocess
from tempfile import TemporaryFile
import time


ROOT = Path(__file__).resolve().parents[1]
CALL = """select public.apply_restaurant_coordinate_review('[{
  "id":"33333333-3333-4333-8333-000000000001", "address":"QA Avenue", "name":"QA Restaurant", "tabelog_url":null,
  "latitude":35.5,"longitude":139.7,"coordinate_source":"address_base_registry",
  "coordinate_precision":"basic_number_reference_point","coordinate_acquired_at":"2026-12-12T00:00:00Z"
}]'::jsonb)->>'applied';"""
AS_EDITOR = "set role authenticated; set request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';"
PORT = int(os.environ.get('TEST_PG_PORT', '5432'))
PSQL = ['psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1',
        '-d', f'host=127.0.0.1 port={PORT} dbname=coordinate_race_test user=postgres connect_timeout=4']


def run(sql):
    return subprocess.run(PSQL, input=sql, check=True, capture_output=True,
                          timeout=10, text=True, encoding='utf-8').stdout.strip()


def main():
    if run("select to_regclass('public.restaurants') is null and to_regnamespace('auth') is null;") != 't':
        raise RuntimeError('Expected an empty disposable test database')
    run("""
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
    """)
    for file in ('schema.sql', 'policies.sql', 'add_visit_details.sql', 'add_muse_import.sql',
                 'add_restaurant_photos.sql', 'add_restaurant_enrichment.sql', 'add_restaurant_coordinates.sql',
                 'add_restaurant_coordinate_provenance.sql', 'add_restaurant_profiles_and_history.sql',
                 'update_restaurant_coordinate_review_guards.sql'):
        run((ROOT / file).read_text(encoding='utf-8'))
    run("""
      insert into auth.users values ('11111111-1111-4111-8111-111111111111');
      insert into restaurant_private.restaurant_editors select id from auth.users;
      insert into public.restaurants(id,name,address) values
        ('33333333-3333-4333-8333-000000000001', 'QA Restaurant', 'QA Avenue');
    """)

    with TemporaryFile(mode='w+t', encoding='utf-8') as sync:
        first = subprocess.Popen(PSQL, stdin=subprocess.PIPE, stdout=sync, text=True, encoding='utf-8')
        second = None
        try:
            first.stdin.write("set application_name='coordinate_first'; begin; " + AS_EDITOR + CALL + '\n')
            first.stdin.flush()
            wait_for("select count(*) from pg_stat_activity where application_name='coordinate_first' and state='idle in transaction';")
            second = subprocess.Popen(PSQL + ['-c', "set application_name='coordinate_second'; set statement_timeout='12s'; "
                                      + AS_EDITOR + CALL], stdout=subprocess.PIPE, text=True, encoding='utf-8')
            wait_for("""select count(*) from pg_stat_activity second join pg_stat_activity first
              on first.pid = any(pg_blocking_pids(second.pid))
              where second.application_name='coordinate_second' and first.application_name='coordinate_first';""")
            first.communicate('commit;\n', timeout=5)
            later, _ = second.communicate(timeout=5)
            assert first.returncode == second.returncode == 0
            sync.seek(0)
            assert sync.read().strip() == '1' and later.strip() == '0'
        finally:
            for process in (first, second):
                if process is not None and process.poll() is None:
                    process.kill()
                    process.wait()
    assert run("""select count(*) from restaurant_private.restaurant_changes
      where event_type='edited' and changes ? 'latitude' and origin='human';""") == '1'
    assert run('select latitude from public.restaurants;') == '35.5'
    print('PASS: the second session waited for the first, then skipped; one coordinate change and one history entry')


def wait_for(sql):
    end = time.monotonic() + 8
    while time.monotonic() < end:
        if run(sql) == '1':
            return
        time.sleep(0.1)
    raise RuntimeError('Expected concurrent database state was not observed')


if __name__ == '__main__':
    main()
