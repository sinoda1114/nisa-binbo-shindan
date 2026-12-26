# 診断をブラウザで開く

公開URLは https://nisa-binbo-shindan.vercel.app です。ログインは不要です。回答は端末の外に保存しません。

公開の正本は GitHub です。`sinoda1114/nisa-binbo-shindan` の `main` への push が、Vercel プロジェクト `nisa-binbo-shindan`（scope `sinoda1114s-projects`）の Production になります。本番ブランチは `main` です。

Framework は Vite、Build Command は `npm test && npm run build`、Output は `dist`（`vercel.json` と同じ）です。Clerk / Turso / Mantine は使いません。結果画面の相談だけ、`api/consult.ts` が Vercel のサーバー関数として動きます。この関数が Vertex AI の Gemini を呼びます（「相談の AI」の節）。画面の診断文は `server/screen-copy.js` に置き、関数から `src` は読みません。診断文を変えたあとは `npm run emit:consult-copy` でそのファイルを書き直します。設定が欠けているときは相談を始めません。回答と会話はサーバーに保存しません。

## 相談の AI

相談は Vertex AI の Gemini（モデル `gemini-3.5-flash`、ロケーション `global`）を呼びます。API キーは使いません。Vercel の OIDC トークンを GCP の Workload Identity 連携でサービスアカウントのアクセストークンに替えて呼びます。

| 変数 | 置く場所 | 中身 |
|---|---|---|
| `GCP_PROJECT_ID` | Vercel（Production） | Vertex AI を有効にした GCP プロジェクトの ID |
| `GCP_PROJECT_NUMBER` | Vercel（Production） | 同じプロジェクトの番号（数字だけ） |
| `GCP_SERVICE_ACCOUNT_EMAIL` | Vercel（Production） | 借りるサービスアカウントのメール（`…@….iam.gserviceaccount.com`） |
| `GCP_WORKLOAD_IDENTITY_POOL_ID` | Vercel（Production） | Workload Identity プールの ID |
| `GCP_WORKLOAD_IDENTITY_POOL_PROVIDER_ID` | Vercel（Production） | 同じプールの Vercel 用プロバイダの ID |
| `GCP_VERTEX_LOCATION` | Vercel（Production） | `global` |

GCP 側の信頼設定は Production の OIDC トークンだけを通します。Preview とローカルでは相談は 503（`unconfigured`）か 502（`unavailable`）で止まり、AI は動きません。どれかの変数が無いか形が違うと 503 を返し、サーバーのログに変数の名前だけを出します（値は出しません）。Google 側の失敗は、HTTP ステータスと、Google のエラーの `status`・`code`・`reason`・`domain` だけをログに出します。エラーの自由文、トークン、会話の中身はログに出しません。

## 相談の保護

相談の関数は、Vertex AI を呼ぶ前に Cloudflare Turnstile の確認と回数制限を通します。既定で両方を必ず通し、設定が欠けていれば相談を始めません（503）。省けるのは、`unguarded` を渡すローカルの開発サーバー（`vite.config.ts`）とテストだけです。

| 変数 | 置く場所 | 中身 |
|---|---|---|
| `VITE_TURNSTILE_SITE_KEY` | Vercel（Production・Preview。ビルド時に画面へ埋め込む） | Turnstile ウィジェットのサイトキー |
| `TURNSTILE_SECRET_KEY` | Vercel（Production・Preview） | 同じウィジェットのシークレットキー |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` | Vercel（Production・Preview） | Upstash Redis の REST 接続先。Vercel Marketplace 連携が入れる `KV_REST_API_URL` / `KV_REST_API_TOKEN` でもよい |

回数は、IP ごとに 1 分 8 回・1 日 30 回、アプリ全体で 1 日 300 回です。Redis のキーは `nisa:` で始まり、IP（IPv6 は /64 単位）を回数のキーとして最長 1 日持ちます。全体の回数は、入力の検証と Turnstile を通った呼び出しだけを数えます。Redis が答えないときは相談を止めます。Turnstile の確認は会話の最初に 1 回で、通ると 30 分有効な署名付き Cookie（`nisa_pass`）を返します。Cookie が切れたか、別の IP から届いたときは、確認をやり直します。

## ローカル

```bash
npm install
npm test
npm run dev
```

表示された URL（通常は `http://localhost:5173/`）を開きます。ローカルでは相談の AI は動きません。GCP の信頼設定が Production だけを通すので、`GCP_*` を渡しても 502、渡さなければ 503 になります。画面と保護の動きはテスト（`npm test`）で確かめます。テストは Vertex AI・STS・Vercel の OIDC を偽物に替え、外のホストへの通信を止めています。`npm run dev` と `npm run preview` では Turnstile と回数制限を省きます。画面のウィジェットを試すときは、Cloudflare のテスト用サイトキー `1x00000000000000000000AA` を `VITE_TURNSTILE_SITE_KEY` に渡します。

## Pages から移した理由

GitHub Pages の REST は 403 でサイトを作れませんでした。公開 URL は Vercel が正本です。Pages の workflow はリポジトリから外します。
