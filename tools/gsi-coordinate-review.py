"""Read-only restaurant coordinate review using official GSI address archives."""

import argparse
from collections import defaultdict
import csv
from datetime import date, datetime
from decimal import Decimal, InvalidOperation
import hashlib
from html.parser import HTMLParser
import io
import json
from pathlib import Path, PurePosixPath
import re
import runpy
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
from zipfile import BadZipFile, ZipFile


ROOT = Path(__file__).resolve().parents[1]
ABR = runpy.run_path(str(ROOT / 'restaurant-coordinate-review.py'))
normalize = ABR['normalize']
parse_residence = ABR['parse_residence']
JST = ABR['JST']
DOWNLOAD = 'https://saigai.gsi.go.jp/jusho/download'
DATASET = 'https://www.gsi.go.jp/kihonjohochousa/jukyo_jusho.html'
SOURCE = 'gsi_residential_address'
MAX_ARCHIVE = 32 * 1024**2
VERIFICATION_DAYS = 30


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def fetch(url, limit):
    request = Request(url, headers={'User-Agent': ABR['USER_AGENT']})
    with build_opener(NoRedirect()).open(request, timeout=25) as response:
        if response.status != 200:
            raise ValueError('unexpected_http_response')
        body = response.read(limit + 1)
        if len(body) > limit:
            raise ValueError('download_size_limit')
        return body, {
            'url': url, 'http_status': response.status, 'bytes': len(body),
            'sha256': hashlib.sha256(body).hexdigest(),
            'acquired_at': datetime.now(JST).isoformat(),
            'last_modified': response.headers.get('Last-Modified'),
        }


class Municipalities(HTMLParser):
    def __init__(self, pref):
        super().__init__()
        self.pattern = re.compile(r'\.\./data/(' + pref + r'\d{3})\.zip')
        self.municipalities = defaultdict(set)
        self.current = None
        self.label = []

    def handle_starttag(self, tag, attrs):
        if tag == 'a':
            self.current = self.pattern.fullmatch(dict(attrs).get('href') or '')
            self.label = []

    def handle_data(self, data):
        if self.current:
            self.label.append(data)

    def handle_endtag(self, tag):
        if tag == 'a' and self.current:
            name = normalize(''.join(self.label))
            if re.fullmatch(r'[^\s0-9]+[市区町村]', name):
                self.municipalities[name].add(self.current[1])
            self.current = None


def municipality_for(address, prefecture, municipalities):
    rest = address[len(prefecture):]
    matches = [name for name in municipalities if rest.startswith(name)]
    if not matches:
        return None, 'municipality_not_in_gsi_catalog'
    name = max(matches, key=len)
    codes = municipalities[name]
    if len(codes) != 1:
        return None, 'ambiguous_municipality'
    return (next(iter(codes)), rest[len(name):]), None


def screen(shop, today):
    if any(field not in shop for field in ABR['COORDINATE_FIELDS']):
        return 'missing_coordinate_fields'
    if any(shop[field] is not None for field in ABR['COORDINATE_FIELDS']):
        return 'existing_coordinate_or_provenance'
    evidence = shop.get('official_evidence') or {}
    try:
        checked = date.fromisoformat(evidence.get('verified_on', ''))
    except (TypeError, ValueError):
        return 'current_address_unverified'
    url = urlsplit(evidence.get('url') or '')
    if (not 0 <= (today - checked).days <= VERIFICATION_DAYS or url.scheme != 'https'
            or not url.hostname or not shop.get('tabelog_url') or not shop.get('address')
            or normalize(evidence.get('name') or '') != normalize(shop['name'])
            or normalize(evidence.get('address') or '') != normalize(shop['address'])):
        return 'current_address_unverified'
    if shop.get('address_type') == 'parcel':
        return 'parcel_address'
    if shop.get('address_type') != 'residential' or '番地' in normalize(shop['address']):
        return 'address_type_unverified'
    return None


