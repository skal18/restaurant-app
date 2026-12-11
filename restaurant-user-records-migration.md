# 個人記録の移行

## 適用順序

1. ステージング環境に既存の店舗・認証・写真・座標のSQLを適用し、`add_restaurant_profiles_and_history.sql` まで適用済みであることを確認します。
2. DBのバックアップを取得し、旧画面と連携処理から店舗の書き込みが止まっている時間帯に、DB管理者が `add_restaurant_user_records.sql` を一度実行します。移行中は店舗テーブルをロックし、既存値の退避と共通欄の初期化を同じトランザクションで行います。既存の店舗・写真や監査イベントを保持し、店舗の更新日時も保持します。
3. 後述の一括移行手順で、所有者が確認済みの旧記録を管理者本人に紐づけます。
4. 同じ切り替え時間帯に新しい画面を公開し、再読み込みして動作を確認します。旧画面や外部連携から個人項目を共通欄に書き込むリクエストはDB制約で拒否されます。引き続き自動補完や店舗編集に使う連携は、店名、ジャンル詳細、予算などの共通情報を送ります。

## 保存後の公開範囲

| 項目 | 閲覧できる人 |
| --- | --- |
| 星評価の平均と人数 | ゲストを含む全員 |
| 個別の星評価 | ログイン中の利用者 |
| 感想 | 初期設定では本人のみ。本人が共有を選んだ場合はログイン中の利用者 |
| 実際の支払額・利用時間帯 | 支払額が入力されているとき、ログイン中の利用者 |
| 訪問日・訪問状況 | 本人のみ |

新規フォームの「感想を共有する」は未チェックです。DBの `share_notes` の既定値も `false` です。星評価は感想の共有設定にかかわらず集計されます。

## 確認済みの管理者本人へ一括移行する

Supabaseの **Authentication → Users** で対象の管理者本人のUUIDを確認します。ほかのユーザーの値が混じっている場合は、下の個別手順を使用してください。既存の支払額も、移行が確定すると、利用時間帯とともにログイン中の利用者に表示されます。感想は非公開で移行します。

下のSQLの `<管理者UUID>` を入れ替え、SQL Editorで全文を実行します。末尾が `rollback;` のままなら、結果を確認してもデータは確定しません。結果に問題がなければ、末尾を `commit;` に変え、全文を実行します。

```sql
begin;

select set_config('restaurant_migration.owner', '<管理者UUID>'::uuid::text, true);

do $$
declare
  owner_id uuid := current_setting('restaurant_migration.owner')::uuid;
begin
  if not exists (select 1 from auth.users where id = owner_id)
     or not exists (select 1 from restaurant_private.restaurant_editors where user_id = owner_id) then
    raise exception '確認した管理者のUUIDと編集許可を確認してください。';
  end if;
end;
$$;

-- 旧DBで「行きたい」が既定値だっただけの空行は個人記録にしない。
create temporary table restaurant_migration_results on commit drop as
select old.restaurant_id, old.restaurant_name,
       restaurant_private.migrate_legacy_restaurant_record(
         old.restaurant_id, current_setting('restaurant_migration.owner')::uuid
       ) as result
from restaurant_private.legacy_restaurant_user_records as old
where old.rating is not null or nullif(btrim(old.notes), '') is not null
   or old.actual_cost is not null or old.visit_period is not null
   or old.original_status = 'visited'
   or nullif(btrim(old.raw_visit_date #>> '{}'), '') is not null;

select restaurant_id, restaurant_name, result, count(*) over (partition by result) as result_count
from restaurant_migration_results
order by result, restaurant_name, restaurant_id;

rollback;
```

同じ管理者で再実行しても重複しません。`record_exists` または `mapped_to_another_user` の行は上書きされません。内容を確認するまで退避先に残してください。

## 管理者が確認した所有者に紐づける

以下はDB管理者用です。`restaurant_id` と `auth.users.id` を照合し、各値の所有者を本人または既存の管理記録で確認します。登録者や最終編集者から所有者を推定せず、確認できない行は退避先に保留します。`wishlist` は旧DBの既定値でもあるため、それだけで本人の「行きたい」と判断しません。

```sql
select restaurant_id, restaurant_name, rating, notes, actual_cost, visit_period,
       original_status, raw_visit_date, raw_revisit, migrated_user_id, migrated_at
from restaurant_private.legacy_restaurant_user_records
order by restaurant_name, restaurant_id;

select id from auth.users where id = '<確認済みユーザーUUID>'::uuid;

begin;
select restaurant_private.migrate_legacy_restaurant_record(
  '<店舗UUID>'::uuid,
  '<確認済みユーザーUUID>'::uuid
) as result;

select status, rating, notes, actual_cost, visit_period, visited_on, share_notes
from public.restaurant_user_records
where restaurant_id = '<店舗UUID>'::uuid and user_id = '<確認済みユーザーUUID>'::uuid;
-- result と値を確認してから commit。確認中は rollback で試行できます。
rollback;
```

- `migrated` は移行成功、`already_migrated` は同じ所有者への移行済みです。
- `record_exists` は本人が先に記録を作成済み、`mapped_to_another_user` は別の所有者に移行済みです。既存の記録を保持したまま、管理者と本人が確認します。
- `no_archive`、`restaurant_not_found`、`user_not_found` の場合は対象を確認します。いずれも書き込みは発生しません。
- 有効な `YYYY-MM-DD` の訪問日を移行します。その他の表記、旧「再訪」欄、移行前の原文は管理者用の退避先に残ります。確定した訪問日は本人が記録画面で入力できます。
- 移行した星評価と入力済みの支払額・利用時間帯はログイン中の利用者に表示されます。星評価は平均と人数にも集計されます。移行した感想は初期状態で非公開です。過去の監査イベントは保持され、編集者向け画面では旧個人項目の値を伏せます。
- 利用者の記録が残っている店舗は、共通情報の編集者でも削除できません。店舗の削除に連動して他の利用者の記録が消えることを防ぎます。

適用後はステージングのSupabase Data APIを通して、以下を確認します。

1. 編集許可の有無が異なる2アカウントで同じ店舗に記録を作り、互いの記録を直接読み書き・削除できないことを確認します。
2. 感想が非公開のときも相手の星評価と入力済みの支払額・利用時間帯は見え、共有をオンにした感想だけが相手に表示されることを確認します。共有をオフに戻すと、感想の表示が消えます。支払額のない記録には利用時間帯も表示されず、訪問日と訪問状況は本人にだけ表示されます。
3. 同じブラウザーでログアウトして別アカウントに切り替え、前のアカウントの自分の記録や編集フォームの入力が残らないことを確認します。未ログイン時の表示は平均と人数です。
4. 共通情報の編集と写真管理には既存の編集許可が必要であることを確認します。
