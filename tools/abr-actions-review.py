"""Read-only comparison against ABR 3.0.52, with aggregate-only CI output."""

import argparse
from collections import Counter
import csv
from datetime import datetime, timezone
import io
import json
import math
import os
from pathlib import Path
import re
import runpy
import struct
import subprocess
import tempfile
import time
from urllib.request import urlopen
from urllib.error import HTTPError
from zipfile import ZipFile


ROOT = Path(__file__).resolve().parents[1]
REVIEW = runpy.run_path(str(ROOT / 'restaurant-coordinate-review.py'))
FIELDS = REVIEW['COORDINATE_FIELDS']
KEY = REVIEW['RESIDENCE_KEY']
PREFECTURES = {code: name for name, code in REVIEW['PREF_CODES'].items()}
BASELINE_ID = '7c30b667-cf43-483a-a68f-eee8f3a16e00'
BASELINE_ADDRESS = '愛知県名古屋市中区大須3-36-44'
BASELINE_KEY = ('231061', '0004003', '036', '044', '')
BASELINE_POINT = (136.902559616, 35.158647742)
RESIDENCE = 'rsdtdsp_rsdt'
FIXTURE_PATH = ROOT / 'tests/fixtures/abr-aichi-23.json'


class FixtureAbr:
    def __init__(self, fixture):
        self.records = fixture['abr']
        self.sources = {name: {key: entry[key] for key in ('url', 'sha256')}
                        for name, entry in self.records.items()}

    def rows(self, dataset, pref, required):
        row = self.records[dataset]['row']
        if pref != '23' or not set(required).issubset(row):
            raise ValueError('Incomplete benchmark data')
        yield row

    def seed_sql(self):
        def values(row, columns):
            return ','.join("'" + row[key].replace("'", "''") + "'" if row[key] else 'NULL' for key in columns.split())

        names = ('mt_town', 'mt_rsdtdsp_blk', 'mt_rsdtdsp_rsdt', 'mt_rsdtdsp_rsdt_pos')
        town, block, house, point = (self.records[name]['row'] for name in names)
        # The five relations are the fixed input contract of the official 3.0.52 cache builder.
        return f"""
create table abrdb_config(config_key text, config_value text);
insert into abrdb_config values ('abrdb_version','3.0.29'),('enabled_pref','23'),
  ('enabled_category','rsdtdsp'),('enabled_pos','true');
create table mt_pref_unified (lg_code text, pref text, rep_lon real, rep_lat real);
insert into mt_pref_unified values ('230006',{values(town, 'pref')},null,null);
create table mt_city_unified (lg_code text, county text, city text, ward text, rep_lon real, rep_lat real);
insert into mt_city_unified values ({values(town, 'lg_code county city ward')},null,null);
create table mt_town_unified (lg_code text, machiaza_id text, rsdt_addr_flg integer, koaza_aka_code integer,
  oaza_cho text, chome text, koaza text, machiaza_dist text, wake_num_flg integer, rep_lon real, rep_lat real);
insert into mt_town_unified values ({values(town, 'lg_code machiaza_id rsdt_addr_flg koaza_aka_code oaza_cho chome koaza machiaza_dist wake_num_flg')},null,null);
create table mt_rsdtdsp_blk_unified (lg_code text, machiaza_id text, blk_id text, blk_num text, rep_lon real, rep_lat real);
insert into mt_rsdtdsp_blk_unified values ({values(block, 'lg_code machiaza_id blk_id blk_num')},null,null);
create table mt_rsdtdsp_rsdt_unified (lg_code text, machiaza_id text, blk_id text, rsdt_id text, rsdt2_id text,
  rsdt_num text, rsdt_num2 text, rep_lon real, rep_lat real);
insert into mt_rsdtdsp_rsdt_unified values ({values(house, 'lg_code machiaza_id blk_id rsdt_id rsdt2_id rsdt_num rsdt_num2')},
  {values(point, 'rep_lon rep_lat')});
"""


def cli_number(value):
    # ABR 3.0.52 caches FLOAT (binary32) and applies Go math.Round at six decimals.
    binary32 = struct.unpack('!f', struct.pack('!f', value))[0]
    return math.floor(binary32 * 1_000_000 + 0.5) / 1_000_000


