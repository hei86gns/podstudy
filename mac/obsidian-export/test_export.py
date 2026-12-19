"""export.py のテスト（架空のデータだけを使う）  実行: python3 -m unittest mac/obsidian-export/test_export.py"""
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import export  # noqa: E402

EP = {
    'id': 'good-bad-billionaire-2025-02-03-swift', 'show': 'Good Bad Billionaire', 'title': 'Encore - Taylor Swift: Swiftonomics',
    'published': '2025-02-03', 'duration_min': 28, 'theme': 'Music business',
    'links': {'episode': 'https://podcasts.apple.com/x', 'audio': 'https://bbc.test/a.mp3'},
    'summary': {'en': ['She is rich.'], 'ja': ['お金持ち。']}, 'discussion': ['Is she good?'],
    'comprehension': [{'q': 'How?', 'choices': ['Tours', 'Luck'], 'answer': 0, 'explain': 'Eras Tour.'}],
    'transcript': [{'t': 0, 'text': 'Hello.'}, {'t': 3725.4, 'text': 'Bye.'}],
    'imported_at': '2026-12-01T00:00:00Z', 'deleted_at': None,
}
VOCAB = [
    {'episode_id': EP['id'], 'term': 'royalty', 'pos': 'noun', 'level': 'B2', 'meaning_ja': '印税', 'example_en': 'She earns royalties.', 'example_ja': '印税を得る。', 'sort': 2},
    {'episode_id': EP['id'], 'term': 'gross', 'meaning_ja': '総額', 'sort': 1},
    {'episode_id': EP['id'], 'term': 'gone', 'sort': 0, 'deleted_at': '2026-12-02T00:00:00Z'},
]


class ExportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.cfg = {'transcripts_dir': os.path.join(self.tmp.name, '文字起こし'), 'materials_dir': os.path.join(self.tmp.name, '教材'),
                    'videos_dir': os.path.join(self.tmp.name, '05_YouTube')}
        export.LOG_PATH = os.path.join(self.tmp.name, 'log.txt')

    def tearDown(self):
        self.tmp.cleanup()

    def plan(self, eps, vocab=VOCAB):
        return export.plan_files({'pod_episodes': eps, 'pod_vocab': vocab}, self.cfg)

    def test_file_names_follow_rules(self):
        names = sorted(os.path.basename(p) for _, _, p, _ in self.plan([EP]))
        base = '2025-02-03_Good Bad Billionaire_Encore - Taylor Swift： Swiftonomics'
        self.assertEqual(names, sorted([base + '.md', base + '_要約.md', base + '_用語集.md', base + '_小テスト.md']))
        for n in names:
            self.assertFalse(any(c in n for c in '/\\:*?"<>|'), n)

    def test_transcript_content(self):
        f = {k: t for _, k, _, t in self.plan([EP])}
        t = f['文字起こし']
        self.assertTrue(t.startswith('---\ntype: "文字起こし"\nshow: "Good Bad Billionaire"\n'))
        self.assertIn('duration: "28分"', t)
        self.assertIn('source: "https://podcasts.apple.com/x"', t)
        self.assertIn('tags: [ポッドキャスト]', t)
        self.assertIn('**[00:00:00]** Hello.', t)
        self.assertIn('**[01:02:05]** Bye.', t)
        self.assertNotIn('bbc.test', t)  # 音声は入れない

    def test_materials_content(self):
        f = {k: t for _, k, _, t in self.plan([EP])}
        link = '[[2025-02-03_Good Bad Billionaire_Encore - Taylor Swift： Swiftonomics]]'
        for k in ('要約', '用語集', '小テスト'):
            self.assertIn('type: "教材"', f[k])
            self.assertIn(f'kind: "{k}"', f[k])
            self.assertIn(f'source_note: "{link}"', f[k])
            self.assertIn('tags: [ポッドキャスト, 教材]', f[k])
        self.assertIn('- She is rich.', f['要約'])
        self.assertIn('## ディスカッション', f['要約'])
        g = f['用語集']
        self.assertLess(g.index('## gross'), g.index('## royalty（noun, B2）'))
        self.assertNotIn('gone', g)
        self.assertIn('> [!success]- 答え\n> A. Tours\n> Eras Tour.', f['小テスト'])

    def test_skip_rules(self):
        nas_only = dict(EP, id='nas-only', title='Raw', imported_at=None)
        no_text = dict(EP, id='ted-x', title='TED', transcript=None, comprehension=[])
        deleted = dict(EP, id='del', title='Del', deleted_at='2026-12-02T00:00:00Z')
        kinds = {(e, k) for e, k, _, _ in self.plan([nas_only, no_text, deleted], vocab=[])}
        self.assertEqual(kinds, {('nas-only', '文字起こし'), ('ted-x', '要約')})
        summary = [t for e, k, _, t in self.plan([no_text], vocab=[]) if k == '要約'][0]
        self.assertIn('source_note: ""', summary)  # 本文がまだない

    def test_write_only_when_changed_and_rename(self):
        state = {}
        self.assertEqual(export.write_files(self.plan([EP]), state), 4)
        self.assertEqual(export.write_files(self.plan([EP]), state), 0)  # 変わっていなければ書かない
        renamed = dict(EP, title='New title')
        self.assertEqual(export.write_files(self.plan([renamed]), state), 4)
        files = sorted(os.listdir(self.cfg['materials_dir']) + os.listdir(self.cfg['transcripts_dir']))
        self.assertEqual(len(files), 4)  # 古い名前のファイルは残らない（移した）
        self.assertTrue(all('New title' in n for n in files))

    def test_overwrites_existing_file(self):
        path = [p for _, k, p, _ in self.plan([EP]) if k == '文字起こし'][0]
        os.makedirs(os.path.dirname(path))
        with open(path, 'w', encoding='utf-8') as f:
            f.write('old')
        export.write_files(self.plan([EP]), {})
        with open(path, encoding='utf-8') as f:
            self.assertIn('Hello.', f.read())

    # ---------- Vault 側で足されたタグ ----------
    def put_tags(self, block):
        """教材などの tags 行を、Vault 側で編集した形に書き換える"""
        for _, _, path, _ in self.plan([EP]):
            with open(path, encoding='utf-8') as f:
                s = f.read()
            i, j, _ = export.find_tags(s)
            lines = s.split('\n')
            with open(path, 'w', encoding='utf-8') as f:
                f.write('\n'.join(lines[:i] + block + lines[j:]))

    def read(self, ep, kind):
        path = [p for _, k, p, _ in self.plan([ep]) if k == kind][0]
        with open(path, encoding='utf-8') as f:
            return f.read()

    def test_vault_tags_survive_and_no_rewrite(self):
        for block in (['tags: [ポッドキャスト, 教材, お金, 社会]'],
                      ['tags:', '  - ポッドキャスト', '  - 教材', '  - お金', '  - 社会'],
                      ['tags:', '- お金', '- "教材"', "- 'ポッドキャスト'", '- 社会']):
            with self.subTest(block=block):
                state = {}
                export.write_files(self.plan([EP]), state)
                self.put_tags(block)
                before = self.read(EP, '要約')
                materials = [f for f in self.plan([EP]) if f[1] != '文字起こし']
                self.assertEqual(export.write_files(materials, state), 0)  # タグだけの違いなら書かない
                self.assertEqual(self.read(EP, '要約'), before)

    def test_vault_tags_merged_when_content_changes(self):
        for block in (['tags: [ポッドキャスト, 教材, お金, "a, b"]'],
                      ['tags:', '  - ポッドキャスト', '  - 教材', '  - お金', '  - "a, b"']):
            with self.subTest(block=block):
                state = {}
                export.write_files(self.plan([EP]), state)
                self.put_tags(block)
                changed = dict(EP, theme='New theme ' + block[0])
                export.write_files(self.plan([changed]), state)
                t = self.read(changed, '要約')
                self.assertIn('tags: [ポッドキャスト, 教材, お金, "a, b"]\npodstudy_id:', t)
                self.assertIn('テーマ：New theme', t)
                self.assertNotIn('Music business', t)  # タグ以外はアプリの内容
                self.assertEqual(export.write_files(self.plan([changed]), state), 0)

    def test_missing_app_tags_are_restored(self):
        state = {}
        export.write_files(self.plan([EP]), state)
        self.put_tags(['tags: [お金]'])
        export.write_files(self.plan([EP]), state)
        self.assertIn('tags: [ポッドキャスト, 教材, お金]', self.read(EP, '要約'))

    def test_vault_tags_follow_rename(self):
        state = {}
        export.write_files(self.plan([EP]), state)
        self.put_tags(['tags:', '  - ポッドキャスト', '  - お金'])
        renamed = dict(EP, title='New title')
        export.write_files(self.plan([renamed]), state)
        self.assertIn('tags: [ポッドキャスト, 教材, お金]', self.read(renamed, '要約'))
        self.assertIn('tags: [ポッドキャスト, お金]', self.read(renamed, '文字起こし'))

    def test_vault_tags_follow_rename_when_target_exists(self):
        state = {}
        export.write_files(self.plan([EP]), state)
        self.put_tags(['tags: [ポッドキャスト, 教材, お金]'])
        renamed = dict(EP, title='New title')
        export.write_files(self.plan([renamed]), {})  # 新しい名前のファイルが先にある
        export.write_files(self.plan([renamed]), state)
        self.assertIn('tags: [ポッドキャスト, 教材, お金]', self.read(renamed, '要約'))

    def test_unreadable_file_is_not_overwritten(self):
        path = self.plan([EP])[0][2]
        os.makedirs(os.path.dirname(path))
        with open(path, 'wb') as f:
            f.write(b'\xff\xfe broken')
        self.assertEqual(export.write_files(self.plan([EP])[:1], {}), 0)
        with open(path, 'rb') as f:
            self.assertEqual(f.read(), b'\xff\xfe broken')

    def test_body_tags_line_is_ignored(self):
        self.assertIsNone(export.find_tags('# title\n\ntags: [x]\n'))
        self.assertIsNone(export.find_tags('---\ntype: a\n---\ntags: [x]\n'))

    def test_config_paths_can_change(self):
        cfgfile = os.path.join(self.tmp.name, 'config.json')
        export.write_json(cfgfile, {'email': 'a@example.test', 'transcripts_dir': '~/elsewhere/t'})
        export.CONFIG_PATH = cfgfile
        cfg = export.load_config()
        self.assertEqual(cfg['transcripts_dir'], os.path.expanduser('~/elsewhere/t'))
        self.assertTrue(cfg['materials_dir'].endswith('04_ポッドキャスト/教材'))
        self.assertTrue(cfg['videos_dir'].endswith('Obsidian Vault/05_YouTube'))

    def test_video_note(self):
        v = {'id': 'yt-6451773155746f4a5a5745', 'kind': 'video', 'show': 'Science: Channel', 'title': 'Why microplastics matter?',
             'published': '2026-12-01', 'duration_min': 12, 'transcript_source': 'yt_auto',
             'links': {'episode': 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'audio': None},
             'transcript': [{'t': 75, 'text': 'the paper was published'}], 'imported_at': None, 'deleted_at': None}
        # 要約前：字幕だけのノートが 05_YouTube に1つ（教材・文字起こしのフォルダには出さない）
        files = self.plan([v])
        self.assertEqual([(k, os.path.relpath(p, self.tmp.name)) for _, k, p, _ in files],
                         [('動画', '05_YouTube/2026-12-01_Science： Channel_Why microplastics matter？.md')])
        text = files[0][3]
        self.assertIn('status: "要約待ち"', text)
        self.assertIn('captions: "自動字幕"', text)
        self.assertIn('**[00:01:15](https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=75s)** the paper was published', text)
        self.assertNotIn('## 要点', text)
        # 要約を取り込んだ後：同じファイルに内容・要点・出典
        v2 = dict(v, imported_at='2026-12-19T00:00:00Z', theme='健康', overview='研究の紹介。', summary={'en': [], 'ja': ['脳に蓄積']},
                  sources=[{'label': 'Nature Medicine', 'url': 'https://example.test/p', 'note': '根拠', 'from': 'description'},
                           {'label': 'WHO', 'url': None, 'note': None, 'from': 'video'}])
        files2 = self.plan([v2])
        self.assertEqual(files2[0][2], files[0][2])
        text = files2[0][3]
        for want in ('status: "要約済み"', '## 内容\n\n研究の紹介。', '- 脳に蓄積', '- [Nature Medicine](https://example.test/p)（説明欄）：根拠', '- WHO（動画内）', '## 字幕'):
            self.assertIn(want, text)
        self.assertEqual(self.plan([dict(v, transcript=None)]), [])   # 字幕も要約もない動画は書かない


if __name__ == '__main__':
    unittest.main()
