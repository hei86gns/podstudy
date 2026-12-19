#!/usr/bin/env python3
"""podstudy → Obsidian 書き出し係（Mac で10分おきに動く）

Supabase（本人の podstudy アカウント）から教材と本文を読み、
Obsidian Vault の決まったフォルダに Markdown で保存する。
書き方は Vault の「04_ポッドキャスト/_保存ルール.md」に合わせている。

* 文字起こし：1エピソード＝1ファイル（NAS が本文を入れた回）
* 教材：要約・用語集・小テスト を別々のファイル（教材を取り込んだ回）
* 中身が変わったときだけ書き直す（同じファイル名なら上書き）。ファイルは消さない
* Vault 側で足されたタグは消さない（アプリのタグと合わせて書く）
* タイトルが変わってファイル名が変わったときは、前のファイルを新しい名前に移してから書く
* 音声・画像は書き出さない
* ログインは本人のアカウント。パスワードは Mac のキーチェーンから読む（ファイルには書かない）
* 外部ライブラリは使わない（Mac に入っている Python 3.9 の標準機能だけ）
"""
import json
import os
import re
import subprocess
import sys
import unicodedata
import urllib.error
import urllib.request
from datetime import datetime

SUPABASE_URL = 'https://disfgytjjflnlowywess.supabase.co'
# 公開してよい鍵（アプリの index.html にも入っている）。本人のログインがないと何も読めない
SUPABASE_ANON_KEY = ('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImRpc2ZneXRqamZsbmxvd3l3ZXNzIiwicm9s'
                     'ZSI6ImFub24iLCJpYXQiOjE3ODIwMzIwNTUsImV4cCI6MjA5NzYwODA1NX0.E87A1J1BtMK9FHzYTjTZhy2QgjXW8WzzTMp1yNP0g1w')
KEYCHAIN_SERVICE = 'podstudy-obsidian'
APP_DIR = os.path.expanduser('~/Library/Application Support/podstudy-obsidian')
CONFIG_PATH = os.environ.get('PODSTUDY_OBSIDIAN_CONFIG', os.path.join(APP_DIR, 'config.json'))
LOG_PATH = os.path.expanduser('~/Library/Logs/podstudy-obsidian.log')
VAULT = os.path.expanduser('~/Documents/Obsidian Vault/04_ポッドキャスト')
DEFAULT_CONFIG = {
    'email': '',
    'transcripts_dir': os.path.join(VAULT, '文字起こし'),
    'materials_dir': os.path.join(VAULT, '教材'),
    # 2026-12-19 追加：YouTube の動画（1本1ノート：内容・要点・出典・字幕）
    'videos_dir': os.path.expanduser('~/Documents/Obsidian Vault/05_YouTube'),
}
BAD_CHARS = {'/': '／', '\\': '＼', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜',
             # Obsidian のリンク（[[...]]）が壊れる記号も置き換える
             '#': '＃', '^': '＾', '[': '［', ']': '］'}


# ---------- 記録 ----------
def log(*a):
    line = datetime.now().strftime('%Y-%m-%d %H:%M:%S') + ' ' + ' '.join(str(x) for x in a)
    print(line, flush=True)
    try:
        os.makedirs(os.path.dirname(LOG_PATH), exist_ok=True)
        if os.path.exists(LOG_PATH) and os.path.getsize(LOG_PATH) > 1_000_000:
            os.replace(LOG_PATH, LOG_PATH + '.1')
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(line + '\n')
    except OSError:
        pass


def read_json(path, default):
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def load_config():
    cfg = dict(DEFAULT_CONFIG)
    cfg.update({k: v for k, v in read_json(CONFIG_PATH, {}).items() if v})
    for k in ('transcripts_dir', 'materials_dir', 'videos_dir'):
        cfg[k] = os.path.expanduser(cfg[k])
    return cfg


