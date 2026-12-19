#!/usr/bin/env python3
"""podstudy NAS 文字起こし係（第2段階）

30分ごとに Supabase の「あとで箱」（pod_inbox）の未処理リンクを見て、
  1. Apple Podcasts のリンクから mp3 を探す（Apple の公開情報 → だめなら番組の RSS）
  2. mp3 を保存する（/data/audio）
  3. 5分ずつ文字にする（whisper.cpp）。終わった5分はすぐ保存するので、
     NAS の電源が夜に切れても、次に起動した時に続きから再開できる
  4. 本文を Supabase に保存し、あとで箱を「文字起こし済み」にする
を行う。

2026-12-17 追加：広告なし版の音声
  BBC などは取りに行くたびに長さの違う広告が入り、本文の時刻と再生中の音声がずれる。
  * 広告なし版があれば、それで文字起こしする（以前の本文も1回ずつ作り直す）
  * 広告なし版のリンク（数時間で切れる）を取り直して Supabase に入れる。アプリはそれで再生する

* ログインは本人の podstudy アカウント（メール＋パスワード）。管理者の鍵は使わない。
  RLS により、本人のデータしか読めず・書けない。
* 外部ライブラリは使わない（Python 標準ライブラリだけ）。
"""
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

# ---------- 設定（docker-compose.yml の environment で変える） ----------
SUPABASE_URL = os.environ.get('SUPABASE_URL', 'https://disfgytjjflnlowywess.supabase.co').rstrip('/')
SUPABASE_ANON_KEY = os.environ.get('SUPABASE_ANON_KEY', '')
EMAIL = os.environ.get('PODSTUDY_EMAIL', '')
PASSWORD = os.environ.get('PODSTUDY_PASSWORD', '')
DATA = os.environ.get('DATA_DIR', '/data')
MODEL = os.environ.get('WHISPER_MODEL', 'base.en')
THREADS = int(os.environ.get('WHISPER_THREADS', '4'))
CHUNK_SEC = int(os.environ.get('CHUNK_SECONDS', '300'))
INTERVAL_MIN = float(os.environ.get('INTERVAL_MINUTES', '30'))
MAX_ATTEMPTS = int(os.environ.get('MAX_ATTEMPTS', '3'))
LIMIT_SEC = int(os.environ.get('LIMIT_SECONDS', '0'))       # テスト用：先頭だけ文字にする（0 = 全部）
RUN_ONCE = os.environ.get('RUN_ONCE', '') == '1'            # テスト用：1回だけ処理して終わる
LOOKUP_URL = os.environ.get('LOOKUP_URL', 'https://itunes.apple.com/lookup')
UA = 'podstudy-nas/1.0'
HTTP_TIMEOUT = 60


class Permanent(Exception):
    """やり直しても直らない失敗（リンクが違うなど）→ すぐ「要確認」にする"""