def lookup(body, code, address):
    with ZipFile(io.BytesIO(body)) as archive:
        csv_files = [member for member in archive.infolist() if member.filename.lower().endswith('.csv')]
        if len(csv_files) != 1 or csv_files[0].file_size > 256 * 1024**2:
            raise ValueError('unexpected_csv_layout')
        member = csv_files[0]
        filename = re.fullmatch(r'(?:' + code + r'/)?j' + code + r'[a-z]?_(\d{8})\.csv', member.filename)
        if not filename:
            raise ValueError('unexpected_csv_filename')
        csv_path = PurePosixPath(member.filename)
        prj_name = csv_path.with_suffix('.prj').name
        possible_prj = {str(csv_path.parent / prj_name), str(csv_path.parent / 'shp' / prj_name)}
        projections = [info for info in archive.infolist() if info.filename in possible_prj]
        if len(projections) != 1 or projections[0].file_size > 8192:
            raise ValueError('datum_unverified')
        projection = archive.read(projections[0]).decode('utf-8-sig').strip()
        if not projection.startswith('GEOGCS["JGD2024",DATUM["Japanese_Geodetic_Datum_2024",'):
            raise ValueError('datum_unverified')
        exact = []
        different_branch = False
        with io.TextIOWrapper(archive.open(member), encoding='utf-8-sig', newline='') as stream:
            for row in csv.reader(stream, strict=True):
                if len(row) != 9 or row[0] != code:
                    raise ValueError('unexpected_csv_row')
                _, town, block, basic, reference, _, longitude, latitude, level = row
                town = normalize(town)
                if not address.startswith(town):
                    continue
                parts = parse_residence(address[len(town):])
                if not parts:
                    continue
                (wanted_block, wanted_number, branch), suffix = parts
                if normalize(block) != wanted_block:
                    continue
                basic = normalize(basic)
                if basic == '-'.join(filter(None, (wanted_number, branch))):
                    exact.append((reference, longitude, latitude, level, suffix))
                elif basic.split('-')[0] == wanted_number:
                    different_branch = True
    if len(exact) != 1:
        reason = 'ambiguous_reference_point' if exact else (
            'branch_mismatch' if different_branch else 'exact_address_not_found')
        return {'status': 'held', 'reason': reason}
    reference, lng_text, lat_text, level, suffix = exact[0]
    if (level not in ABR['REFERENCE_SCALES'] or not re.fullmatch(
            r'https?://gi\.gsi\.go\.jp/jusho/' + code + r'/[^\s]+', reference)):
        return {'status': 'held', 'reason': 'reference_quality_unverified'}
    try:
        latitude, longitude = Decimal(lat_text), Decimal(lng_text)
    except InvalidOperation:
        return {'status': 'held', 'reason': 'invalid_coordinate'}
    if (not latitude.is_finite() or not longitude.is_finite()
            or not 20 <= latitude <= 46 or not 122 <= longitude <= 154):
        return {'status': 'held', 'reason': 'invalid_coordinate'}
    return {
        'status': 'candidate', 'latitude': lat_text, 'longitude': lng_text,
        'coordinate_precision': 'basic_number_reference_point',
        'map_information_level': int(level), 'datum': 'JGD2024', 'reference_code': reference,
        'archive_member': member.filename, 'archive_version': filename[1],
        'building_suffix': suffix, 'coordinate_transformed': False,
    }


def load_official(url, limit):
    try:
        return fetch(url, limit)
    except HTTPError as error:
        return None, {'url': url, 'http_status': error.code, 'error': 'official_http_error'}
    except (URLError, OSError, ValueError) as error:
        return None, {'url': url, 'error': type(error).__name__}


