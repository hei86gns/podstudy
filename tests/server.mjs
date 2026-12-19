// テスト用サーバー：アプリのファイルを配信し、/sb/ 以下で Supabase の代わりをする。
//   - 認証（メール＋パスワード）と RPC（pod_push / pod_pull）だけを真似る
//   - schema.sql と同じ規則（本人の行だけ・updated_at が新しい時だけ反映・本文は書かない）
//   - /__mock/ で、テストから「空を返す」「500エラー」「応答しない」などを切り替える
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const PORT = Number(process.env.PORT || 4321);
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.mp3': 'audio/mpeg' };
const USERS = {
  'alice@example.test': { id: '11111111-1111-4111-8111-111111111111', password: 'alice-pass' },
  'bob@example.test':   { id: '22222222-2222-4222-8222-222222222222', password: 'bob-pass' },
};
const KEYS = {
  pod_episodes: r => r.id, pod_vocab: r => r.episode_id + '|' + r.vocab_id, pod_progress: r => r.episode_id + '|' + r.vocab_id,
  pod_quiz_results: r => r.id, pod_inbox: r => r.id,
};
let db, mode, calls, audioLinks;
function reset() {
  audioLinks = new Map(); // userId|episodeId → 広告なし版のリンク（pod_audio_link）
  db = Object.fromEntries(Object.keys(KEYS).map(t => [t, new Map()])); // key: userId|rowKey
  mode = 'normal';
  calls = [];
}
reset();

