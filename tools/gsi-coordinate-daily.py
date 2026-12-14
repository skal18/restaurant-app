"""Fill blank coordinates from GSI using the app's already completed basic records."""

import argparse
from collections import Counter
import json
import os
from pathlib import Path
import re
import runpy
import sys
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, build_opener
from uuid import UUID


GSI = runpy.run_path(str(Path(__file__).with_name('gsi-coordinate-review.py')))
ABR = GSI['ABR']
TABELOG_SHOP = re.compile(r'https?://(?:(?:www|s)\.)?tabelog\.com/(?:[a-z]{2}/)?'
                          r'[a-z]+/a[0-9]+/a[0-9]+/[0-9]+(?:[/?#]|$)', re.IGNORECASE)
BATCH_SIZE = 100


def screen_saved_address(shop, _today):
    if any(field not in shop or shop[field] is not None for field in ABR['COORDINATE_FIELDS']):
        return 'existing_coordinate_or_provenance'
    if (shop.get('needs_enrichment') is not False or not (shop.get('name') or '').strip()
            or not (shop.get('address') or '').strip() or not TABELOG_SHOP.match(shop.get('tabelog_url') or '')):
        return 'basic_information_incomplete'
    if '番地' in GSI['normalize'](shop['address']):
        return 'parcel_address'
    return None


def request(project, key, endpoint, body=None, token=None):
    payload = None if body is None else json.dumps(body, allow_nan=False).encode()
    headers = {'apikey': key, 'Content-Type': 'application/json', 'Accept': 'application/json'}
    if token:
        headers['Authorization'] = f'Bearer {token}'
    with build_opener(GSI['NoRedirect']()).open(
            Request(project + endpoint, data=payload, headers=headers), timeout=25) as response:
        return json.load(response)


def read_restaurants(project, key):
    rows = []
    query = {
        'select': ','.join(ABR['REVIEW_IDENTITY_FIELDS'] + ABR['COORDINATE_FIELDS'] + ('needs_enrichment',)),
        'order': 'id.asc', 'limit': 100, 'needs_enrichment': 'eq.false', 'address': 'not.is.null',
    } | dict.fromkeys(ABR['COORDINATE_FIELDS'], 'is.null')
    while True:
        page = request(project, key, '/rest/v1/restaurants?' + urlencode(query))
        if not isinstance(page, list):
            raise ValueError('unexpected_table_response')
        rows.extend(page)
        if len(page) < query['limit']:
            return rows
        cursor = 'gt.' + str(UUID(page[-1]['id']))
        if query.get('id') == cursor:
            raise ValueError('invalid_page_cursor')
        query['id'] = cursor


def apply_coordinates(project, key, candidates, rpc, extra_fields):
    if not candidates:
        return {'applied': 0, 'skipped': 0}
    session = request(project, key, '/auth/v1/token?grant_type=password', {
        'email': os.environ['COORDINATE_JOB_EMAIL'],
        'password': os.environ['COORDINATE_JOB_PASSWORD'],
    })
    fields = ABR['REVIEW_IDENTITY_FIELDS'] + ('latitude', 'longitude', 'coordinate_acquired_at') + extra_fields
    counts = Counter(applied=0, skipped=0)
    for offset in range(0, len(candidates), BATCH_SIZE):
        batch = [{key: row[key] for key in fields} for row in candidates[offset:offset + BATCH_SIZE]]
        response = request(project, key, '/rest/v1/rpc/' + rpc,
                           {'p_candidates': batch}, session['access_token'])
        if (not isinstance(response, dict) or set(response) != {'applied', 'skipped'}
                or any(type(value) is not int or value < 0 for value in response.values())
                or sum(response.values()) != len(batch)):
            raise ValueError('unexpected_rpc_response')
        counts.update(response)
        print(json.dumps({'batch': offset // BATCH_SIZE + 1, **response}))
    return dict(counts)


def run_daily(description, review, rpc, enabled_variable, extra_fields=()):
    parser = argparse.ArgumentParser(description=description)
    parser.add_argument('--write', action='store_true')
    args = parser.parse_args()
    try:
        project = os.environ['COORDINATE_PROJECT_URL'].rstrip('/')
        key = os.environ['COORDINATE_PUBLISHABLE_KEY']
        if not re.fullmatch(r'https://[a-z0-9]+\.supabase\.co', project) or not key.startswith('sb_publishable_'):
            raise ValueError('expected_project_url_and_publishable_key')
        if args.write and os.environ.get(enabled_variable) != 'true':
            raise ValueError('writing_is_disabled')
        rows = read_restaurants(project, key)
        report = review(rows)
        candidates = [row for row in report['results'] if row['status'] == 'candidate']
        held = Counter(row['reason'] for row in report['results'] if row['status'] == 'held')
        print(json.dumps({'reviewed': len(rows), 'candidates': len(candidates), 'held': held,
                          'official_download_errors': sum('error' in meta for meta in
                                                          report['catalogs'] + report['archives'])}))
        if args.write:
            print(json.dumps(apply_coordinates(project, key, candidates, rpc, extra_fields)))
    except HTTPError as error:
        print(f'Supabase request stopped (HTTP {error.code}).', file=sys.stderr)
        return 1
    except (URLError, OSError, ValueError, KeyError, TypeError) as error:
        print(f'Coordinate job stopped ({type(error).__name__}).', file=sys.stderr)
        return 1
    return 0


def main():
    return run_daily(__doc__, lambda rows: GSI['review'](rows, screen_saved_address),
                     'apply_gsi_restaurant_coordinates', 'GSI_COORDINATE_AUTOMATION_ENABLED')


if __name__ == '__main__':
    raise SystemExit(main())
