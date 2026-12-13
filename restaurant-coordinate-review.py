"""Generate a review-only batch of coordinates from the Digital Agency's ABR data."""

import argparse
import base64
from collections import Counter, defaultdict
import csv
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
from pathlib import Path
import re
import shutil
import sys
import time
from tempfile import NamedTemporaryFile
import unicodedata
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from uuid import UUID
from zipfile import BadZipFile, ZipFile


ROOT = Path(__file__).resolve().parent
ABR = 'https://data.address-br.digital.go.jp'
ATTRIBUTION = {
    'publisher': 'デジタル庁',
    'dataset': 'アドレス・ベース・レジストリ',
    'dataset_url': 'https://www.digital.go.jp/policies/base_registry_address',
    'terms_url': 'https://www.digital.go.jp/policies/base_registry_address_tos',
    'license': '公共データ利用規約（第1.0版）',
    'attribution': 'デジタル庁「アドレス・ベース・レジストリ」をもとにRestaurant Appの確認用に加工',
    'underlying_coordinate_dataset': '国土地理院 電子国土基本図（地名情報）「住居表示住所」',
    'underlying_coordinate_dataset_url': 'https://www.gsi.go.jp/kihonjohochousa/jukyo_jusho.html',
}
PREFECTURES = '''
北海道 青森県 岩手県 宮城県 秋田県 山形県 福島県 茨城県 栃木県 群馬県
埼玉県 千葉県 東京都 神奈川県 新潟県 富山県 石川県 福井県 山梨県 長野県
岐阜県 静岡県 愛知県 三重県 滋賀県 京都府 大阪府 兵庫県 奈良県 和歌山県
鳥取県 島根県 岡山県 広島県 山口県 徳島県 香川県 愛媛県 高知県 福岡県
佐賀県 長崎県 熊本県 大分県 宮崎県 鹿児島県 沖縄県
'''.split()
PREF_CODES = {name: '{:02d}'.format(i) for i, name in enumerate(PREFECTURES, 1)}
TOWN_KEY = ('lg_code', 'machiaza_id')
RESIDENCE_KEY = TOWN_KEY + ('blk_id', 'rsdt_id', 'rsdt2_id')
USER_AGENT = 'RestaurantApp-coordinate-review/1.0'
JST = timezone(timedelta(hours=9))
COORDINATE_FIELDS = ('latitude', 'longitude', 'coordinate_source', 'coordinate_precision', 'coordinate_acquired_at')
REVIEW_IDENTITY_FIELDS = ('id', 'name', 'address', 'tabelog_url')
REFERENCE_SCALES = ('2500', '25000')
REASONS = {
    'existing_coordinate': '緯度または経度が登録済み',
    'manually_cleared_coordinate': '座標が手動で削除された店舗',
    'existing_coordinate_provenance': '座標の取得元・精度・取得日時のいずれかが記録済み',
    'missing_address': '住所が未登録',
    'unconfirmed_prefecture': '都道府県を特定できない',
    'unconfirmed_address': '町字と住居番号の組み合わせを確認できない',
    'ambiguous_town': '町字の照合結果が複数ある',
    'residence_number_not_found': '同じ住居番号の有効なマスター行がない',
    'ambiguous_residence_number': '同じ住所に対応する住居番号の行が複数ある',
    'no_residence_coordinate': '住居番号に対応する座標がない',
    'ambiguous_coordinate': '同じ住居番号に対応する座標が複数ある',
    'unverified_coordinate_quality': '座標の出典または精度の採用条件を満たさない',
}


def load_restaurants(config_path, prefecture=None):
    config = config_path.read_text(encoding='utf-8-sig')
    url = re.search(r"""\bprojectUrl\s*=\s*['"](https://[a-z0-9-]+\.supabase\.co)['"]""", config)
    key = re.search(r"""\bpublishableKey\s*=\s*['"]([\w.-]+)['"]""", config)
    if not url or not key:
        raise ValueError('supabase-config.js の公開クライアント設定が見つかりません。')
    key = key[1]
    headers = {'apikey': key, 'User-Agent': USER_AGENT}
    if not key.startswith('sb_publishable_'):
        parts = key.split('.')
        if len(parts) != 3:
            raise ValueError('公開キーまたは従来の anon キーを指定してください。')
        claims = json.loads(base64.urlsafe_b64decode(parts[1] + '=' * (-len(parts[1]) % 4)))
        if claims.get('role') != 'anon':
            raise ValueError('従来のキーには anon ロールが必要です。')
        headers['Authorization'] = 'Bearer ' + key
    rows = []
    params = {'select': ','.join(REVIEW_IDENTITY_FIELDS + COORDINATE_FIELDS), 'order': 'id.asc', 'limit': 500}
    params.update({field: 'is.null' for field in COORDINATE_FIELDS})
    if prefecture:
        params['address'] = 'like.' + prefecture + '*'
    endpoint = url[1] + '/rest/v1/restaurants?'
    while True:
        with urlopen(Request(endpoint + urlencode(params), headers=headers), timeout=25) as response:
            page = json.load(response)
        if not isinstance(page, list):
            raise ValueError('Supabase から店舗一覧を取得できませんでした。')
        if not page:
            return rows
        next_cursor = 'gt.' + str(UUID(page[-1]['id']))
        if next_cursor == params.get('id'):
            raise ValueError('Supabase のページ取得位置が更新されませんでした。')
        rows.extend(page)
        params['id'] = next_cursor


