# 住所データの運用と本番反映

本番の日次補完にはGitHub Actionsと国土交通省の都道府県別ZIPを使う。

## 国土交通省の街区レベル位置参照情報を使う日次補完

`MLIT coordinate daily` は毎朝9時（日本時間）に、基本情報が揃った店舗を2025年版のCSVと照合する。住居表示地区は町字と街区、未実施地区は枝番を含む地番まで一致した代表点を使う。対象外・曖昧・取得失敗の住所は空欄のままとする。国土地理院とABRの照合コードは引き続き利用できる。

1. 出典表示を備えた画面を公開し、座標の来歴と編集履歴のSQLが適用済みの環境で [add_mlit_restaurant_coordinates.sql](add_mlit_restaurant_coordinates.sql) を適用する。店舗データの一括更新は含まない。国土地理院方式のSQLは前提としない。
2. Frutti di Mare 横浜は、今回限り [register_frutti_di_mare_mlit_coordinates.sql](register_frutti_di_mare_mlit_coordinates.sql) で個別反映する。保存済み住所と店舗IDが照合時のままで、座標・来歴がすべて空欄のときに金港町1番の近隣地番代表点を登録する。
3. Actionsの変数 `COORDINATE_PROJECT_URL` とSecret `COORDINATE_PUBLISHABLE_KEY` で、手動の `write=false` を実行できる。日次処理のSupabase Authアカウントは `restaurant_private.restaurant_ai_writers` に `morning_enrichment` として登録し、ActionsのSecrets `COORDINATE_JOB_EMAIL` と `COORDINATE_JOB_PASSWORD` を設定する。
4. DBの準備と表示を確認した後、変数 `MLIT_COORDINATE_AUTOMATION_ENABLED` を `true` にする。未設定または `false` の間は、定期・手動とも書き込みを行わない。

登録済み座標、手動消去、照合後の住所変更はスキップする。日次実行は編集履歴に `morning_enrichment` として記録する。地図に出典と加工主体、店舗詳細に元のCSVファイル名を表示する。[公式のデータ形式](https://nlftp.mlit.go.jp/isj/dls/form/24.0a.html) · [利用約款](https://nlftp.mlit.go.jp/isj/agreement.html)
