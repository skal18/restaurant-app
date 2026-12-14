"""Bootstrap an isolated Supabase CLI stack, then run the real HTTP API harness."""

import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit
from urllib.request import Request, build_opener
from uuid import UUID
import runpy


ROOT = Path(__file__).resolve().parents[1]
HARNESS = ROOT / 'tests/restaurant-coordinate-http.py'
API_CHECK = runpy.run_path(str(HARNESS))
LOCAL_HOSTS = ('127.0.0.1', 'localhost', '::1')
MIGRATIONS = (
    'schema.sql', 'policies.sql', 'fix_permissions.sql', 'add_visit_details.sql', 'add_muse_import.sql',
    'add_restaurant_photos.sql', 'add_restaurant_enrichment.sql', 'add_restaurant_coordinates.sql',
    'add_restaurant_coordinate_provenance.sql', 'add_restaurant_profiles_and_history.sql',
    'add_restaurant_user_records.sql', 'update_restaurant_coordinate_review_guards.sql',
)


def local_url(value, schemes):
    address = urlsplit(value)
    if address.scheme not in schemes or address.hostname not in LOCAL_HOSTS or not address.port:
        raise ValueError('Disposable local connection required')
    return address


def run(command, workdir, env, payload=None, timeout=60):
    result = subprocess.run(command, cwd=workdir, env=env, input=payload, text=True,
                            encoding='utf-8', capture_output=True, timeout=timeout)
    if result.returncode:
        # CLI status/start output and database diagnostics can include ephemeral credentials.
        raise RuntimeError(f'{command[0]} {command[1]} failed (exit {result.returncode})')
    return result.stdout


def sign_up(base, key, identity):
    password = secrets.token_urlsafe(30)
    body = json.dumps({'email': f'coordinate-{identity}@example.com', 'password': password}).encode()
    client = build_opener(API_CHECK['NoRedirect']())
    request = Request(base + '/auth/v1/signup', data=body,
                      headers={'apikey': key, 'Content-Type': 'application/json'})
    with client.open(request, timeout=15) as response:
        user = json.load(response)
    return str(UUID(user['user']['id'])), user['access_token']


def main():
    stage = 'init'
    # Ignore hosted credentials and use the generated local project, never the repository's config.
    env = {key: value for key, value in os.environ.items() if not key.startswith(('SUPABASE_', 'PG', 'COORD_QA_'))}
    with TemporaryDirectory(prefix='coordinate-supabase-qa-') as temp:
        path = Path(temp)
        try:
            run(['supabase', 'init'], path, env)
            config = path / 'supabase/config.toml'
            text = config.read_text(encoding='utf-8')
            section, marker, rest = text.partition('[auth.email]\n')
            if not marker:
                raise ValueError('Missing local email configuration')
            email_config, next_section, suffix = rest.partition('\n[')
            email_config = '\n'.join(line for line in email_config.splitlines()
                                     if not line.strip().startswith(('enable_confirmations =', 'enable_signup =')))
            config.write_text(section + marker + 'enable_confirmations = false\nenable_signup = true\n'
                              + email_config + '\n' + next_section + suffix, encoding='utf-8')
            stage = 'start'
            run(['supabase', 'start', '-x', 'studio,imgproxy,edge-runtime,logflare,vector'], path, env, timeout=900)
            stage = 'status'
            status = json.loads(run(['supabase', 'status', '-o', 'json'], path, env))
            api = local_url(status['API_URL'], ('http',))
            database = local_url(status['DB_URL'], ('postgresql', 'postgres'))
            key = status.get('PUBLISHABLE_KEY') or status['ANON_KEY']
            if not (key.startswith('sb_publishable_') or API_CHECK['role'](key) == 'anon'):
                raise ValueError('A local public key is required')
            host = '[::1]' if api.hostname == '::1' else '127.0.0.1'
            base = f'http://{host}:{api.port}'
            db_env = dict(env, PGPASSWORD=database.password or '')
            psql = ['psql', '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', database.hostname,
                    '-p', str(database.port), '-U', database.username, '-d', database.path.lstrip('/')]
            stage = 'migrations'
            for filename in MIGRATIONS:
                run(psql, path, db_env, payload=(ROOT / filename).read_text(encoding='utf-8'))
            stage = 'test_users'
            editor_id, editor = sign_up(base, key, secrets.token_hex(10))
            _, reader = sign_up(base, key, secrets.token_hex(10))
            run(psql, path, db_env, payload=f"insert into restaurant_private.restaurant_editors values ('{editor_id}');")
            qa_env = dict(env, COORD_QA_URL=base, COORD_QA_PUBLISHABLE_KEY=key,
                          COORD_QA_EDITOR_TOKEN=editor, COORD_QA_READER_TOKEN=reader)
            stage = 'http_test'
            print(run([sys.executable, str(HARNESS)], path, qa_env, timeout=90), end='')
        except Exception as error:
            # No URLs, token values or API bodies leave the ephemeral job.
            raise SystemExit(f'Coordinate HTTP QA failed at {stage} ({type(error).__name__}).') from None
        finally:
            if (path / 'supabase/config.toml').is_file():
                cleanup = subprocess.run(['supabase', 'stop', '--no-backup'], cwd=path, env=env, timeout=60,
                                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False)
                if cleanup.returncode != 0:
                    raise SystemExit('Coordinate HTTP QA could not confirm disposal of its temporary local stack.')
                print('PASS: temporary local Supabase stopped and discarded without backup')


if __name__ == '__main__':
    main()