class AbrData:
    def __init__(self, directory, allow_download, max_download_bytes=None):
        self.directory = directory
        self.allow_download = allow_download
        self.sources = {}
        self.remaining_download_bytes = max_download_bytes

    def rows(self, dataset, pref, required):
        filename = '{}_pref{}.csv'.format(dataset, pref)
        source = '{}/{}/pref/{}.zip'.format(ABR, dataset, filename)
        path = self.directory / (filename + '.zip')
        if not path.exists():
            if not self.allow_download:
                raise ValueError('キャッシュに {} がありません。'.format(path.name))
            self.directory.mkdir(parents=True, exist_ok=True)
            request = Request(source, headers={'User-Agent': USER_AGENT})
            for attempt in range(3):
                try:
                    response = urlopen(request, timeout=60)
                    break
                except HTTPError as error:
                    if attempt == 2 or error.code not in (408, 429, 500, 502, 503, 504):
                        raise
                    time.sleep(2 ** attempt)
            with response, path.with_suffix('.part').open('wb') as output:
                if self.remaining_download_bytes is None:
                    shutil.copyfileobj(response, output)
                else:
                    for chunk in iter(lambda: response.read(1024 * 1024), b''):
                        self.remaining_download_bytes -= len(chunk)
                        if self.remaining_download_bytes < 0:
                            raise ValueError('ABR ZIP download limit exceeded')
                        output.write(chunk)
            path.with_suffix('.part').replace(path)
        with ZipFile(path) as archive, archive.open(filename) as member:
            reader = csv.DictReader(io.TextIOWrapper(member, encoding='utf-8-sig', newline=''))
            if not set(required).issubset(reader.fieldnames or ()):
                raise ValueError('{} のCSV形式を確認してください。'.format(filename))
            digest = hashlib.sha256()
            with path.open('rb') as raw:
                for chunk in iter(lambda: raw.read(1024 * 1024), b''):
                    digest.update(chunk)
            self.sources[filename] = {'url': source, 'sha256': digest.hexdigest()}
            yield from reader


def normalize(value):
    value = unicodedata.normalize('NFKC', value).strip()
    value = re.sub(r'^〒?\d{3}[-−]\d{4}\s*', '', value)
    value = re.sub(r'(?<=\d)[‐‑‒–—―−ー](?=\d)', '-', value)

    def chome(match):
        text = match[1]
        digits = dict(zip('〇一二三四五六七八九', range(10)))
        if '十' in text:
            tens, units = text.split('十')
            number = 10 * (digits[tens] if tens else 1) + (digits[units] if units else 0)
        else:
            number = int(text) if text.isdecimal() else digits[text]
        return str(number) + '-'

    return re.sub(r'([0-9]+|[一二三四五六七八九]?十[一二三四五六七八九]?|[一二三四五六七八九])丁目', chome, value)


def parse_residence(rest):
    # A whitespace-separated building/floor name may follow the complete numeric address.
    match = re.fullmatch(r'(\d+)(?:-|番地の?|番)(\d+)(?:[-の](\d+))?号?(?:\s+(.+))?', rest.strip())
    if not match:
        return None
    suffix = match[4]
    if suffix and not re.match(r'(?:[^\W\d_]|\d+(?:F\b|階))', suffix, re.IGNORECASE):
        return None
    if suffix and re.match(r'(?:付近|周辺|近く|地先|向かい|隣(?:接|り|の)|交差点)', suffix):
        return None
    return (match[1], match[2], match[3] or ''), suffix


def key(row, fields):
    return tuple(row[field] for field in fields)


