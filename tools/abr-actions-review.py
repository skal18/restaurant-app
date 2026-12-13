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
    if len(rows) != 1:
        return None
    row, = rows
    if ([float(row[6]), float(row[7])] != [candidate['longitude'], candidate['latitude']]
            or '1:' + row[8] != candidate['precision']['source_map_scale']):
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
    directory = args.csv_dir or work / 'csv'
    abr = REVIEW['AbrData'](directory, not args.csv_dir, max_download_bytes=256 * 1024**2)
    report = REVIEW['build_review'](rows, abr)
    metrics['csv_seconds'] = round(time.monotonic() - start, 2)
    metrics['csv_zip_bytes'] = size(directory / (name + '.zip') for name in abr.sources)
    reasons = Counter(row['reason'] for row in report['skipped'] if row['id'] != BASELINE_ID)
    metrics['held'] = reasons
    candidates = report['candidates']
    if not candidates:
        return []

    metrics['stage'] = 'run_official_cli'
    (work / 'cli-input.txt').write_text(''.join(row['matched_address'] + '\n' for row in candidates), encoding='utf-8')
    with (work / 'cli-diagnostics.log').open('wb') as log:
        subprocess.run(['bash', str(ROOT / 'tools/run-abr-cli.sh'), str(work), args.pref],
                       stdout=log, stderr=subprocess.STDOUT, check=True, timeout=900)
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
        fixture = candidate['id'] == BASELINE_ID
        verified = cli_agrees(candidate, response)
        original = original_matches(candidate, work) if verified else None
        if fixture:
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
