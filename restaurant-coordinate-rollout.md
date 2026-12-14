# 住所データの運用と本番反映

本番の日次補完にはGitHub Actionsと国土地理院の自治体別ZIPを使う。この構成は自宅PCの起動に依存しない。

## 国土地理院の原典を使う日次補完

`GSI coordinate daily` は、毎朝8時の店舗基本情報の補完後、毎朝9時（日本時間）に起動する設定。基本情報が補完済みの店舗の保存住所を、国土地理院の自治体別ZIPの町字・街区・基礎番号と照合する。一意に一致した1:2,500または1:25,000の住所参照点を採用し、地図には「おおよその位置」と出典を表示する。該当なし、明示的な地番住所、複数一致、枝番の不一致、取得失敗は空欄のまま次回の対象に残す。8時の処理が長引いた場合も、9時の時点で基本情報が揃っている店舗だけを処理する。

1. 公式の配布ページは「住居表示住所」を基本測量成果としている。このアプリは公式データの経緯度を抽出・保存して公開のデジタル地図に表示するため、利用手続ナビに沿って第30条の使用承認を申請する前提で進める。申請には公開範囲、保存する項目、地図の画面例を示す。受理区分または適用条件が不明なときだけ問い合わせる。承認後、地図のデータ名・提供元・抽出主体の表示に、承認書で指定された文言や番号を追記する。[公式データ](https://www.gsi.go.jp/kihonjohochousa/jukyo_jusho.html) · [利用手続ナビ](https://service.gsi.go.jp/onestop/navi/nav5-5/) · [申請窓口](https://www.gsi.go.jp/MAP/onestop.html) · [出典の記載](https://www.gsi.go.jp/LAW/2930-meizi.html)
2. 本番適用前に変更内容を報告する。[add_gsi_restaurant_coordinates.sql](add_gsi_restaurant_coordinates.sql) は取得元の制約と保護用トリガーを更新し、専用RPCを追加する。既存の店舗行の更新や移行を含まない。出典表示を備えた画面を先に公開する。
3. Actionsに変数 `COORDINATE_PROJECT_URL` とSecret `COORDINATE_PUBLISHABLE_KEY` を設定して、手動で `write=false` を実行し、候補・保留・公式配信エラーの件数を確認する。
4. 書き込みの有効化前に変更内容を報告する。Supabase Authの日次処理用アカウントを既存の `restaurant_private.restaurant_ai_writers` に `morning_enrichment` として登録し、Actionsに `COORDINATE_JOB_EMAIL` と `COORDINATE_JOB_PASSWORD` を設定する。準備が揃ったら変数 `GSI_COORDINATE_AUTOMATION_ENABLED=true` を設定し、初回の保存件数・履歴・地図の出典を確認する。この変数が未設定または `false` の間は、定期書き込みと手動書き込みが止まる。

保存時に店舗ID、店名、住所、食べログURLと座標関連5項目をDB内で再確認する。登録済み座標、手動消去、照合後の住所変更はスキップされる。更新は既存の編集履歴に `morning_enrichment` として記録する。Actionsのログは件数を出力し、店舗ごとの照合内容と公式ZIPは公開しない。