def in_effect(row, as_of):
    start, end = row['efct_date'], row['ablt_date']
    return (not start or start <= as_of) and (not end or end > as_of)


def resolve_prefecture(abr, pref, shops):
    components = ('pref', 'county', 'city', 'ward', 'oaza_cho', 'chome', 'koaza')
    validity = ('efct_date', 'ablt_date')
    as_of = datetime.now(JST).date().isoformat()
    town_rows = defaultdict(set)
    for town in abr.rows('mt_town', pref, TOWN_KEY + components + validity):
        if in_effect(town, as_of):
            town_rows[normalize(''.join(key(town, components)))].add(key(town, TOWN_KEY))
    wanted = defaultdict(list)
    outcomes = {}
    for shop in shops:
        shop_id = shop['id']
        address = normalize(shop['address'])
        town_prefix = next((address[:length] for length in range(len(address), 0, -1)
                            if address[:length] in town_rows), '')
        numbers = parse_residence(address[len(town_prefix):])
        towns = town_rows.get(town_prefix, ())
        if len(towns) == 1 and numbers:
            wanted[next(iter(towns)) + numbers[0]].append((shop_id, town_prefix, numbers))
        else:
            outcomes[shop_id] = 'ambiguous_town' if len(towns) > 1 else 'unconfirmed_address'
    if not wanted:
        return outcomes

    number_fields = ('blk_num', 'rsdt_num', 'rsdt_num2')
    flags = ('rsdt_addr_flg', 'rsdt_addr_mtd_code', 'basic_rsdt_div')
    residences = defaultdict(set)
    municipality_codes = {address_key[0] for address_key in wanted}
    for row in abr.rows('mt_rsdtdsp_rsdt', pref, RESIDENCE_KEY + number_fields + flags + validity):
        if row['lg_code'] not in municipality_codes:
            continue
        address_key = key(row, TOWN_KEY) + key(row, number_fields)
        if address_key in wanted and in_effect(row, as_of) and key(row, flags[:2]) == ('1', '1'):
            residences[address_key].add(key(row, RESIDENCE_KEY))

    coordinate_ids = {next(iter(ids)) for ids in residences.values() if len(ids) == 1}
    points = defaultdict(list)
    fields = ('rep_lat', 'rep_lon', 'rep_srid', 'rep_scale', 'rep_src_code',
              'rsdt_addr_code_rdbl', 'rsdt_addr_data_mnt_date')
    if coordinate_ids:
        for row in abr.rows('mt_rsdtdsp_rsdt_pos', pref, RESIDENCE_KEY + fields + flags):
            if row['lg_code'] not in municipality_codes:
                continue
            ref = key(row, RESIDENCE_KEY)
            if ref in coordinate_ids:
                points[ref].append(row)
    for address_key, matches in wanted.items():
        residence_ids = residences.get(address_key, ())
        result = 'residence_number_not_found'
        if len(residence_ids) > 1:
            result = 'ambiguous_residence_number'
        if len(residence_ids) == 1:
            ref = next(iter(residence_ids))
            result = check_point(points.get(ref, ()), ref)
        for shop_id, prefix, (numbers, suffix) in matches:
            outcomes[shop_id] = dict(result, matched_address=prefix + '-'.join(filter(None, numbers)),
                                     building_suffix=suffix) if isinstance(result, dict) else result
    return outcomes


def check_point(rows, ref):
    if not rows:
        return 'no_residence_coordinate'
    if len(rows) != 1:
        return 'ambiguous_coordinate'
    row = rows[0]
    if (row['rep_srid'] != 'EPSG:6668' or row['rep_scale'] not in REFERENCE_SCALES or row['rep_src_code'] != '1'
            or row['rsdt_addr_flg'] != '1' or row['rsdt_addr_mtd_code'] != '1'
            or row['basic_rsdt_div'] not in ('0', '1') or not row['rsdt_addr_code_rdbl']):
        return 'unverified_coordinate_quality'
    try:
        latitude, longitude = float(row['rep_lat']), float(row['rep_lon'])
    except ValueError:
        return 'unverified_coordinate_quality'
    if not (20 <= latitude <= 46 and 122 <= longitude <= 154):
        return 'unverified_coordinate_quality'
    return {
        'latitude': latitude,
        'longitude': longitude,
        'precision': {
            'address_match': 'exact_residence_number',
            'coordinate_level': 'basic_number_reference_point' if row['basic_rsdt_div'] == '0'
            else 'residence_number_reference_point',
            'coordinate_level_label': '基礎番号の参照点' if row['basic_rsdt_div'] == '0' else '住居番号の参照点',
            'coordinate_reference_system': row['rep_srid'],
            'source_map_scale': '1:' + row['rep_scale'],
            'verified_store_position': False,
            'requires_manual_verification_before_registration': True,
        },
        'source_record': dict(zip(RESIDENCE_KEY, ref),
                              rep_src_code=row['rep_src_code'],
                              reference_address_code=row['rsdt_addr_code_rdbl'],
                              source_record_date=row['rsdt_addr_data_mnt_date']),
    }


