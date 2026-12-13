import copy
import csv
import io
import json
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile


ABR = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools/abr-actions-review.py'))
REFERENCE = 'http://gi.gsi.go.jp/jusho/23106/OOS-3/36/44'


def sample():
    longitude, latitude = ABR['BASELINE_POINT']
    address = ABR['BASELINE_ADDRESS']
    ids = dict(zip(ABR['KEY'], ABR['BASELINE_KEY']))
    candidate = {'latitude': latitude, 'longitude': longitude, 'matched_address': address,
                 'source_record': dict(ids, reference_address_code=REFERENCE),
                 'precision': {'source_map_scale': '1:25000', 'coordinate_level': 'basic_number_reference_point'}}
    feature = {'geometry': {'type': 'Point', 'coordinates': [136.902557, 35.158649]},
               'properties': {'ids': dict(ids, rsdt2_id=None, rsdt_addr_flg='1'), 'score': 1,
                              'match_level': 'rsdtdsp_rsdt', 'coordinates_level': 'rsdtdsp_rsdt',
                              'unmatched_address': None}}
    return candidate, {'type': 'FeatureCollection', 'query': {'address': address}, 'features': [feature]}


class AbrComparison(unittest.TestCase):
    def test_pinned_public_rows_match_original_without_network(self):
        fixture = json.loads(ABR['FIXTURE_PATH'].read_text(encoding='utf-8'))
        abr = ABR['FixtureAbr'](fixture)
        shop = dict(id=ABR['BASELINE_ID'], name='QA', address=ABR['BASELINE_ADDRESS'],
                    tabelog_url=None, **dict.fromkeys(ABR['FIELDS']))
        candidate, = ABR['REVIEW']['build_review']([shop], abr)['candidates']
        self.assertTrue(ABR['baseline_matches'](candidate))
        self.assertTrue(ABR['matches_gsi_row'](candidate, fixture['gsi']['row']))
        self.assertIn('136.902559616', abr.seed_sql())

    def test_rounding_and_exact_residence(self):
        candidate, response = sample()
        self.assertTrue(ABR['cli_agrees'](candidate, response))
        self.assertTrue(ABR['baseline_matches'](candidate))

    def test_rejects_different_id_branch_fallback_fuzzy_and_remainder(self):
        for field, value in [('ids', {}), ('coordinates_level', 'rsdtdsp_blk'), ('match_level', 'parcel'),
                             ('score', 0.9), ('unmatched_address', ['-12'])]:
            candidate, response = sample()
            response['features'][0]['properties'][field] = value
            with self.subTest(field=field):
                self.assertFalse(ABR['cli_agrees'](candidate, response))
        candidate, response = sample()
        response['features'][0]['properties']['ids']['rsdt2_id'] = '001'
        self.assertFalse(ABR['cli_agrees'](candidate, response))

    def test_rejects_ambiguity_and_coordinates_that_do_not_match_cli_rounding(self):
        candidate, response = sample()
        response['features'].append(copy.deepcopy(response['features'][0]))
        self.assertFalse(ABR['cli_agrees'](candidate, response))
        response['features'].pop()
        response['features'][0]['geometry']['coordinates'][1] -= 0.000001
        self.assertFalse(ABR['cli_agrees'](candidate, response))

    def test_rejects_different_response_address(self):
        candidate, response = sample()
        response['query']['address'] += '-1'
        self.assertFalse(ABR['cli_agrees'](candidate, response))

    def test_original_requires_unique_matching_record_coordinate_and_scale(self):
        candidate, _ = sample()
        with TemporaryDirectory() as temp:
            directory = Path(temp)
            row = ['23106', '大須三丁目', '36', '44', REFERENCE, '', str(candidate['longitude']),
                   str(candidate['latitude']), '25000']
            archive = directory / 'gsi-23106.zip'
            for rows, agrees in [([row], True), ([row, row], False), ([row[:-1] + ['2500']], False)]:
                table = io.StringIO(newline='')
                csv.writer(table).writerows(rows)
                with ZipFile(archive, 'w') as output:
                    output.writestr('data/source.csv', table.getvalue())
                self.assertEqual(ABR['original_matches'](candidate, directory) is not None, agrees)


if __name__ == '__main__':
    unittest.main()
