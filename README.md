# podstudy

英語ポッドキャストを、要約・語彙・本文・クイズで復習するための個人用 PWA（ホーム画面に追加して使う Web アプリ）。

- 端末内（IndexedDB）のデータを正とし、電波がなくても学習・クイズ・検索・記録ができる
- ログインすると Supabase と同期する（tangocho と同じアカウント。データは本人だけが読み書きできる）
- 教材は、Claude に作ってもらった JSON（`podstudy.episode.v1`）を取り込む
- 本文（書き起こし）は個人学習用。このリポジトリには教材・本文を入れない
- YouTube の動画（v1.9〜）：あとで箱にリンクを貼ると NAS が字幕を取り、「Claudeで要約する」で内容・要点・出典をまとめて「動画」タブと Obsidian（`05_YouTube`）に残す。再生はしない（設計：`docs/YouTube対応の設計.md`）

## ファイル

| ファイル | 役割 |
| --- | --- |
| `index.html` | 画面と処理のすべて（ビルド不要） |
| `sw.js` | オフライン起動用の Service Worker |
| `manifest.webmanifest`, `icons/` | ホーム画面に追加するための設定とアイコン |
| `vendor/supabase.js` | Supabase の部品（`npm run vendor` で更新） |
| `supabase/schema.sql` | テーブル・権限（RLS）・同期用の関数 |
| `tests/` | 自動テスト（Supabase の代わりの模擬サーバーを含む。データはすべて架空） |

## 初回の準備（Supabase）

1. Supabase のダッシュボード → SQL Editor を開く
2. `supabase/schema.sql` の中身を全部貼って Run
   - `pod_` で始まるテーブルを作る。既存のテーブル（`user_data` など）には触らない
   - 何度実行しても壊れない

## 公開（GitHub Pages）

1. `index.html` と `sw.js` の `APP_VERSION` を同じ番号に上げる（テストで一致を確認する）
2. `npm test` がすべて通ることを確認
3. コミットして push → 数分で反映。アプリは次回起動時に新しい版になり、画面に通知が出る

## 開発

```bash
npm install
npx playwright install chromium webkit
npm test          # 自動テスト（画面・同期 ＋ SQL）
npm run test:sql  # schema.sql を本物の PostgreSQL（PGlite）で実行して、権限と同期の規則を確認
npm run serve     # http://localhost:4321/ で確認（同期先は本物の Supabase。テストは模擬サーバー）
```

## 同期のしくみ（要点）

- 変更は「データ＋送信待ちキュー」を1回の書き込みで端末に保存し、起動時・オンライン復帰時・変更の後に送る
- 送信：`pod_push`（`updated_at` が新しいときだけ反映）。受信：`pod_pull`（サーバーが受け取った時刻 `synced_at` で差分を取る）
- **サーバーから空・不正・エラーが返っても、端末のデータは消さない**（テストで確認）。削除は `deleted_at` の印が届いた時だけ
- 本文（`pod_episodes.transcript`）は NAS の文字起こし処理だけが書く。アプリからは送らない
- 端末のデータは最初にログインしたアカウントのもの。別のアカウントでログインすると同期を止める

## 教材 JSON の追加項目

要件書の形式に、次の任意項目を足している。

- `inbox_id`：あとで箱の項目と結びつける（「Claudeに渡す」の指示文に自動で入る）
- `file_slug`：Markdown のファイル名（`2026-11-30_corner-piece_a-favor.md` の後半部分）

## 動画の要約 JSON（`podstudy.video.v1`）

`id`（`yt-` ＋ 動画IDの16進）・`inbox_id`・`theme`・`overview`（内容）・`points`（要点）・`sources`（出典 `[{label, url, note, from}]`）。
字幕・説明欄は NAS が入れ、アプリからは送らない。取り込めるのは NAS が字幕を入れた動画だけ。
