# レストランコンシェルジュの公開手順

1. Google AI Studioのプロジェクト一覧で、既存の `GEMINI_API_KEY` を発行したプロジェクトが **Free** で、Cloud Billingにリンクされていないことを確認します。課金設定は不要です。Rate Limit画面で `gemini-3.1-flash-lite` の1日あたりの上限と、同じプロジェクトを使う別のアプリの消費を確認します。
2. 公開を承認したら、Supabase SQL Editorで `add_restaurant_concierge_limits.sql` を一度実行します。新しいテーブル2つと、Edge Functionのサーバーロールだけが呼び出せる回数管理用RPCを追加します。既存の店舗・個人記録・RLSポリシーの定義はそのままです。
3. SupabaseのEdge Function Secretsで、既存の `GEMINI_API_KEY` を確認します。手順1の確認が済んだら `GEMINI_FREE_TIER_CONFIRMED=true` を追加します。Google側の実効上限が30回を下回る場合は `GEMINI_TOTAL_DAILY_LIMIT` 、個人上限も引き下げる場合は `GEMINI_USER_DAILY_LIMIT` を設定します。上限を引き上げる値はそれぞれ30回と10回に丸められます。Google側を有料に変更する際は、先に `GEMINI_FREE_TIER_CONFIRMED` を無効化してください。この設定は管理者による確認を記録するもので、APIキーからGoogle Cloudの課金状態を自動判定する機能はありません。
4. プロジェクトのルートで `supabase functions deploy restaurant-concierge --project-ref <対象のプロジェクトID>` を実行します。JWT検証は有効のままです。関数は追加でSupabase Authにユーザーを照会し、ユーザーのトークンで店舗情報を読み込みます。
5. ログイン後に同意して登録店の提案を生成し、結果から既存の店舗詳細が開くことを確認します。未ログイン時は提案できず、新規開拓にはChatGPT用の相談文が表示されます。確認後にフロントエンドを公開します。

回数はGoogleの1日枠に合わせ、米国太平洋時間の午前0時に切り替わります。Geminiへ送信する直前に回数を確保し、送信開始後にエラーになった試行も集計に含めます。自動再試行はしません。Supabaseの利用は既存プランの範囲で行います。

公式資料 [Gemini料金表](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite) · [レート制限](https://aistudio.google.com/docs/rate-limits) · [無料APIのデータ利用条件](https://aistudio.google.com/docs/terms) · [Supabase Edge Functionsの認証](https://supabase.com/docs/guides/functions/auth-headers)
