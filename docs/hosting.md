# 診断をブラウザで開く

公開URLは https://nisa-binbo-shindan.vercel.app です。ログインは不要です。回答は端末の外に保存しません。

公開の正本は GitHub です。`sinoda1114/nisa-binbo-shindan` の `main` への push が、Vercel プロジェクト `nisa-binbo-shindan`（scope `sinoda1114s-projects`）の Production になります。本番ブランチは `main` です。

Framework は Vite、Build Command は `npm test && npm run build`、Output は `dist`（`vercel.json` と同じ）です。Clerk / Turso / Mantine は使いません。結果画面の相談だけ、`api/consult.ts` が Vercel のサーバー関数として動きます。この関数が環境変数 `GEMINI_API_KEY` を読みます。画面の診断文は `server/screen-copy.js` に置き、関数から `src` は読みません。診断文を変えたあとは `npm run emit:consult-copy` でそのファイルを書き直します。キーが無いときは相談を始めません。回答と会話はサーバーに保存しません。

## 相談の保護

相談の関数は、Gemini を呼ぶ前に Cloudflare Turnstile の確認と回数制限を通します。Vercel 上（`VERCEL_ENV` があるとき）は両方を必ず通し、設定が欠けていれば相談を始めません（503）。

| 変数 | 置く場所 | 中身 |
|---|---|---|
| `VITE_TURNSTILE_SITE_KEY` | Vercel（Production・Preview。ビルド時に画面へ埋め込む） | Turnstile ウィジェットのサイトキー |
| `TURNSTILE_SECRET_KEY` | Vercel（Production・Preview） | 同じウィジェットのシークレットキー |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Vercel（Production・Preview） | Upstash Redis の REST 接続先。Vercel Marketplace 連携が入れる `KV_REST_API_URL` / `KV_REST_API_TOKEN` でもよい |

回数は、IP ごとに 1 分 8 回・1 日 30 回、アプリ全体で 1 日 300 回です。Redis のキーは `nisa:` で始まり、IP（IPv6 は /64 単位）を回数のキーとして最長 1 日持ちます。全体の回数は、入力の検証と Turnstile を通った呼び出しだけを数えます。Redis が答えないときは相談を止めます。トークンは 1 回の送信ごとに取り直します。

## ローカル

```bash
npm install
npm test
npm run dev
```

表示された URL（通常は `http://localhost:5173/`）を開きます。相談をローカルで動かすときは、起動したプロセスの環境変数 `GEMINI_API_KEY` を渡します。`.env` は読まず、`VITE_` 付きの変数にはしません。空なら相談は始まりません。`VERCEL_ENV` を渡さなければ Turnstile と回数制限は省きます。画面のウィジェットを試すときは、Cloudflare のテスト用サイトキー `1x00000000000000000000AA` を `VITE_TURNSTILE_SITE_KEY` に渡します。

## Pages から移した理由

GitHub Pages の REST は 403 でサイトを作れませんでした。公開 URL は Vercel が正本です。Pages の workflow はリポジトリから外します。
