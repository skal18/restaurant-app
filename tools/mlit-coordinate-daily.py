"""Fill blank restaurant coordinates from MLIT block-level address reference points."""

from collections import defaultdict
import csv
import io
import math
from pathlib import Path
import re
import runpy
from zipfile import BadZipFile, ZipFile


DAILY = runpy.run_path(str(Path(__file__).with_name('gsi-coordinate-daily.py')))
ABR = DAILY['ABR']
normalize = ABR['normalize']
VERSION = '24.0a'
YEAR = '2025'
DOWNLOAD = f'https://nlftp.mlit.go.jp/isj/dls/data/{VERSION}'
COLUMNS = ('都道府県名', '市区町村名', '大字・丁目名', '小字・通称名', '街区符号・地番',
           '座標系番号', 'Ｘ座標', 'Ｙ座標', '緯度', '経度', '住居表示フラグ', '代表フラグ',
           '更新前履歴フラグ', '更新後履歴フラグ')


def address_number(rest, residential):
    parts = ABR['parse_residence'](rest)
    if residential:
        return parts[0][0] if parts and '番地' not in rest.split()[0] else None
    if parts:
        return '-'.join(filter(None, parts[0]))
    single = re.fullmatch(r'(\d+)(?:番地|番)?', rest.strip())
    return single[1] if single else None


def lookup(body, filename, shops):
    matches = defaultdict(set)
    town_lengths = defaultdict(int)
    with ZipFile(io.BytesIO(body)) as archive:
        member = archive.getinfo(filename)
        if member.file_size > 128 * 1024**2:
            raise ValueError('unexpected_archive_size')
        with io.TextIOWrapper(archive.open(member), encoding='cp932', newline='') as stream:
            rows = csv.DictReader(stream, strict=True)
            if tuple(rows.fieldnames or ()) != COLUMNS:
                raise ValueError('unexpected_csv_header')
            for row in rows:
                if '3' in (row['更新前履歴フラグ'], row['更新後履歴フラグ']):
                    continue
                locality = normalize(''.join(row[field] for field in COLUMNS[:4]))
                for index, address in shops:
                    if len(locality) < town_lengths[index] or not address.startswith(locality):
                        continue
                    if len(locality) > town_lengths[index]:
                        town_lengths[index] = len(locality)
                        matches[index].clear()
                    kind = row['住居表示フラグ']
                    if kind not in ('0', '1') or row['代表フラグ'] != '1':
                        continue
                    number = address_number(address[len(locality):], kind == '1')
                    if not number or number != normalize(row['街区符号・地番']):
                        continue
                    lat, lon = float(row['緯度']), float(row['経度'])
                    if math.isfinite(lat) and math.isfinite(lon) and 20 <= lat <= 46 and 122 <= lon <= 154:
                        precision = 'block_reference_point' if kind == '1' else 'parcel_reference_point'
                        matches[index].add((lat, lon, precision))
    return matches


def review(shops):
    results = []
    prefectures = defaultdict(list)
    archives = []
    for shop in shops:
        result = {key: shop.get(key) for key in ABR['REVIEW_IDENTITY_FIELDS']}
        results.append(result)
        result.update(status='held')
        reason = DAILY['screen_saved_address'](shop, None)
        if reason and reason != 'parcel_address':
            result['reason'] = reason
            continue
        address = normalize(shop['address'])
        pref = next((code for name, code in ABR['PREF_CODES'].items() if address.startswith(name)), None)
        if pref is None:
            result['reason'] = 'prefecture_not_found'
            continue
        prefectures[pref].append((len(results) - 1, address))

    for pref, targets in prefectures.items():
        url = f'{DOWNLOAD}/{pref}000-{VERSION}.zip'
        filename = f'{pref}_{YEAR}.csv'
        body, meta = DAILY['GSI']['load_official'](url, 32 * 1024**2)
        archives.append(meta)
        try:
            matches = lookup(body, filename, targets) if body else None
        except (BadZipFile, KeyError, UnicodeError, csv.Error, TypeError, ValueError):
            meta['error'] = 'invalid_mlit_archive'
            matches = None
        for index, _ in targets:
            result = results[index]
            if matches is None:
                result['reason'] = 'mlit_archive_unavailable'
                continue
            points = matches[index]
            if len(points) != 1:
                result['reason'] = 'ambiguous_reference_point' if points else 'exact_block_or_parcel_not_found'
                continue
            lat, lon, precision = next(iter(points))
            result.update(status='candidate', latitude=lat, longitude=lon, coordinate_precision=precision,
                          coordinate_dataset_file=filename, coordinate_acquired_at=meta['acquired_at'])
    return {'results': results, 'catalogs': [], 'archives': archives}


if __name__ == '__main__':
    raise SystemExit(DAILY['run_daily'](__doc__, review, 'apply_mlit_restaurant_coordinates',
                                       'MLIT_COORDINATE_AUTOMATION_ENABLED',
                                       ('coordinate_precision', 'coordinate_dataset_file')))
