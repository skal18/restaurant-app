"""End-to-end coordinate test against a disposable, loopback Supabase only."""

import base64
import json
import os
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from uuid import uuid4


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def require(condition, description):
    if not condition:
        raise ValueError(description)


def role(key):
    try:
        payload = key.split('.')[1]
        return json.loads(base64.urlsafe_b64decode(payload + '=' * (-len(payload) % 4))).get('role')
    except (ValueError, IndexError, UnicodeError):
        return None


def main():
    address = urlsplit(os.getenv('COORD_QA_URL', 'http://127.0.0.1:54321'))
    require(address.scheme == 'http' and address.hostname in ('127.0.0.1', '::1') and address.port
            and address.path in ('', '/') and not (address.username or address.password or address.query or address.fragment),
            'A disposable loopback Supabase URL with an explicit port is required')
    root = f'http://{address.netloc}/rest/v1/'
    key = os.environ['COORD_QA_PUBLISHABLE_KEY']
    editor = os.environ['COORD_QA_EDITOR_TOKEN']
    reader = os.environ['COORD_QA_READER_TOKEN']
    require(key.startswith('sb_publishable_') or role(key) == 'anon', 'A local public key is required')
    require(editor != reader and all(role(token) == 'authenticated' for token in (editor, reader)),
            'Two separate local test users are required')
    client = build_opener(NoRedirect())

    def request(method, path, token=None, data=None):
        headers = {'apikey': key, 'Accept': 'application/json', 'Prefer': 'return=representation'}
        if token:
            headers['Authorization'] = 'Bearer ' + token
        elif role(key) == 'anon':
            headers['Authorization'] = 'Bearer ' + key
        payload = json.dumps(data).encode() if data is not None else None
        if payload is not None:
            headers['Content-Type'] = 'application/json'
        try:
            with client.open(Request(root + path, data=payload, headers=headers, method=method), timeout=10) as response:
                body = response.read()
                return response.status, json.loads(body) if body else None
        except HTTPError as error:
            return error.code, None

    def ok(method, path, token=None, data=None):
        status, result = request(method, path, token, data)
        require(200 <= status < 300, f'{method} {path.split("?")[0]} failed with HTTP {status}')
        return result

    def check(result, description):
        require(result, description)
        print('PASS: ' + description)

    require(ok('POST', 'rpc/can_edit_restaurants', editor, {}) is True
            and ok('POST', 'rpc/can_edit_restaurants', reader, {}) is False, 'Local test roles are misconfigured')
    sample = [{'id': str(uuid4()), 'address': f'Coordinate fixture {index}', 'name': f'Coordinate QA {index}',
               'tabelog_url': None} for index in range(6)]
    created = []
    personal_filter = ''
    try:
        for row in sample:
            ok('POST', 'restaurants', editor, row)
            created.append(row['id'])
        candidates = [dict(row, latitude=35.5, longitude=139.7, coordinate_source='address_base_registry',
                           coordinate_precision='basic_number_reference_point', coordinate_acquired_at='2026-12-12T00:00:00Z')
                      for row in sample]
        filters = ['restaurants?' + urlencode({'id': 'eq.' + row['id']}) for row in sample]
        rpc = 'rpc/apply_restaurant_coordinate_review'
        body = {'p_candidates': candidates}
        check(len(ok('GET', filters[0])) == 1 and all(request('POST', rpc, token, body)[0] in (401, 403)
              for token in (None, reader)), 'Guest read and unauthorized RPC rejection')
        require(not ok('PATCH', filters[0], reader, {'latitude': 35.5, 'longitude': 139.7}), 'Non-editor changed a row')
        for filter_url, change in zip(filters[1:], ({'address': 'Changed QA address'}, {'name': 'Changed QA name'},
                {'tabelog_url': 'https://example.invalid/coordinate-qa'}, {'latitude': 34, 'longitude': 135},
                {'latitude': 34, 'longitude': 135})):
            require(len(ok('PATCH', filter_url, editor, change)) == 1, 'Could not prepare coordinate fixture')
        ok('PATCH', filters[5], editor, {'latitude': None, 'longitude': None})
        personal_filter = 'restaurant_user_records?' + urlencode({'restaurant_id': 'eq.' + created[0]})
        ok('POST', 'restaurant_user_records', reader, {'restaurant_id': created[0], 'notes': 'QA private note'})
        before = ok('GET', personal_filter, reader)
        check(len(before) == 1 and ok('GET', personal_filter, editor) == [], 'Private record is visible only to its owner')
        check(ok('POST', rpc, editor, body) == {'applied': 1, 'skipped': 5}, 'Atomic update skips stale identity, existing and manually cleared coordinates')
        check(ok('POST', rpc, editor, body) == {'applied': 0, 'skipped': 6}, 'Retry is idempotent')
        check(ok('GET', filters[0])[0]['latitude'] == 35.5 and ok('GET', filters[4])[0]['latitude'] == 34
              and ok('GET', filters[5])[0]['coordinate_source'] == 'manual'
              and ok('GET', filters[5])[0]['latitude'] is None, 'Public read confirms preserved coordinates and manual clear')
        history = ok('POST', 'rpc/restaurant_edit_history', editor, {'p_id': created[0]})
        changes = [event for event in history if event['event_type'] == 'edited' and 'latitude' in event['changes']]
        check(len(changes) == 1 and changes[0]['origin'] == 'human' and changes[0]['automation_source'] is None,
              'Coordinate edit history identifies the editor action exactly once')
        check(ok('GET', personal_filter, reader) == before, 'Private records unchanged after registration')
    finally:
        if personal_filter:
            ok('DELETE', personal_filter, reader)
        for identifier in reversed(created):
            ok('DELETE', 'restaurants?' + urlencode({'id': 'eq.' + identifier}), editor)


if __name__ == '__main__':
    try:
        main()
    except KeyError:
        raise SystemExit('Local QA environment variables are required') from None
    except ValueError as error:
        raise SystemExit(str(error)) from None
    except URLError:
        raise SystemExit('Disposable local Supabase could not be reached') from None