def build_review(restaurants, abr):
    by_pref = defaultdict(list)
    outcomes = {}
    ids = set()
    for shop in restaurants:
        if any(field not in shop for field in REVIEW_IDENTITY_FIELDS):
            raise ValueError('店舗JSONには id、name、address、tabelog_url が必要です。未登録の値は null としてください。')
        shop_id = shop['id']
        if shop_id in ids:
            raise ValueError('店舗IDが重複しています。')
        ids.add(shop_id)
        if shop['latitude'] is not None or shop['longitude'] is not None:
            outcomes[shop_id] = 'existing_coordinate'
        elif shop.get('coordinate_source') == 'manual':
            outcomes[shop_id] = 'manually_cleared_coordinate'
        elif any(shop.get(field) is not None for field in COORDINATE_FIELDS[2:]):
            outcomes[shop_id] = 'existing_coordinate_provenance'
        elif not shop.get('address') or not shop['address'].strip():
            outcomes[shop_id] = 'missing_address'
        else:
            address = normalize(shop['address'])
            pref = next((code for name, code in PREF_CODES.items() if address.startswith(name)), None)
            if pref:
                by_pref[pref].append(shop)
            else:
                outcomes[shop_id] = 'unconfirmed_prefecture'
    for pref, shops in by_pref.items():
        outcomes.update(resolve_prefecture(abr, pref, shops))
    candidates, skipped = [], []
    for shop in restaurants:
        result = outcomes[shop['id']]
        entry = {field: shop[field] for field in REVIEW_IDENTITY_FIELDS}
        if isinstance(result, dict):
            candidates.append(dict(entry, **result))
        else:
            skipped.append(dict(entry, reason=result, reason_label=REASONS[result]))
    return {
        'generated_at': datetime.now(timezone.utc).isoformat(),
        'mode': 'review_only',
        'source': dict(ATTRIBUTION, files=abr.sources),
        'summary': {'total': len(restaurants), 'candidates': len(candidates),
                    'skipped': len(skipped), 'skipped_by_reason': dict(Counter(row['reason'] for row in skipped))},
        'candidates': candidates,
        'skipped': skipped,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--restaurants-json', type=Path, help='Use a local JSON array instead of the public Supabase API.')
    parser.add_argument('--cache-dir', type=Path, default=ROOT / 'data' / 'abr')
    parser.add_argument('--offline', action='store_true', help='Use only a local restaurant JSON and cached ABR data.')
    parser.add_argument('--output', type=Path, default=ROOT / 'exports' / 'restaurant-coordinate-review.json')
    args = parser.parse_args()
    if args.offline and not args.restaurants_json:
        parser.error('--offline requires --restaurants-json')
    if args.restaurants_json and args.output.resolve() == args.restaurants_json.resolve():
        parser.error('Input and output must be different files.')
    try:
        restaurants = (json.loads(args.restaurants_json.read_text(encoding='utf-8-sig'))
                       if args.restaurants_json else load_restaurants(ROOT / 'supabase-config.js'))
        if not isinstance(restaurants, list):
            raise ValueError('店舗JSONは配列で指定してください。')
        report = build_review(restaurants, AbrData(args.cache_dir, not args.offline))
        args.output.parent.mkdir(parents=True, exist_ok=True)
        with NamedTemporaryFile(mode='w', encoding='utf-8', dir=args.output.parent, delete=False) as temp:
            json.dump(report, temp, ensure_ascii=False, indent=2, allow_nan=False)
            temp.write('\n')
        Path(temp.name).replace(args.output)
    except HTTPError as error:
        parser.exit(1, 'Public data download failed (HTTP {}).\n'.format(error.code))
    except (OSError, URLError, ValueError, KeyError, BadZipFile) as error:
        parser.exit(1, '{}\n'.format(error))
    print(json.dumps(report['summary']))
    print(args.output)


if __name__ == '__main__':
    main()