const b64u = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const jwtFor = user => `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: user.id, email: user.email, role: 'authenticated', aud: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
const userFromAuth = req => {
  const m = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!m) return null;
  try { const p = JSON.parse(Buffer.from(m[1].split('.')[1], 'base64url').toString()); return p.role === 'authenticated' ? p.sub : null; } catch { return null; }
};
const userObj = (email, u) => ({ id: u.id, email, aud: 'authenticated', role: 'authenticated', app_metadata: { provider: 'email' }, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' });
const session = (email, u) => ({ access_token: jwtFor({ id: u.id, email }), token_type: 'bearer', expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: 'refresh-' + email, user: userObj(email, u) });

let clock = 0;
const serverNow = () => { const t = Math.max(Date.now(), clock + 1); clock = t; return new Date(t).toISOString(); };

function push(userId, changes) {
  let n = 0;
  for (const ch of changes) {
    const keyFn = KEYS[ch.table];
    if (!keyFn) throw new Error('unknown table');
    const row = Object.assign({}, ch.row);
    delete row.user_id;
    if (ch.table === 'pod_episodes') { delete row.transcript; delete row.transcript_updated_at; delete row.transcript_source; delete row.description; } // 本文・説明欄は書かない
    const k = userId + '|' + keyFn(row);
    const cur = db[ch.table].get(k);
    if (cur && !(Date.parse(cur.updated_at) < Date.parse(row.updated_at))) { n++; continue; } // 古い変更は無視
    const next = Object.assign({}, cur || {}, row, { user_id: userId, synced_at: serverNow() });
    if (ch.table === 'pod_episodes' && cur) { next.transcript = cur.transcript ?? null; next.transcript_updated_at = cur.transcript_updated_at ?? null; next.transcript_source = cur.transcript_source ?? null; next.description = cur.description ?? null; }
    db[ch.table].set(k, next);
    n++;
  }
  return n;
}
function pull(userId, since) {
  const out = { server_time: serverNow() };
  for (const t of Object.keys(KEYS)) {
    out[t] = [...db[t].values()].filter(r => r.user_id === userId && (!since || Date.parse(r.synced_at) > Date.parse(since)))
      .map(r => { const c = Object.assign({}, r); delete c.user_id; return c; });
  }
  return out;
}

const readBody = req => new Promise(res => { let s = ''; req.on('data', d => { s += d; }); req.on('end', () => res(s)); });
const send = (res, status, body, headers = {}) => {
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, headers));
  res.end(body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body));
};

async function handleSb(req, res, url) {
  const path = url.pathname.slice(3);
  // ---- 認証 ----
  if (path === '/auth/v1/token' && req.method === 'POST') {
    const body = JSON.parse(await readBody(req) || '{}');
    if (url.searchParams.get('grant_type') === 'refresh_token') {
      const email = String(body.refresh_token || '').replace(/^refresh-/, '');
      const u = USERS[email];
      return u ? send(res, 200, session(email, u)) : send(res, 400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
    }
    const u = USERS[body.email];
    if (!u || u.password !== body.password) return send(res, 400, { error: 'invalid_grant', error_description: 'Invalid login credentials', msg: 'Invalid login credentials', code: 'invalid_credentials' });
    return send(res, 200, session(body.email, u));
  }
  if (path === '/auth/v1/user') {
    const id = userFromAuth(req);
    const email = Object.keys(USERS).find(e => USERS[e].id === id);
    return email ? send(res, 200, userObj(email, USERS[email])) : send(res, 401, { msg: 'invalid' });
  }
  if (path === '/auth/v1/logout') return send(res, 204);
  // ---- RPC ----
  if (path.startsWith('/rest/v1/rpc/') && req.method === 'POST') {
    const fn = path.slice('/rest/v1/rpc/'.length);
    const body = JSON.parse(await readBody(req) || '{}');
    const userId = userFromAuth(req);
    calls.push({ fn, userId, body });
    if (!userId) return send(res, 401, { code: '28000', message: 'not authenticated' });
    if (mode === 'error500') return send(res, 500, { code: 'XX000', message: 'boom' });
    if (mode === 'hang') return; // 応答しない（端末側のタイムアウトを試す）
    if (fn === 'pod_push') {
      if (mode === 'pushfail') return send(res, 503, { message: 'unavailable' });
      return send(res, 200, push(userId, body.p_changes || []));
    }
    if (fn === 'pod_pull') {
      if (mode === 'empty') return send(res, 200, { server_time: serverNow(), pod_episodes: [], pod_vocab: [], pod_progress: [], pod_quiz_results: [], pod_inbox: [] });
      if (mode === 'null') return send(res, 200, 'null');
      if (mode === 'garbage') return send(res, 200, { hello: 'world', pod_vocab: 'oops' });
      if (mode === 'missing') return send(res, 200, { server_time: serverNow() }); // 一部が欠けた返事
      return send(res, 200, pull(userId, body.p_since));
    }
    // ---- 第2段階：NAS の関数（schema.sql の pod_nas_* と同じ規則） ----
    if (fn === 'pod_nas_list') {
      const list = [...db.pod_inbox.values()].filter(r => r.user_id === userId && r.status === 'pending' && !r.deleted_at)
        .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
        .map(r => ({ id: r.id, url: r.url, show: r.show ?? null, note: r.note ?? null }));
      return send(res, 200, list);
    }
    if (fn === 'pod_nas_note') {
      if (!['pending', 'needs_review'].includes(body.p_status)) return send(res, 400, { message: 'bad status' });
      const r = db.pod_inbox.get(userId + '|' + body.p_inbox_id);
      if (!r || r.deleted_at || !['pending', 'needs_review'].includes(r.status)) return send(res, 200, false);
      Object.assign(r, { status: body.p_status, note: body.p_note, updated_at: serverNow(), synced_at: serverNow() });
      return send(res, 200, true);
    }
    if (fn === 'pod_nas_store') {
      const ep = body.p_episode || {}, tr = body.p_transcript;
      if (!Array.isArray(tr) || !tr.length) return send(res, 400, { message: 'transcript must be a non-empty array' });
      if (!/^[a-z0-9][a-z0-9-]{2,120}$/.test(ep.id || '')) return send(res, 400, { message: 'check constraint' });
      const ib = db.pod_inbox.get(userId + '|' + body.p_inbox_id);
      if (!ib || ib.deleted_at) return send(res, 200, false);
      const k = userId + '|' + ep.id, now = serverNow(), cur = db.pod_episodes.get(k);
      if (cur) Object.assign(cur, { transcript: tr, transcript_updated_at: now, transcript_source: ep.transcript_source ?? null, description: ep.description ?? cur.description ?? null, synced_at: now });
      else db.pod_episodes.set(k, { user_id: userId, id: ep.id, kind: ep.kind || 'podcast', description: ep.description ?? null, transcript_source: ep.transcript_source ?? null, overview: null, sources: [], show: ep.show ?? null, title: ep.title ?? null, published: ep.published ?? null, listened: null,
        duration_min: ep.duration_min ?? null, theme: null, file_slug: null, links: ep.links || {}, summary: { en: [], ja: [] }, comprehension: [], discussion: [],
        transcript: tr, transcript_updated_at: now, imported_at: null, updated_at: now, synced_at: now, deleted_at: null });
      if (!['pending', 'needs_review'].includes(ib.status)) return send(res, 200, false);
      Object.assign(ib, { status: 'transcribed', episode_id: ep.id, note: null, show: ib.show ?? ep.show ?? null, updated_at: now, synced_at: serverNow() });
      return send(res, 200, true);
    }
    if (fn === 'pod_audio_link') return send(res, 200, JSON.stringify(audioLinks.get(userId + '|' + body.p_episode_id) ?? null));
    return send(res, 404, { message: 'no such function' });
  }
  return send(res, 404, { message: 'not mocked: ' + path });
}

async function handleMock(req, res, url) {
  const what = url.pathname.slice('/__mock/'.length);
  if (what === 'reset') { reset(); return send(res, 200, { ok: true }); }
  if (what === 'mode') { mode = url.searchParams.get('m') || 'normal'; return send(res, 200, { mode }); }
  if (what === 'state') return send(res, 200, Object.fromEntries(Object.keys(KEYS).map(t => [t, [...db[t].values()]])));
  if (what === 'calls') return send(res, 200, calls);
  if (what === 'audio-link' && req.method === 'POST') {
    const { email, episode_id, url: link } = JSON.parse(await readBody(req));
    audioLinks.set(USERS[email].id + '|' + episode_id, link);
    return send(res, 200, { ok: true });
  }
  if (what === 'seed' && req.method === 'POST') {
    // サーバー側（NAS や別の端末）からの書き込みを真似る：本文も書ける
    const { table, rows, email } = JSON.parse(await readBody(req));
    const userId = USERS[email].id;
    for (const r of rows) db[table].set(userId + '|' + KEYS[table](r), Object.assign({}, r, { user_id: userId, synced_at: serverNow() }));
    return send(res, 200, { ok: true });
  }
  return send(res, 404, {});
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);
    if (url.pathname.startsWith('/sb/')) return await handleSb(req, res, url);
    if (url.pathname.startsWith('/__mock/')) return await handleMock(req, res, url);
    let p = normalize(decodeURIComponent(url.pathname)).replace(/^(\.\.[/\\])+/, '');
    if (p.endsWith('/')) p += 'index.html';
    if (/^\/(node_modules|tests|scripts|supabase|nas|\.git)\b/.test(p) || /REQUIREMENTS/.test(p)) return send(res, 404, 'not found');
    const file = join(ROOT, p);
    if (!file.startsWith(ROOT)) return send(res, 403, 'forbidden');
    const data = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  } catch (e) {
    send(res, 404, 'not found');
  }
}).listen(PORT, () => console.log(`podstudy test server: http://localhost:${PORT}/`));