# ---------- 記録 ----------
def log(*a):
    line = datetime.now().strftime('%Y-%m-%d %H:%M:%S') + ' ' + ' '.join(str(x) for x in a)
    print(line, flush=True)
    try:
        os.makedirs(os.path.join(DATA, 'logs'), exist_ok=True)
        p = os.path.join(DATA, 'logs', 'worker.log')
        if os.path.exists(p) and os.path.getsize(p) > 2_000_000:   # 2MB を超えたら1世代だけ残す
            os.replace(p, p + '.1')
        with open(p, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass


def write_json(path, obj):
    """途中で電源が切れても壊れないよう、別名で書いてから置き換える"""
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


# ---------- HTTP ----------
def http(url, data=None, headers=None, timeout=HTTP_TIMEOUT):
    h = {'User-Agent': UA}
    h.update(headers or {})
    body = None
    if data is not None:
        body = json.dumps(data).encode()
        h.setdefault('Content-Type', 'application/json')
    req = urllib.request.Request(url, data=body, headers=h, method='POST' if data is not None else 'GET')
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def http_json(url, data=None, headers=None):
    return json.loads(http(url, data, headers) or b'null')


# ---------- Supabase ----------
class Supabase:
    def __init__(self):
        self.access = None
        self.refresh = None
        self.expires = 0

    def _auth(self, grant, body):
        r = http_json(f'{SUPABASE_URL}/auth/v1/token?grant_type={grant}', body, {'apikey': SUPABASE_ANON_KEY})
        self.access, self.refresh = r['access_token'], r['refresh_token']
        self.expires = time.time() + int(r.get('expires_in', 3600))

    def token(self):
        if self.access and time.time() < self.expires - 300:
            return self.access
        if self.refresh:
            try:
                self._auth('refresh_token', {'refresh_token': self.refresh})
                return self.access
            except Exception:
                self.refresh = None
        self._auth('password', {'email': EMAIL, 'password': PASSWORD})
        return self.access

    def rpc(self, fn, args):
        return http_json(f'{SUPABASE_URL}/rest/v1/rpc/{fn}', args,
                         {'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + self.token()})


# ---------- リンクから回を特定する ----------
APPLE_RE = re.compile(r'^https?://podcasts\.apple\.com/(?:([a-z]{2})/)?podcast/[^/]*/id(\d+)', re.I)


def secure_audio_url(url):
    """アプリは https の音声しか再生できない。BBC の http リンクは同じ音声を https でも配っている"""
    if not url or not url.lower().startswith('http://'):
        return url
    return re.sub(r'(/mediaselector/.*/proto/)http(/)', r'\1https\2', 'https://' + url[7:])


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None


def _q(url, key):
    v = urllib.parse.parse_qs(urllib.parse.urlparse(url).query).get(key)
    return v[0] if v else None


def clean_from_redirect(loc):
    """転送先のURLから広告なし版を見つける。(url, 期限の秒) か None
    * Triton（BBC）：広告を入れる版のURLの fu= に、広告なし版が入っている
    * すでに広告なし版（mt=static で期限付き）に転送された場合は、それ自体"""
    fu = _q(loc, 'fu')
    if fu:
        loc = fu
    elif _q(loc, 'mt') != 'static':
        return None
    exp = _q(loc, 'Expires')
    if not exp or not exp.isdigit():
        return None
    if loc.lower().startswith('http://'):
        loc = 'https://' + loc[7:]
    return loc, int(exp)


def clean_audio(url):
    """広告なし版の音声を探す（転送を1つずつたどる）。(url, 期限の秒) か (None, None)"""
    url = secure_audio_url(url)
    opener = urllib.request.build_opener(_NoRedirect)
    # 配信元は User-Agent ごとに転送先を数時間ためておく。同じ名乗りだと期限が残りわずかの
    # 古いリンクが返るので、毎回少し違う名乗りにして、6時間有効な新しいリンクをもらう
    ua = f'{UA} (r{time.time_ns()})'
    for _ in range(8):
        req = urllib.request.Request(url, method='HEAD', headers={'User-Agent': ua})
        try:
            with opener.open(req, timeout=HTTP_TIMEOUT):
                return None, None          # 転送されずに音声に届いた（広告なし版はない）
        except urllib.error.HTTPError as e:
            if e.code not in (301, 302, 303, 307, 308) or not e.headers.get('Location'):
                return None, None
            url = urllib.parse.urljoin(url, e.headers['Location'])
        found = clean_from_redirect(url)
        if found:
            return found
    return None, None


def parse_apple(url):
    """Apple Podcasts のリンク → (国, 番組ID, 回ID)。回のリンクでなければ None"""
    m = APPLE_RE.match(url or '')
    if not m:
        return None
    q = urllib.parse.parse_qs(urllib.parse.urlparse(url).query)
    ep = (q.get('i') or [None])[0]
    if not ep or not ep.isdigit():
        return None
    return (m.group(1) or 'us').lower(), m.group(2), ep


def slugify(s, n):
    s = unicodedata.normalize('NFKD', str(s or '')).encode('ascii', 'ignore').decode().lower()
    s = re.sub(r'[^a-z0-9]+', '-', s).strip('-')
    return s[:n].strip('-')


def episode_id(show, published, title):
    """エピソードID：番組-公開日-タイトル（schema.sql の規則 ^[a-z0-9][a-z0-9-]{2,120}$ に合わせる）"""
    parts = [slugify(show, 40) or 'podcast', published or 'undated', slugify(title, 60) or 'episode']
    return '-'.join(parts)[:120].strip('-')


def from_lookup(r, page_url):
    pub = (r.get('releaseDate') or '')[:10] or None
    ms = r.get('trackTimeMillis')
    return {
        'show': r.get('collectionName'), 'title': r.get('trackName'), 'published': pub,
        'duration_min': round(ms / 60000) if ms else None,
        'audio': r.get('episodeUrl'), 'feed': r.get('feedUrl'), 'episode_url': page_url,
    }


def resolve(url):
    """リンク → 回の情報（番組名・タイトル・公開日・長さ・mp3 の URL）"""
    a = parse_apple(url)
    if not a:
        raise Permanent('Apple Podcasts の「エピソード」のリンクではありません（番組全体のリンクや他のアプリのリンクは未対応）')
    country, podcast_id, ep_id = a
    q = urllib.parse.urlencode({'id': podcast_id, 'entity': 'podcastEpisode', 'limit': 200, 'country': country})
    res = http_json(f'{LOOKUP_URL}?{q}').get('results', [])
    feed = None
    for r in res:
        if r.get('kind') == 'podcast-episode' and str(r.get('trackId')) == ep_id and r.get('episodeUrl'):
            return from_lookup(r, url)
        feed = feed or r.get('feedUrl')
    if not res:
        raise Permanent('Apple で番組が見つかりませんでした')
    # 古い回は Apple の一覧（最新200件）に出ないので、番組の RSS からタイトルで探す
    title = guess_title_from_url(url)
    if feed and title:
        found = search_feed(feed, title)
        if found:
            found['episode_url'] = url
            return found
    raise Permanent('この回の音声が見つかりませんでした（古い回・配信終了の可能性）')


def guess_title_from_url(url):
    m = re.search(r'/podcast/([^/]+)/id\d+', url)
    return urllib.parse.unquote(m.group(1)).replace('-', ' ') if m else None


def norm_words(s):
    s = re.sub(r"['’]", '', s or '')   # Apple のリンクは year's → years になる
    return re.sub(r'[^a-z0-9]+', ' ', unicodedata.normalize('NFKD', s).encode('ascii', 'ignore').decode().lower()).split()


def search_feed(feed_url, title):
    root = ET.fromstring(http(feed_url))
    ch = root.find('channel')
    show = ch.findtext('title') if ch is not None else None
    want = norm_words(title)
    for it in root.iter('item'):
        t = it.findtext('title') or ''
        enc = it.find('enclosure')
        if enc is None or not enc.get('url'):
            continue
        if norm_words(t)[:len(want)] == want or norm_words(t) == want:
            pub = None
            try:
                from email.utils import parsedate_to_datetime
                pub = parsedate_to_datetime(it.findtext('pubDate')).date().isoformat()
            except Exception:
                pass
            return {'show': show, 'title': t, 'published': pub, 'duration_min': None,
                    'audio': enc.get('url'), 'feed': feed_url}
    return None


# ---------- 音声と文字起こし ----------
def run(cmd, **kw):
    p = subprocess.run(cmd, capture_output=True, text=True, **kw)
    if p.returncode != 0:
        raise RuntimeError(f'{cmd[0]} が失敗しました: {p.stderr.strip()[-300:]}')
    return p


def download(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 0:
        return
    tmp = path + '.part'
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT) as r, open(tmp, 'wb') as f:
        shutil.copyfileobj(r, f, 1 << 20)
    if os.path.getsize(tmp) < 10_000:
        os.remove(tmp)
        raise RuntimeError('音声ファイルが小さすぎます（取得に失敗）')
    os.replace(tmp, path)


def to_wav(mp3, wav):
    if os.path.exists(wav) and os.path.getsize(wav) > 0:
        return
    tmp = wav + '.tmp.wav'
    cmd = ['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-i', mp3]
    if LIMIT_SEC:
        cmd += ['-t', str(LIMIT_SEC)]
    run(cmd + ['-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', tmp])
    os.replace(tmp, wav)


def wav_seconds(wav):
    return max(0, (os.path.getsize(wav) - 44)) / 32000  # 16kHz・16bit・モノラル


def model_path():
    built_in = f'/models/ggml-{MODEL}.bin'   # イメージに同梱（base.en）
    if os.path.exists(built_in):
        return built_in
    d = os.path.join(DATA, 'models')
    os.makedirs(d, exist_ok=True)
    p = os.path.join(d, f'ggml-{MODEL}.bin')
    if not os.path.exists(p):
        log('モデルを取得します', MODEL)
        download(f'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-{MODEL}.bin', p)
    return p


def transcribe_chunk(wav, start, length, out_json):
    """wav の start 秒から length 秒を文字にして [{t, text}] で保存する"""
    base = out_json[:-5] + '.whisper'
    run(['nice', '-n', '10', 'whisper-cli', '-m', model_path(), '-f', wav, '-t', str(THREADS), '-l', 'en',
         '-ot', str(int(start * 1000)), '-d', str(int(length * 1000)), '-oj', '-of', base])
    segs = read_json(base + '.json', {}).get('transcription', [])
    os.remove(base + '.json')
    out = merge_segments(segs, start + length)
    write_json(out_json, out)
    return out


def merge_segments(segs, chunk_end):
    out = []
    for s in segs:
        t0 = s.get('offsets', {}).get('from', 0) / 1000
        text = (s.get('text') or '').strip()
        if not text or t0 >= chunk_end or re.fullmatch(r'\[[^\]]*\]|\([^)]*\)', text):  # [Music] などは除く
            continue
        out.append({'t': round(t0, 1), 'text': text})
    return out


def audio_path(eid, source):
    os.makedirs(os.path.join(DATA, 'audio'), exist_ok=True)
    return os.path.join(DATA, 'audio', eid + ('.clean' if source == 'clean' else '') + '.mp3')


def transcribe_audio(label, work, audio_url, source, mp3, progress):
    """音声を取ってきて5分ずつ文字にする。終わった5分は work に残るので、止まっても続きから"""
    if not (os.path.exists(mp3) and os.path.getsize(mp3) > 0):
        url = clean_audio(audio_url)[0] if source == 'clean' else audio_url
        if not url:
            raise RuntimeError('広告なし版の音声が見つかりませんでした（次の回にやり直します）')
        download(url, mp3)
    wav = os.path.join(work, 'audio.wav')
    to_wav(mp3, wav)
    total = wav_seconds(wav)
    n = max(1, int((total + CHUNK_SEC - 1) // CHUNK_SEC))
    lines = []
    for i in range(n):
        cj = os.path.join(work, f'chunk-{i:03d}.json')
        if os.path.exists(cj):
            lines += read_json(cj, [])
            continue
        progress(i, n)
        t = time.time()
        lines += transcribe_chunk(wav, i * CHUNK_SEC, min(CHUNK_SEC, total - i * CHUNK_SEC), cj)
        log(f'[{label}] {i + 1}/{n} 完了（{int(time.time() - t)}秒）')
    return lines, total


# ---------- 1件の処理 ----------
def process(sb, item):
    iid = item['id']
    work = os.path.join(DATA, 'work', re.sub(r'[^A-Za-z0-9_-]', '_', iid))
    os.makedirs(work, exist_ok=True)
    meta = read_json(os.path.join(work, 'meta.json'), None)
    if not meta:
        meta = resolve(item['url'])
        meta['id'] = episode_id(meta['show'], meta['published'], meta['title'])
        write_json(os.path.join(work, 'meta.json'), meta)
    log(f'[{iid}] {meta["show"]} / {meta["title"]}')

    # どの音声で文字にするかは最初に1回だけ決める（途中から別の音声にすると時刻が合わない）
    if 'source' not in meta:
        started = os.path.exists(os.path.join(work, 'audio.wav')) or os.path.exists(audio_path(meta['id'], 'original'))
        meta['source'] = 'original' if started else ('clean' if clean_audio(meta['audio'])[0] else 'original')
        write_json(os.path.join(work, 'meta.json'), meta)
    progress = lambda i, n: sb.rpc('pod_nas_note', {'p_inbox_id': iid, 'p_status': 'pending', 'p_note': f'文字起こし中 {int(i * 100 / n)}%'})
    lines, total = transcribe_audio(iid, work, meta['audio'], meta['source'], audio_path(meta['id'], meta['source']), progress)

    if not lines:
        raise Permanent('音声から文字を起こせませんでした（無音・英語以外の可能性）')
    episode = {'id': meta['id'], 'show': meta['show'], 'title': meta['title'], 'published': meta['published'],
               'duration_min': meta.get('duration_min') or round(total / 60), 'transcript_source': meta['source'],
               'links': {'episode': meta.get('episode_url') or item['url'], 'audio': secure_audio_url(meta['audio'])}}
    stored = sb.rpc('pod_nas_store', {'p_inbox_id': iid, 'p_episode': episode, 'p_transcript': lines})
    write_transcript_text(meta, lines)
    shutil.rmtree(work, ignore_errors=True)
    log(f'[{iid}] 保存しました（{len(lines)}行）' if stored else f'[{iid}] あとで箱から消されていたので保存しませんでした')


def write_transcript_text(meta, lines):
    d = os.path.join(DATA, 'transcripts')
    os.makedirs(d, exist_ok=True)
    with open(os.path.join(d, meta['id'] + '.txt'), 'w', encoding='utf-8') as f:
        f.write(f'{meta["show"]}\n{meta["title"]}\n{meta.get("published") or ""}\n\n')
        for x in lines:
            f.write(f'[{int(x["t"] // 60)}:{int(x["t"] % 60):02d}] {x["text"]}\n')


# ---------- 広告なし版 ----------
def refresh_audio_links(sb):
    """広告なし版のリンクを取り直す（切れる3時間前から）。ない回は1日後にまた確かめる"""
    for ep in sb.rpc('pod_nas_audio_targets', {}) or []:
        try:
            url, exp = clean_audio(ep['audio'])
        except (urllib.error.URLError, OSError, ValueError) as e:
            log(f'[{ep["id"]}] 広告なし版のリンクを取れませんでした: {e}')
            continue
        expires = datetime.fromtimestamp(exp if url else time.time() + 86400, timezone.utc).isoformat()
        sb.rpc('pod_nas_set_audio_link', {'p_episode_id': ep['id'], 'p_url': url, 'p_expires': expires})


def retext_one(sb, attempts):
    """以前の本文を、広告なし版で1回分だけ作り直す（時間がかかるので1回に1件）"""
    for ep in sb.rpc('pod_nas_retext_list', {}) or []:
        eid, key = ep['id'], 're:' + ep['id']
        try:
            if not clean_audio(ep['audio'])[0]:
                sb.rpc('pod_nas_retext', {'p_episode_id': eid, 'p_transcript': None, 'p_source': 'original'})
                continue
            log(f'[{eid}] 本文を広告なし版で作り直します')
            work = os.path.join(DATA, 'work', 're-' + re.sub(r'[^A-Za-z0-9_-]', '_', eid))
            os.makedirs(work, exist_ok=True)
            lines, _ = transcribe_audio(eid, work, ep['audio'], 'clean', audio_path(eid, 'clean'), lambda i, n: None)
            sb.rpc('pod_nas_retext', {'p_episode_id': eid, 'p_transcript': lines or None,
                                      'p_source': 'clean' if lines else 'original'})
            if lines:
                write_transcript_text(ep, lines)
            old = audio_path(eid, 'original')
            if os.path.exists(old):
                os.remove(old)               # 広告入りの古い音声は使わないので消す
            shutil.rmtree(work, ignore_errors=True)
            attempts.pop(key, None)
            log(f'[{eid}] 作り直しました（{len(lines)}行）')
        except (urllib.error.URLError, RuntimeError, OSError, ValueError) as e:
            attempts[key] = attempts.get(key, 0) + 1
            log(f'[{eid}] 作り直しに失敗 {attempts[key]}/{MAX_ATTEMPTS}: {e}')
            if attempts[key] >= MAX_ATTEMPTS:   # あきらめて今の本文のまま
                sb.rpc('pod_nas_retext', {'p_episode_id': eid, 'p_transcript': None, 'p_source': 'original'})
                attempts.pop(key, None)
        finally:
            write_json(os.path.join(DATA, 'attempts.json'), attempts)
        return


# ---------- くり返し ----------
def cycle(sb, attempts):
    items = sb.rpc('pod_nas_list', {}) or []
    if items:
        log(f'未処理 {len(items)} 件')
    for item in items:
        iid = item['id']
        try:
            process(sb, item)
            attempts.pop(iid, None)
        except Permanent as e:
            log(f'[{iid}] 要確認: {e}')
            sb.rpc('pod_nas_note', {'p_inbox_id': iid, 'p_status': 'needs_review', 'p_note': str(e)})
            attempts.pop(iid, None)
        except (urllib.error.URLError, RuntimeError, OSError, ValueError, ET.ParseError) as e:
            attempts[iid] = attempts.get(iid, 0) + 1
            log(f'[{iid}] 失敗 {attempts[iid]}/{MAX_ATTEMPTS}: {e}')
            if attempts[iid] >= MAX_ATTEMPTS:
                sb.rpc('pod_nas_note', {'p_inbox_id': iid, 'p_status': 'needs_review', 'p_note': f'{MAX_ATTEMPTS}回失敗しました：{str(e)[:150]}'})
                attempts.pop(iid, None)
        finally:
            write_json(os.path.join(DATA, 'attempts.json'), attempts)
    refresh_audio_links(sb)
    if not items:
        retext_one(sb, attempts)
        refresh_audio_links(sb)


def main():
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))  # NAS の電源オフで静かに止まる
    if not (SUPABASE_ANON_KEY and EMAIL and PASSWORD):
        log('設定が足りません：SUPABASE_ANON_KEY / PODSTUDY_EMAIL / PODSTUDY_PASSWORD を docker-compose.yml に入れてください')
        sys.exit(1)
    os.makedirs(DATA, exist_ok=True)
    log(f'起動しました（モデル {MODEL}、{INTERVAL_MIN:g}分ごと）')
    sb = Supabase()
    attempts = read_json(os.path.join(DATA, 'attempts.json'), {})
    while True:
        try:
            cycle(sb, attempts)
        except urllib.error.HTTPError as e:
            msg = e.read().decode(errors='replace')[:200]
            hint = '（メールアドレスかパスワードが違います）' if e.code in (400, 401) and 'token' in (e.url or '') else ''
            log(f'Supabase エラー {e.code}{hint}: {msg}')
        except Exception as e:  # 電波なし等。次の回にやり直す
            log(f'今回は処理できませんでした: {e}')
        if RUN_ONCE:
            break
        time.sleep(INTERVAL_MIN * 60)


if __name__ == '__main__':
    main()
