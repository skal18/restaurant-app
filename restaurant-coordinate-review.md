# 店舗座標の一括照合

リポジトリ直下で Python 3.6 以降を使います。スクリプトは既存の公開クライアント設定で Supabase の店舗一覧を読み取り、`exports/restaurant-coordinate-review.json` に確認結果を出します。住所の照合はローカルで行います。Supabase への書き込みはありません。

```powershell
python restaurant-coordinate-review.py
```

該当都道府県の公開CSVを `data/abr/` に保存して再利用します。データを取り直す場合は空のキャッシュフォルダーを `--cache-dir` で指定します。Supabaseから取得した配列とCSVキャッシュが手元にあれば、オフラインで実行できます。配列の各行には `id`、`name`、`address`、`latitude`、`longitude` が必要です。

```powershell
python restaurant-coordinate-review.py --offline --restaurants-json exports/restaurants.json --cache-dir data/abr
```

## 確認用JSON

- `candidates` は、町字・街区・住居番号が一意に一致し、国土地理院由来の縮尺1:2,500の位置参照を確認できた住所です。元の住所、照合住所、緯度・経度、座標参照系、精度の区分、原典の識別子と整備日を出力します。基礎番号の座標は住所に対応する参照点です。店舗の入口や建物内の位置は登録前に目視確認してください。
- `skipped` には既存座標あり、住所なし、表記や番号を照合できない、重複、座標や精度を確認できない、などの理由を出力します。いずれの座標も付与しません。緯度か経度の片方でも登録済みなら除外します。
- `source.files` には使用したCSVの配布元URLとZIPのSHA-256を記録します。JSONは店舗情報を含むため、公開サイトに載らないようGitの追跡対象外である `exports/` に出力します。

## 公式住所の確認と地図への反映

照合候補は店舗または運営元の公式案内、行政の公開台帳などと照合します。今回の確認結果は `exports/restaurant-coordinate-verification.json` にあります。`approved` は住所の参照点として地図に使える行、`held` は座標を確認できなかった行です。確認結果の住所は既存店舗に対する照合条件として使い、店舗情報の更新には使いません。

座標列の追加済み環境で `add_restaurant_coordinate_provenance.sql` を適用すると、編集者は「URLで仮登録・補完」の「確認済み座標の一括反映」に確認結果JSONを貼り付けて反映できます。住所が照合時のままで、両座標が空欄の店舗だけが対象です。座標を手動変更・削除した店舗は反映対象から外れます。反映された参照点は店舗詳細に「おおよその位置」と表示されます。

横浜の地番住所の照合には、[横浜市の町名一覧](https://www.city.yokohama.lg.jp/kurashi/koseki-zei-hoken/todokede/jukyo/jisshi/chomeiichiran.html)と市区町村別の地番マスター・位置参照拡張を確認しました。施設が複数筆にまたがる場合や対応する地番の座標が収録されていない場合は、施設の公式案内図と、地物を特定できる公開地図データを両方確認するまで保留します。 [PLATEAUの公開データ](https://www.mlit.go.jp/plateau/open-data/)

## 無料で利用できるデータの調査

- **アドレス・ベース・レジストリ**を採用しました。公開CSVの町字、住居表示、住居の位置参照拡張を使います。データの再利用条件に従い、加工主体と出典をJSONに記録します。 [デジタル庁のデータ](https://www.digital.go.jp/policies/base_registry_address) · [利用規約](https://www.digital.go.jp/policies/base_registry_address_tos) · [国土地理院の住居表示住所](https://www.gsi.go.jp/kihonjohochousa/jukyo_jusho.html)
- **国土交通省の位置参照情報**は街区や町丁目の代表点までのため、住居番号を確認する今回の照合には使いません。 [データの粒度と整備範囲](https://nlftp.mlit.go.jp/isj/)
- **OpenStreetMapの公開Nominatim**は公開サーバーの一括利用に条件があるため、今回の処理には組み込んでいません。 [利用方針](https://operations.osmfoundation.org/policies/nominatim/)
