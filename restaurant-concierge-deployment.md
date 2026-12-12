# レストランコンシェルジュの公開手順

1. Google AI Studioのプロジェクト一覧で、既存の `GEMINI_API_KEY` を発行したプロジェクトが **Free** で、Cloud Billingにリンクされていないことを確認します。課金設定は不要です。Rate Limit画面で `gemini-3.1-flash-lite` の1日あたりの上限と、同じプロジェクトを使う別のアプリの消費を確認します。
2. 公開を承認したら、既存環境のSupabase SQL Editorで `update_restaurant_concierge_limits.sql` を一度実行します。日次の既存記録を引き継ぎ、直近60秒の記録はこの適用時から集計します。回数管理を初めて導入する環境では、その前に `add_restaurant_concierge_limits.sql` を適用します。
3. SupabaseのEdge Function Secretsで、既存の `GEMINI_API_KEY` と `GEMINI_FREE_TIER_CONFIRMED=true` を使います。以前の `GEMINI_TOTAL_DAILY_LIMIT=30` や `GEMINI_USER_DAILY_LIMIT=10` を設定している環境では、既定値を使うためにこれらを削除するか、それぞれ300・50に更新します。下げた値は引き続き有効で、指定できる最大値は全体300回・個人50回です。Google側の課金状態はAPIキーから自動判定できないため、無料プロジェクトのキーを使用してください。
4. プロジェクトのルートで `supabase functions deploy restaurant-concierge --project-ref <対象のプロジェクトID>` を実行します。JWT検証は有効のままです。関数は追加でSupabase Authにユーザーを照会し、ユーザーのトークンで店舗情報を読み込みます。
5. ログイン後に同意して登録店の提案を生成し、結果から既存の店舗詳細が開くことを確認します。未ログイン時は提案できず、新規開拓にはChatGPT用の相談文が表示されます。確認後にフロントエンドを公開します。

回数はGoogleの1日枠に合わせ、米国太平洋時間の午前0時に切り替わります。サイト全体の直近60秒の上限は15回です。Geminiへ送信する直前に回数を確保し、送信開始後にエラーになった試行も集計に含めます。送信するJSONは1回14,000バイトまでに抑え、必要に応じて候補数を調整します。Googleの入力トークンとバイト数は単位が異なります。他のアプリとGoogleの同じプロジェクトを共有している場合などは、Google側が上限に達することもあり、自動再試行は行いません。

公式資料 [Gemini料金表](https://aistudio.google.com/docs/pricing#gemini-3.1-flash-lite) · [レート制限](https://aistudio.google.com/docs/rate-limits) · [無料APIのデータ利用条件](https://aistudio.google.com/docs/terms) · [Supabase Edge Functionsの認証](https://supabase.com/docs/guides/functions/auth-headers)