def review(shops, screen_address=screen):
    catalogs, archives = {}, {}
    today = datetime.now(JST).date()
    results = []
    for shop in shops:
        entry = {key: shop.get(key) for key in ABR['REVIEW_IDENTITY_FIELDS']}
        entry.update(status='held', coordinate_source=SOURCE)
        results.append(entry)
        reason = screen_address(shop, today)
        if reason and reason != 'parcel_address':
            entry['reason'] = reason
            continue
        address = normalize(shop['address'])
        prefecture = next((name for name in ABR['PREF_CODES'] if address.startswith(name)), None)
        if not prefecture:
            entry['reason'] = 'prefecture_not_found'
            continue
        pref = ABR['PREF_CODES'][prefecture]
        if pref not in catalogs:
            body, meta = load_official(f'{DOWNLOAD}/pref/{pref}.html', 1024**2)
            parser = Municipalities(pref)
            if body:
                # The official pages declare UTF-8. An unreadable or empty catalog is held.
                try:
                    parser.feed(body.decode('utf-8-sig'))
                except UnicodeDecodeError:
                    meta['error'] = 'catalog_encoding_unverified'
            catalogs[pref] = (parser.municipalities, meta)
        municipalities, catalog = catalogs[pref]
        entry['municipality_catalog'] = catalog['url']
        if not municipalities:
            entry['reason'] = 'gsi_catalog_unavailable'
            continue
        locality, unmatched = municipality_for(address, prefecture, municipalities)
        if not locality:
            entry['reason'] = unmatched
            continue
        code, remainder = locality
        entry['municipality_code'] = code
        if code not in archives:
            archives[code] = load_official(f'{DOWNLOAD}/data/{code}.zip', MAX_ARCHIVE)
        body, source = archives[code]
        entry['source_url'] = source['url']
        if reason == 'parcel_address':
            entry['reason'] = reason
        elif body is None:
            entry['reason'] = 'gsi_archive_unavailable'
        else:
            try:
                entry.update(lookup(body, code, remainder))
                if entry['status'] == 'candidate':
                    entry['coordinate_acquired_at'] = source['acquired_at']
                    if shop.get('official_evidence'):
                        entry['official_evidence'] = shop['official_evidence']
            except (BadZipFile, KeyError, UnicodeError, csv.Error, ValueError, OSError) as error:
                entry['reason'] = str(error) if type(error) is ValueError else 'gsi_archive_invalid'
    return {
        'mode': 'gsi_direct_review_only', 'source': DATASET, 'results': results,
        'catalogs': [meta for _, meta in catalogs.values()],
        'archives': [meta for _, meta in archives.values()],
    }


def compare_benchmark(shops, report):
    passed = True
    for shop, row in zip(shops, report['results'], strict=True):
        if row['status'] == 'candidate':
            point = f"{row['latitude']},{row['longitude']},{row['map_information_level']}"
            digest = hashlib.sha256(point.encode('ascii')).hexdigest()
            match = digest == shop.get('expected_point_sha256')
        else:
            match = row['reason'] == shop.get('expected_hold')
        print(json.dumps({key: row[key] for key in ('id', 'status', 'municipality_code', 'reason')
                          if key in row} | {'benchmark_match': match}, ensure_ascii=False))
        passed &= match
    return passed


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('input', type=Path)
    parser.add_argument('--output', type=Path, help='Optional detailed report for private local use.')
    parser.add_argument('--benchmark', action='store_true')
    args = parser.parse_args()
    shops = json.loads(args.input.read_text(encoding='utf-8-sig'))
    report = review(shops)
    if args.output:
        with args.output.open('x', encoding='utf-8') as output:
            json.dump(report, output, ensure_ascii=False, indent=2, allow_nan=False)
    if args.benchmark:
        for key in ('catalogs', 'archives'):
            for record in report[key]:
                print(json.dumps({**record, 'kind': key}, ensure_ascii=False))
        return 0 if compare_benchmark(shops, report) else 1
    print(json.dumps({'mode': report['mode'], 'candidates': sum(
        row['status'] == 'candidate' for row in report['results']), 'total': len(shops)}))
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