def cli_agrees(candidate, response):
    if (response.get('type') != 'FeatureCollection'
            or response.get('query', {}).get('address') != candidate['matched_address']):
        return False
    exact = []
    for feature in response.get('features') or []:
        point = feature.get('properties', {})
        if (point.get('match_level') == RESIDENCE and point.get('score') == 1
                and 'unmatched_address' in point and point['unmatched_address'] in (None, [])):
            exact.append(feature)
    if len(exact) != 1:
        return False
    point = exact[0]['properties']
    ids = point.get('ids') or {}
    expected = tuple(candidate['source_record'][key] for key in KEY)
    actual = tuple(ids.get(key) for key in KEY[:-1]) + (ids.get(KEY[-1]) or '',)
    geometry = exact[0].get('geometry') or {}
    return (actual == expected and ids.get('rsdt_addr_flg') == '1'
            and point.get('coordinates_level') == RESIDENCE and geometry.get('type') == 'Point'
            and geometry.get('coordinates') == [cli_number(candidate['longitude']), cli_number(candidate['latitude'])])


def fetch_original(target, url):
    limit = 32 * 1024**2
    with urlopen(url, timeout=60) as response, target.open('wb') as output:
        for chunk in iter(lambda: response.read(1024**2), b''):
            limit -= len(chunk)
            if limit < 0:
                raise ValueError('GSI download limit exceeded')
            output.write(chunk)


def matches_gsi_row(candidate, row):
    return (len(row) == 9 and row[4] == candidate['source_record']['reference_address_code']
            and [float(row[6]), float(row[7])] == [candidate['longitude'], candidate['latitude']]
            and '1:' + row[8] == candidate['precision']['source_map_scale'])


def original_matches(candidate, directory):
    ref = candidate['source_record']['reference_address_code']
    source = re.fullmatch(r'https?://gi\.gsi\.go\.jp/jusho/(\d{5})/[^\s]+', ref)
    if not source or source[1] != candidate['source_record']['lg_code'][:5]:
        return None
    code = source[1]
    url = f'https://saigai.gsi.go.jp/jusho/download/data/{code}.zip'
    target = directory / f'gsi-{code}.zip'
    if not target.exists():
        if len(list(directory.glob('gsi-*.zip'))) >= 8:
            raise ValueError('GSI municipality limit exceeded')
        fetch_original(target, url)
    with ZipFile(target) as archive:
        entry, = (item for item in archive.infolist() if item.filename.lower().endswith('.csv'))
        with io.TextIOWrapper(archive.open(entry), encoding='utf-8-sig', newline='') as stream:
            rows = [row for row in csv.reader(stream) if len(row) == 9 and row[4] == ref]
    if len(rows) != 1 or not matches_gsi_row(candidate, rows[0]):
        return None
    return {'url': url, 'file': Path(entry.filename).name, 'reference_address_code': ref}


def baseline_matches(candidate):
    return (tuple(candidate['source_record'][key] for key in KEY) == BASELINE_KEY
            and (candidate['longitude'], candidate['latitude']) == BASELINE_POINT
            and candidate['precision']['source_map_scale'] == '1:25000'
            and candidate['precision']['coordinate_level'] == 'basic_number_reference_point')


def size(files):
    return sum(file.stat().st_size for file in files if file.is_file())


