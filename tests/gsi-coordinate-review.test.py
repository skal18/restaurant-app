from datetime import date
import io
from pathlib import Path
import runpy
import unittest
from zipfile import ZipFile


TOOL = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'tools/gsi-coordinate-review.py'))
lookup = TOOL['lookup']
screen = TOOL['screen']
DAY = date(2026, 12, 14)


def archive(*rows, datum='JGD2024'):
    body = io.BytesIO()
    with ZipFile(body, 'w') as zip_file:
        zip_file.writestr('13111/j13111k_20260326.csv', '\n'.join(rows))
        zip_file.writestr('13111/shp/j13111k_20260326.prj',
                          f'GEOGCS["{datum}",DATUM["Japanese_Geodetic_Datum_2024",]]')
    return body.getvalue()


def point(number='12', latitude='35.6', level='25000'):
    return f'13111,試験三丁目,26,{number},http://gi.gsi.go.jp/jusho/13111/TST-3/26/{number},,139.6,{latitude},{level}'


class CoordinateReview(unittest.TestCase):
    def test_municipality_from_catalog_and_wrong_prefecture(self):
        parser = TOOL['Municipalities']('13')
        parser.feed('<a href="../data/13111.zip"><span>大田区</span></a>'
                    '<a href="../data/23106.zip">大田区</a>')
        resolve = TOOL['municipality_for']
        self.assertEqual(resolve('東京都大田区試験3-26-12', '東京都', parser.municipalities),
                         (('13111', '試験3-26-12'), None))
        self.assertEqual(resolve('東京都港区試験3-26-12', '東京都', parser.municipalities)[1],
                         'municipality_not_in_gsi_catalog')

    def test_ambiguous_municipality_is_held(self):
        self.assertEqual(TOOL['municipality_for']('東京都大田区試験3-26-12', '東京都',
                         {'大田区': {'13111', '13112'}})[1], 'ambiguous_municipality')

    def test_exact_match_and_supported_levels(self):
        for level in ('2500', '25000'):
            with self.subTest(level=level):
                row = lookup(archive(point(level=level)), '13111', '試験3-26-12 ビルB1F')
                self.assertEqual(row['status'], 'candidate')
                self.assertEqual(row['building_suffix'], 'ビルB1F')
                self.assertEqual(row['map_information_level'], int(level))

    def test_duplicate_is_held(self):
        self.assertEqual(lookup(archive(point(), point()), '13111', '試験3-26-12')['reason'],
                         'ambiguous_reference_point')

    def test_branch_mismatch_and_exact_branch(self):
        self.assertEqual(lookup(archive(point('12-1')), '13111', '試験3-26-12')['reason'],
                         'branch_mismatch')
        self.assertEqual(lookup(archive(point('12-1')), '13111', '試験3-26-12-1')['status'],
                         'candidate')

    def test_invalid_range_nan_and_map_level(self):
        for value in ('NaN', 'Infinity', '47'):
            self.assertEqual(lookup(archive(point(latitude=value)), '13111', '試験3-26-12')['reason'],
                             'invalid_coordinate')
        self.assertEqual(lookup(archive(point(level='50000')), '13111', '試験3-26-12')['reason'],
                         'reference_quality_unverified')

    def test_datum_must_be_verified(self):
        with self.assertRaisesRegex(ValueError, 'datum_unverified'):
            lookup(archive(point(), datum='WGS84'), '13111', '試験3-26-12')

    def test_official_address_freshness_parcel_and_coordinate_guards(self):
        shop = dict.fromkeys(TOOL['ABR']['COORDINATE_FIELDS'])
        shop.update(name='検証店', address='東京都大田区試験3-26-12', address_type='residential',
                    tabelog_url='https://example.com/fixture', official_evidence={
                        'name': '検証店', 'address': '東京都大田区試験三丁目２６−１２',
                        'url': 'https://example.com/official', 'verified_on': DAY.isoformat(),
                    })
        self.assertIsNone(screen(shop, DAY))
        self.assertEqual(screen(dict(shop, address='東京都大田区試験3-26-12-1'), DAY),
                         'current_address_unverified')
        self.assertEqual(screen(shop, date(2027, 2, 1)), 'current_address_unverified')
        self.assertEqual(screen(dict(shop, address_type='parcel'), DAY), 'parcel_address')
        self.assertEqual(screen(dict(shop, coordinate_source='manual'), DAY),
                         'existing_coordinate_or_provenance')
        self.assertEqual(screen(dict(shop, latitude=35.6), DAY), 'existing_coordinate_or_provenance')
        del shop['coordinate_acquired_at']
        self.assertEqual(screen(shop, DAY), 'missing_coordinate_fields')


if __name__ == '__main__':
    unittest.main()
