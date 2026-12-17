# 文字起こし係の部品のテスト（Mac で実行：python3 -m unittest nas/worker/test_worker.py）
import os, sys, unittest, urllib.parse
sys.path.insert(0, os.path.dirname(__file__))
import worker as w

ID_RE = r'^[a-z0-9][a-z0-9-]{2,120}$'


class T(unittest.TestCase):
    def test_parse_apple(self):
        u = 'https://podcasts.apple.com/jp/podcast/five-killed-in-explosion/id135067274?i=1000805729613'
        self.assertEqual(w.parse_apple(u), ('jp', '135067274', '1000805729613'))
        self.assertEqual(w.parse_apple('https://podcasts.apple.com/podcast/x/id1?i=2&uo=4'), ('us', '1', '2'))
        self.assertIsNone(w.parse_apple('https://podcasts.apple.com/jp/podcast/global-news-podcast/id135067274'))  # 番組全体
        self.assertIsNone(w.parse_apple('https://www.ted.com/podcasts/x'))
        self.assertIsNone(w.parse_apple(None))

    def test_episode_id_follows_schema_rule(self):
        import re
        cases = [('Global News Podcast', '2026-12-04', 'Five killed in explosion at Russian nuclear facility'),
                 ('Good Bad Billionaire', None, 'Ñandú: ¿Qué? ' * 20),
                 ('', '2026-01-01', ''), ('日本語の番組', '2026-01-01', '日本語')]
        for c in cases:
            i = w.episode_id(*c)
            self.assertRegex(i, ID_RE, c)
            self.assertFalse(i.endswith('-'), i)
        self.assertEqual(w.episode_id('Global News Podcast', '2026-12-04', 'Five killed!'), 'global-news-podcast-2026-12-04-five-killed')

    def test_merge_segments(self):
        segs = [{'offsets': {'from': 300000}, 'text': ' Hello there.'},
                {'offsets': {'from': 301500}, 'text': ' [Music]'},
                {'offsets': {'from': 302000}, 'text': '   '},
                {'offsets': {'from': 600000}, 'text': ' next chunk'}]
        self.assertEqual(w.merge_segments(segs, 600), [{'t': 300.0, 'text': 'Hello there.'}])

    def test_title_from_url(self):
        self.assertEqual(w.guess_title_from_url('https://podcasts.apple.com/jp/podcast/this-years-el-ni%C3%B1o/id1?i=2'), 'this years el niño')
        self.assertEqual(w.norm_words('This year’s El Niño!'), ['this', 'years', 'el', 'nino'])
        self.assertEqual(w.norm_words("This year's"), ['this', 'years'])

    def test_secure_audio_url(self):
        bbc = 'http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0x.mp3'
        self.assertEqual(w.secure_audio_url(bbc), 'https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0x.mp3')
        self.assertEqual(w.secure_audio_url('https://a.test/x.mp3'), 'https://a.test/x.mp3')
        self.assertIsNone(w.secure_audio_url(None))

    def test_clean_from_redirect(self):
        fu = 'http://bbc.pdn.tritondigital.com/media/a.mp3?si=1&mt=static&Expires=1797535124&Signature=x~y'
        ads = 'https://bbc.pdn.tritondigital.com/v1/variant/b.mp3?si=2&mt=dynamic&fu=' + urllib.parse.quote(fu, safe='')
        self.assertEqual(w.clean_from_redirect(ads), ('https://bbc.pdn.tritondigital.com/media/a.mp3?si=1&mt=static&Expires=1797535124&Signature=x~y', 1797535124))
        self.assertEqual(w.clean_from_redirect(fu)[1], 1797535124)              # すでに広告なし版
        self.assertIsNone(w.clean_from_redirect('https://bbc.pdn.tritondigital.com/v1/download/media/c.mp3?a=en'))
        self.assertIsNone(w.clean_from_redirect('https://stitcher2.acast.com/livestitches/d.mp3?Expires=1797525620'))  # acast は広告入りのみ
        self.assertIsNone(w.clean_from_redirect('https://x.test/a.mp3?mt=static'))  # 期限がない

    def test_resolve_rejects_non_episode_links(self):
        with self.assertRaises(w.Permanent):
            w.resolve('https://example.com/a.mp3')


if __name__ == '__main__':
    unittest.main()