# ---------- Supabase ----------
def http_json(url, data, headers):
    body = json.dumps(data).encode()
    h = {'Content-Type': 'application/json', 'User-Agent': 'podstudy-obsidian/1.0'}
    h.update(headers)
    req = urllib.request.Request(url, data=body, headers=h, method='POST')
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read() or b'null')


def keychain_password(email):
    r = subprocess.run(['security', 'find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', email, '-w'],
                       capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError('キーチェーンにパスワードがありません（install.sh をもう一度実行してください）')
    return r.stdout.rstrip('\n')


def fetch_all(email, password):
    tok = http_json(f'{SUPABASE_URL}/auth/v1/token?grant_type=password',
                    {'email': email, 'password': password}, {'apikey': SUPABASE_ANON_KEY})['access_token']
    return http_json(f'{SUPABASE_URL}/rest/v1/rpc/pod_pull', {'p_since': None},
                     {'apikey': SUPABASE_ANON_KEY, 'Authorization': 'Bearer ' + tok})


# ---------- ファイル名 ----------
def safe_name(s, limit=80):
    s = unicodedata.normalize('NFC', str(s or '')).strip()
    s = ''.join(BAD_CHARS.get(c, c) for c in s)
    s = re.sub(r'[\x00-\x1f]', '', s)
    s = re.sub(r'\s+', ' ', s).strip(' .')
    return s[:limit].rstrip(' .')


def episode_number(ep):
    n = ep.get('episode_no')
    return n if isinstance(n, int) and n > 0 else None


def base_name(ep):
    date = ep.get('published') or ep.get('listened') or '日付なし'
    parts = [date, safe_name(ep.get('show') or '番組', 40)]
    if episode_number(ep):
        parts.append(f'第{episode_number(ep)}回')
    parts.append(safe_name(ep.get('title') or ep.get('id'), 80))
    return '_'.join(p for p in parts if p)


# ---------- 中身 ----------
def yaml_str(v):
    if v is None or v == '':
        return '""'
    return json.dumps(str(v), ensure_ascii=False)


def yaml_list(k, v):
    return f'{k}: [' + ', '.join(yaml_str(x) if re.search(r'[,\[\]:#"\']', str(x)) else str(x) for x in v) + ']'


def front_matter(pairs):
    out = ['---']
    for k, v in pairs:
        if isinstance(v, list):
            out.append(yaml_list(k, v))
        elif isinstance(v, int):
            out.append(f'{k}: {v}')
        else:
            out.append(f'{k}: {yaml_str(v)}')
    out.append('---')
    return out


def hms(t):
    t = max(0, int(t or 0))
    return f'{t // 3600:02d}:{t % 3600 // 60:02d}:{t % 60:02d}'


def transcript_lines(tr):
    if tr is None:
        return []
    if isinstance(tr, str):
        return [{'t': None, 'text': p.strip()} for p in re.split(r'\n{2,}', tr) if p.strip()]
    if isinstance(tr, list):
        return [{'t': x.get('t') if isinstance(x.get('t'), (int, float)) else None, 'text': x['text'].strip()}
                for x in tr if isinstance(x, dict) and isinstance(x.get('text'), str) and x['text'].strip()]
    return []


def common(ep):
    return ep.get('published') or ep.get('listened') or ''


def transcript_md(ep):
    lines = transcript_lines(ep.get('transcript'))
    fm = front_matter([
        ('type', '文字起こし'), ('show', ep.get('show') or ''), ('episode', episode_number(ep) or ''),
        ('title', ep.get('title') or ''), ('date', common(ep)), ('speakers', []),
        ('duration', f"{ep['duration_min']}分" if ep.get('duration_min') else ''),
        ('source', (ep.get('links') or {}).get('episode') or ''), ('tags', ['ポッドキャスト']),
        ('podstudy_id', ep['id']),
    ])
    body = ['', f"# {ep.get('title') or ep['id']}", '']
    for x in lines:
        body += [f"**[{hms(x['t'])}]** {x['text']}" if x['t'] is not None else x['text'], '']
    return '\n'.join(fm + body)


def material_fm(ep, kind, source_note):
    return front_matter([
        ('type', '教材'), ('kind', kind), ('show', ep.get('show') or ''), ('episode', episode_number(ep) or ''),
        ('source_note', f'[[{source_note}]]' if source_note else ''), ('date', common(ep)),
        ('tags', ['ポッドキャスト', '教材']), ('podstudy_id', ep['id']),
    ])


def summary_md(ep, source_note):
    s = ep.get('summary') or {}
    L = material_fm(ep, '要約', source_note) + ['', f"# {ep.get('title') or ep['id']}（要約）", '']
    if ep.get('theme'):
        L += [f"テーマ：{ep['theme']}", '']
    L += ['## English', ''] + [f'- {x}' for x in s.get('en') or []] + ['']
    L += ['## 日本語', ''] + [f'- {x}' for x in s.get('ja') or []] + ['']
    if ep.get('discussion'):
        L += ['## ディスカッション', ''] + [f'- {x}' for x in ep['discussion']] + ['']
    return '\n'.join(L)


def glossary_md(ep, vocab, source_note):
    L = material_fm(ep, '用語集', source_note) + ['', f"# {ep.get('title') or ep['id']}（用語集）", '']
    for v in vocab:
        tags = ', '.join(x for x in (v.get('pos'), v.get('level')) if x)
        L += [f"## {v['term']}" + (f'（{tags}）' if tags else ''), '']
        if v.get('meaning_ja'):
            L.append(f"- 意味：{v['meaning_ja']}")
        if v.get('example_en'):
            L.append(f"- 例文：{v['example_en']}")
        if v.get('example_ja'):
            L.append(f"- 訳：{v['example_ja']}")
        L.append('')
    return '\n'.join(L)


def quiz_md(ep, source_note):
    L = material_fm(ep, '小テスト', source_note) + ['', f"# {ep.get('title') or ep['id']}（小テスト）", '']
    for i, c in enumerate(ep.get('comprehension') or [], 1):
        L += [f"## {i}. {c.get('q', '')}", '']
        choices = c.get('choices') or []
        L += [f'- {chr(65 + j)}. {ch}' for j, ch in enumerate(choices)] + ['']
        ans = c.get('answer')
        a = f'{chr(65 + ans)}. {choices[ans]}' if isinstance(ans, int) and 0 <= ans < len(choices) else '—'
        L += ['> [!success]- 答え', f'> {a}']
        if c.get('explain'):
            L.append(f"> {c['explain']}")
        L.append('')
    return '\n'.join(L)


def plan_files(data, cfg):
    """書き出すファイルの一覧 [(エピソードID, 種類, パス, 中身)] を作る"""
    alive = lambda r: r and not r.get('deleted_at')
    vocab = {}
    for v in data.get('pod_vocab') or []:
        if alive(v):
            vocab.setdefault(v['episode_id'], []).append(v)
    out = []
    for ep in data.get('pod_episodes') or []:
        if not alive(ep):
            continue
        base = base_name(ep)
        has_text = bool(transcript_lines(ep.get('transcript')))
        if ep.get('kind') == 'video':
            if has_text or ep.get('imported_at'):
                out.append((ep['id'], '動画', os.path.join(cfg['videos_dir'], base + '.md'), video_md(ep)))
            continue
        source_note = base if has_text else ''
        if has_text:
            out.append((ep['id'], '文字起こし', os.path.join(cfg['transcripts_dir'], base + '.md'), transcript_md(ep)))
        if not ep.get('imported_at'):
            continue  # 教材はまだ（NAS が本文だけ先に作った回）
        out.append((ep['id'], '要約', os.path.join(cfg['materials_dir'], base + '_要約.md'), summary_md(ep, source_note)))
        vs = sorted(vocab.get(ep['id'], []), key=lambda v: (v.get('sort') or 0, v.get('term') or ''))
        if vs:
            out.append((ep['id'], '用語集', os.path.join(cfg['materials_dir'], base + '_用語集.md'), glossary_md(ep, vs, source_note)))
        if ep.get('comprehension'):
            out.append((ep['id'], '小テスト', os.path.join(cfg['materials_dir'], base + '_小テスト.md'), quiz_md(ep, source_note)))
    return out


CAPTION_KIND = {'yt_captions': '字幕（投稿者）', 'yt_auto': '自動字幕', 'whisper': 'NAS の文字起こし'}


def video_md(ep):
    """YouTube の動画：1本1ノート。要約を取り込む前は字幕だけ（取り込んだら同じファイルに内容・要点・出典が入る）"""
    url = (ep.get('links') or {}).get('episode') or ''
    imported = bool(ep.get('imported_at'))
    fm = front_matter([
        ('type', '動画'), ('channel', ep.get('show') or ''), ('title', ep.get('title') or ''), ('date', ep.get('published') or ''),
        ('duration', f"{ep['duration_min']}分" if ep.get('duration_min') else ''), ('source', url),
        ('theme', ep.get('theme') or ''), ('captions', CAPTION_KIND.get(ep.get('transcript_source'), '')),
        ('status', '要約済み' if imported else '要約待ち'), ('tags', ['YouTube']), ('podstudy_id', ep['id']),
    ])
    L = fm + ['', f"# {ep.get('title') or ep['id']}", '']
    if imported:
        L += ['## 内容', '', ep.get('overview') or '（なし）', '']
        L += ['## 要点', ''] + ([f'- {x}' for x in (ep.get('summary') or {}).get('ja') or []] or ['（なし）']) + ['']
        L += ['## 出典', '']
        for x in ep.get('sources') or []:
            if not isinstance(x, dict) or not x.get('label'):
                continue
            where = '説明欄' if x.get('from') == 'description' else '動画内'
            head = f"[{x['label']}]({x['url']})" if x.get('url') else x['label']
            L.append(f'- {head}（{where}）' + (f"：{x['note']}" if x.get('note') else ''))
        if not any(isinstance(x, dict) and x.get('label') for x in ep.get('sources') or []):
            L.append('（動画の中・説明欄に出典はありませんでした）')
        L.append('')
    else:
        L += ['> [!note] 要約待ち', '> podstudy の「動画」タブで「Claudeで要約する」を押すと、ここに内容・要点・出典が入ります。', '']
    L += ['## 字幕', '']
    for x in transcript_lines(ep.get('transcript')):
        if x['t'] is not None and url:
            L += [f"**[{hms(x['t'])}]({url}&t={int(x['t'])}s)** {x['text']}", '']
        else:
            L += [f"**[{hms(x['t'])}]** {x['text']}" if x['t'] is not None else x['text'], '']
    return '\n'.join(L)


# ---------- Vault 側で足されたタグを残す ----------
def unquote(s):
    s = s.strip()
    if len(s) >= 2 and s[0] == s[-1] == '"':
        try:
            return json.loads(s)
        except ValueError:
            return s[1:-1]
    if len(s) >= 2 and s[0] == s[-1] == "'":
        return s[1:-1].replace("''", "'")
    return s


def find_tags(text):
    """先頭のプロパティから tags を探し、(開始行, 終了行, タグの一覧) を返す。なければ None
    読める形：「tags: [a, b]」「tags: a, b」、「tags:」の下に「  - a」と並ぶ形"""
    lines = text.split('\n')
    if lines[0].strip() != '---':
        return None
    end = next((i for i, x in enumerate(lines[1:], 1) if x.strip() == '---'), None)
    if end is None:
        return None
    for i in range(1, end):
        m = re.match(r'tags\s*:(.*)$', lines[i])
        if not m:
            continue
        value, j = m.group(1).strip(), i + 1
        if value.startswith('['):
            while ']' not in value and j < end:  # [ ] が複数行に分かれた形
                value += ' ' + lines[j].strip()
                j += 1
            value = value[1:value.rfind(']')] if ']' in value else value[1:]
        if value:
            items = re.findall(r'\s*("(?:[^"\\]|\\.)*"|\'(?:[^\']|\'\')*\'|[^,]+)', value)
        else:
            items = []
            while j < end and (not lines[j].strip() or re.match(r'\s*-(\s|$)', lines[j])):
                items.append(lines[j].strip()[1:])
                j += 1
        return i, j, [t for t in (unquote(x) for x in items) if t]
    return None


def with_tags(text, tags):
    """text の tags を差し替える"""
    i, j, _ = find_tags(text)
    lines = text.split('\n')
    return '\n'.join(lines[:i] + [yaml_list('tags', tags)] + lines[j:])


def merge_tags(text, olds):
    """アプリの内容 text に、既存ファイル（olds）で足されたタグを後ろへ加える（重複なし）"""
    mine = find_tags(text)
    if not mine:
        return text
    tags = list(mine[2])
    for old in olds:
        found = find_tags(old)
        tags += found[2] if found else []
    return with_tags(text, list(dict.fromkeys(tags)))


def same_content(current, text):
    """タグの書き方（1行か、縦に並ぶ形か）や順番だけの違いは「同じ」とみなす"""
    a, b = find_tags(current), find_tags(text)
    if not a or not b:
        return current == text
    return set(a[2]) == set(b[2]) and with_tags(current, b[2]) == with_tags(text, b[2])


def read_text(path):
    """ファイルがなければ None。読めないときは例外（タグを消さないよう、上書きもしない）"""
    try:
        with open(path, encoding='utf-8') as f:
            return f.read()
    except FileNotFoundError:
        return None


def write_files(files, state):
    """中身が違うときだけ書く。名前が変わったら前のファイルを移す。state は {"ID|種類": パス}"""
    written = 0
    for ep_id, kind, path, text in files:
        key = f'{ep_id}|{kind}'
        old = state.get(key)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if old and old != path and os.path.exists(old) and not os.path.exists(path):
            os.replace(old, path)
            log(f'名前を変更：{os.path.basename(old)} → {os.path.basename(path)}')
        try:
            current = read_text(path)
            # 新しい名前のファイルが先にあって移せなかったときは、前のファイルのタグも引き継ぐ
            previous = read_text(old) if old and old != path else None
        except UnicodeDecodeError as e:
            log(f'読めないファイルがあるため上書きしません：{os.path.basename(path)}（{e}）')
            continue
        text = merge_tags(text, [x for x in (current, previous) if x is not None])
        if current is None or not same_content(current, text):
            tmp = path + '.tmp'
            with open(tmp, 'w', encoding='utf-8') as f:
                f.write(text)
            os.replace(tmp, path)
            written += 1
            log(f'保存：{os.path.basename(path)}')
        state[key] = path
    return written


def main():
    cfg = load_config()
    if not cfg['email']:
        log(f'設定が足りません：{CONFIG_PATH} に email を入れてください（install.sh で作れます）')
        return 1
    try:
        data = fetch_all(cfg['email'], keychain_password(cfg['email']))
    except urllib.error.HTTPError as e:
        hint = '（メールアドレスかパスワードが違います）' if e.code in (400, 401) else ''
        log(f'Supabase エラー {e.code}{hint}: {e.read().decode(errors="replace")[:200]}')
        return 1
    except (urllib.error.URLError, OSError, RuntimeError, ValueError) as e:
        log(f'今回は書き出せませんでした（次の回にやり直します）: {e}')
        return 1
    state_path = os.path.join(APP_DIR, 'state.json')
    state = read_json(state_path, {})
    files = plan_files(data, cfg)
    try:
        n = write_files(files, state)
    except PermissionError as e:
        log(f'フォルダに書き込めません（Mac のプライバシー設定で許可が必要かもしれません）: {e}')
        return 1
    finally:
        write_json(state_path, state)
    if n:
        log(f'{n} ファイルを書き出しました（全 {len(files)} ファイル）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
