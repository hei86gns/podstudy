# podstudy → Obsidian 書き出し係（Mac）

Supabase の教材と本文を、10分おきに Obsidian Vault へ Markdown で書き出す。
書き方は Vault の `04_ポッドキャスト/_保存ルール.md` に合わせている。

- 登録：`bash mac/obsidian-export/install.sh`（メールとパスワードを Mac の入力画面で聞く。パスワードはキーチェーンへ）
- 初回だけ「podstudy-obsidian が書類フォルダにアクセスしようとしています」→ 許可
- やめる：`bash mac/obsidian-export/install.sh uninstall`（書き出したファイルは残る）
- 書き出し先の変更：`~/Library/Application Support/podstudy-obsidian/config.json` の `transcripts_dir` / `materials_dir`
- 記録：`~/Library/Logs/podstudy-obsidian.log`
- テスト：`python3 -m unittest mac/obsidian-export/test_export.py`

Mac が起きている間だけ動く。ファイルは消さない（タイトルが変わったときは新しい名前に移す）。