def compare(args, work, metrics):
    metrics['stage'] = 'read_input'
    baseline = dict(id=BASELINE_ID, name='Public address benchmark', address=BASELINE_ADDRESS,
                    tabelog_url=None, **dict.fromkeys(FIELDS))
    if args.public:
        rows = REVIEW['load_restaurants'](ROOT / 'supabase-config.js', PREFECTURES[args.pref])
    elif args.restaurants_json:
        rows = json.loads(args.restaurants_json.read_text(encoding='utf-8-sig'))
        if not isinstance(rows, list) or any(any(key not in row for key in FIELDS) for row in rows):
            raise ValueError('Local JSON must include all coordinate fields')
    else:
        rows = []
    rows = [row for row in rows if REVIEW['normalize'](row.get('address') or '').startswith(PREFECTURES[args.pref])]
    metrics['store_rows'] = len(rows)
    if args.pref == '23':
        rows.append(baseline)
    if not rows:
        return []

    metrics['stage'] = 'compare_csv'
    start = time.monotonic()
    fixture = None
    if not (args.public or args.restaurants_json or args.csv_dir):
        fixture = json.loads(FIXTURE_PATH.read_text(encoding='utf-8'))
        abr = FixtureAbr(fixture)
        (work / 'cli-fixture.sql').write_text(abr.seed_sql(), encoding='utf-8')
        metrics['pinned_official_subset_bytes'] = FIXTURE_PATH.stat().st_size
    else:
        directory = args.csv_dir or work / 'csv'
        abr = REVIEW['AbrData'](directory, not args.csv_dir, max_download_bytes=256 * 1024**2)
    report = REVIEW['build_review'](rows, abr)
    metrics['csv_seconds'] = round(time.monotonic() - start, 2)
    metrics['csv_zip_bytes'] = 0 if fixture else size(directory / (name + '.zip') for name in abr.sources)
    reasons = Counter(row['reason'] for row in report['skipped'] if row['id'] != BASELINE_ID)
    metrics['held'] = reasons
    candidates = report['candidates']
    if not candidates:
        return []

    metrics['stage'] = 'run_official_cli'
    (work / 'cli-input.txt').write_text(''.join(row['matched_address'] + '\n' for row in candidates), encoding='utf-8')
    with (work / 'cli-diagnostics.log').open('wb') as log:
        try:
            subprocess.run(['bash', str(ROOT / 'tools/run-abr-cli.sh'), str(work), args.pref],
                           stdout=log, stderr=subprocess.STDOUT, check=True, timeout=900)
        except subprocess.SubprocessError:
            stage_file = work / 'cli-stage.txt'
            stage = stage_file.read_text(encoding='ascii').strip() if stage_file.exists() else ''
            if stage in ('source', 'build', 'local_db', 'seed', 'cache', 'geocode'):
                metrics['cli_stage'] = stage
            raise
    metrics.update(json.loads((work / 'cli-metrics.json').read_text(encoding='utf-8')))
    metrics['abrdb_download_bytes'] = size((work / 'downloads').rglob('*'))
    metrics['cache_bytes'] = size((work / 'cache').rglob('*'))
    responses = [json.loads(line) for line in (work / 'cli-result.jsonl').read_text(encoding='utf-8').splitlines()]
    if len(responses) != len(candidates):
        raise ValueError('ABR CLI response count mismatch')

    metrics['stage'] = 'compare_cli_and_gsi'
    matches = []
    start = time.monotonic()
    for candidate, response in zip(candidates, responses):
        baseline_case = candidate['id'] == BASELINE_ID
        verified = cli_agrees(candidate, response)
        original = None
        if verified:
            if fixture:
                original = matches_gsi_row(candidate, fixture['gsi']['row'])
            else:
                original = original_matches(candidate, work)
        if baseline_case:
            metrics['aichi_baseline'] = 'matched' if original and baseline_matches(candidate) else 'held'
        elif original:
            matches.append(dict(candidate, coordinate_acquired_at=datetime.now(timezone.utc).isoformat(),
                                original=original, abr_sources=abr.sources, cli_version='3.0.52',
                                coordinate_processing='Raw CSV values retained; CLI binary32 and six-decimal output compared'))
        else:
            reasons['original_unverified' if verified else 'cli_disagreement'] += 1
    metrics['gsi_check_seconds'] = round(time.monotonic() - start, 2)
    metrics['gsi_zip_bytes'] = size(work.glob('gsi-*.zip'))
    return matches


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pref', choices=PREFECTURES, default='23')
    source = parser.add_mutually_exclusive_group()
    source.add_argument('--public', action='store_true', help='Read public restaurant fields using the existing publishable key')
    source.add_argument('--restaurants-json', type=Path)
    parser.add_argument('--csv-dir', type=Path, help='Use only cached ABR CSV archives')
    parser.add_argument('--output', type=Path, help='Optional local-only candidate report')
    args = parser.parse_args()
    if os.environ.get('GITHUB_ACTIONS') == 'true' and (args.public or args.output or args.restaurants_json or args.csv_dir):
        parser.error('GitHub Actions accepts only the built-in fixture')
    metrics = {'aichi_baseline': 'held' if args.pref == '23' else 'not_requested'}
    start = time.monotonic()
    try:
        with tempfile.TemporaryDirectory(prefix='abr-', dir=os.getenv('RUNNER_TEMP')) as temp:
            matches = compare(args, Path(temp), metrics)
        metrics['candidates'] = len(matches)
        if args.output:
            # This report remains a dry-run and cannot be submitted to the write RPC from the UI.
            with args.output.open('x', encoding='utf-8') as output:
                json.dump({'mode': 'dry_run', 'candidates': matches}, output, ensure_ascii=False, indent=2)
        metrics['stage'] = 'complete'
    except HTTPError as error:
        metrics['error'] = type(error).__name__
        metrics['http_status'] = error.code
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError) as error:
        metrics['error'] = type(error).__name__
    metrics['wall_seconds'] = round(time.monotonic() - start, 2)
    summary = json.dumps(metrics, indent=2, sort_keys=True)
    print(summary)
    if os.environ.get('GITHUB_STEP_SUMMARY'):
        with open(os.environ['GITHUB_STEP_SUMMARY'], 'a', encoding='utf-8') as output:
            output.write('### ABR dry-run\n\n```json\n' + summary + '\n```\n')
    return int('error' in metrics or metrics['aichi_baseline'] == 'held')


if __name__ == '__main__':
    raise SystemExit(main())
