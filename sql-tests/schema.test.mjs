// supabase/schema.sql を本物の PostgreSQL（PGlite）で実行して確かめる。
// Supabase の auth.uid()・anon/authenticated ロールを最小限まねてから、schema.sql をそのまま流す。
// 実行: npm run test:sql
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { PGlite } from '@electric-sql/pglite';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';
const SCHEMA = readFileSync(new URL('../supabase/schema.sql', import.meta.url), 'utf8');
let db;

// Supabase と同じ形の土台（auth スキーマ・ロール・auth.uid()）
const SUPABASE_STUB = `
  create role anon nologin;
  create role authenticated nologin;
  grant usage on schema public to anon, authenticated;
  create schema auth;
  grant usage on schema auth to anon, authenticated;
  create table auth.users (id uuid primary key);
  insert into auth.users values ('${ALICE}'), ('${BOB}');
  create function auth.uid() returns uuid language sql stable as $$
    select nullif(current_setting('request.jwt.claims', true)::jsonb ->> 'sub', '')::uuid
  $$;
  grant execute on function auth.uid() to anon, authenticated;
`;

/** ログイン中の人として SQL を実行する（Supabase の API と同じく、ロールを切り替えて RLS を効かせる） */
async function as(user, fn) {
  await db.exec('reset role');
  await db.query(`select set_config('request.jwt.claims', $1, false)`, [user ? JSON.stringify({ sub: user, role: 'authenticated' }) : '']);
  await db.exec(`set role ${user ? 'authenticated' : 'anon'}`);
  try { return await fn(); } finally { await db.exec('reset role'); }
}
const push = (user, changes) => as(user, async () => (await db.query('select public.pod_push($1::jsonb) as n', [JSON.stringify(changes)])).rows[0].n);
const pull = (user, since = null) => as(user, async () => (await db.query('select public.pod_pull($1::timestamptz) as d', [since])).rows[0].d);
const t = (offsetSec = 0) => new Date(Date.UTC(2026, 11, 2, 12, 0, 0) + offsetSec * 1000).toISOString();

const episode = (over = {}) => Object.assign({
  id: 'test-show-2026-11-30-favors', show: 'Test Show', title: 'Favors', published: '2026-11-30', listened: '2026-12-01',
  duration_min: 30, theme: 'テーマ', file_slug: 'corner_favors', links: { episode: 'https://example.test/1', audio: null, transcript: null },
  summary: { en: ['a'], ja: ['あ'] }, comprehension: [], discussion: [], imported_at: t(0), updated_at: t(0), deleted_at: null,
}, over);

before(async () => {
  db = new PGlite();
  await db.exec(SUPABASE_STUB);
  await db.exec(SCHEMA);
});

test('schema.sql は2回実行してもエラーにならない', async () => {
  await db.exec(SCHEMA);
});

test('全テーブルで RLS が有効', async () => {
  const r = await db.query(`select relname, relrowsecurity from pg_class where relname like 'pod\\_%' and relkind = 'r' order by relname`);
  assert.equal(r.rows.length, 6);
  for (const row of r.rows) assert.equal(row.relrowsecurity, true, row.relname);
});

test('送信：5種類の表すべてに保存でき、user_id は必ずログイン中の本人になる', async () => {
  const n = await push(ALICE, [
    { table: 'pod_episodes', row: Object.assign(episode(), { user_id: BOB }) }, // 他人の id を名乗っても無視される
    { table: 'pod_vocab', row: { episode_id: 'test-show-2026-11-30-favors', vocab_id: 'v1', term: 'tit-for-tat', meaning_ja: 'しっぺ返し', sort: 0, updated_at: t(0), deleted_at: null } },
    { table: 'pod_progress', row: { episode_id: 'test-show-2026-11-30-favors', vocab_id: 'v1', status: 'review', correct: 1, wrong: 2, last_seen: t(0), updated_at: t(0), deleted_at: null } },
    { table: 'pod_quiz_results', row: { id: 'qz-1', scope: { type: 'all', label: '全エピソード' }, score: 7, total: 10, taken_at: t(0), updated_at: t(0), deleted_at: null } },
    { table: 'pod_inbox', row: { id: 'ib-1', url: 'https://example.test/1', show: null, status: 'pending', note: null, episode_id: null, created_at: t(0), updated_at: t(0), deleted_at: null } },
  ]);
  assert.equal(n, 5);
  const owners = await db.query(`select distinct user_id from pod_episodes union select distinct user_id from pod_vocab`);
  assert.deepEqual(owners.rows.map(r => r.user_id), [ALICE]);
});

test('受信：本人の行だけが返り、user_id は含まれない', async () => {
  const a = await pull(ALICE);
  assert.ok(a.server_time);
  assert.equal(a.pod_episodes.length, 1);
  assert.equal(a.pod_vocab.length, 1);
  assert.equal(a.pod_progress[0].status, 'review');
  assert.equal(a.pod_quiz_results[0].score, 7);
  assert.equal(a.pod_inbox[0].status, 'pending');
  assert.equal(a.pod_episodes[0].user_id, undefined);
  const b = await pull(BOB);
  for (const k of ['pod_episodes', 'pod_vocab', 'pod_progress', 'pod_quiz_results', 'pod_inbox']) assert.deepEqual(b[k], [], k);
});

test('衝突：updated_at が新しい時だけ上書きし、古い・同じ時刻の変更は無視する', async () => {
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ title: 'Older', updated_at: t(-60) }) }]);
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ title: 'Same time', updated_at: t(0) }) }]);
  assert.equal((await pull(ALICE)).pod_episodes[0].title, 'Favors');
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ title: 'Newer', updated_at: t(60) }) }]);
  assert.equal((await pull(ALICE)).pod_episodes[0].title, 'Newer');
});

test('本文：NAS が入れた transcript は、アプリからの送信で消えない', async () => {
  const tr = [{ t: 12.3, text: 'Good friends do not keep score.' }];
  await db.query(`update pod_episodes set transcript = $1::jsonb, transcript_updated_at = now() where id = 'test-show-2026-11-30-favors'`, [JSON.stringify(tr)]);
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ title: 'Re-imported', updated_at: t(120), transcript: null }) }]);
  const ep = (await pull(ALICE)).pod_episodes[0];
  assert.equal(ep.title, 'Re-imported');
  assert.deepEqual(ep.transcript, tr);
});

test('差分の受信：synced_at が指定時刻より後の行だけ返る（削除の印つきも返る）', async () => {
  const first = await pull(ALICE);
  const since = first.server_time;
  assert.equal((await pull(ALICE, since)).pod_episodes.length, 0);
  await push(ALICE, [{ table: 'pod_vocab', row: { episode_id: 'test-show-2026-11-30-favors', vocab_id: 'v1', term: 'tit-for-tat', sort: 0, updated_at: t(300), deleted_at: t(300) } }]);
  const d = await pull(ALICE, since);
  assert.equal(d.pod_vocab.length, 1);
  assert.ok(d.pod_vocab[0].deleted_at);
  assert.equal(d.pod_episodes.length, 0);
});

test('他人のデータ：Bob は Alice の行を読めず、書き換えもできない', async () => {
  // 同じ ID で Bob が送ると、Bob 自身の別の行になる（Alice の行は変わらない）
  await push(BOB, [{ table: 'pod_episodes', row: episode({ title: 'Bob version', updated_at: t(9999) }) }]);
  assert.equal((await pull(ALICE)).pod_episodes[0].title, 'Re-imported');
  assert.equal((await pull(BOB)).pod_episodes[0].title, 'Bob version');
  // テーブルを直接読んでも、本人の行しか見えない（tangocho が直接 SELECT する場合と同じ）
  const seen = await as(BOB, async () => (await db.query('select user_id from pod_episodes')).rows);
  assert.deepEqual(seen.map(r => r.user_id), [BOB]);
  // 直接 UPDATE / DELETE しても Alice の行には効かない
  await as(BOB, () => db.query(`update pod_episodes set title = 'hacked' where user_id = '${ALICE}'`));
  await as(BOB, () => db.query(`delete from pod_episodes where user_id = '${ALICE}'`));
  assert.equal((await pull(ALICE)).pod_episodes[0].title, 'Re-imported');
  // 他人の user_id で直接 INSERT しようとすると拒否される
  await assert.rejects(as(BOB, () => db.query(`insert into pod_inbox (user_id, id, url) values ('${ALICE}', 'evil', 'https://x.test')`)), /row-level security/);
});

test('未ログイン（anon）は読み書きも関数の実行もできない', async () => {
  await assert.rejects(as(null, () => db.query('select * from pod_episodes')), /permission denied/);
  await assert.rejects(as(null, () => db.query(`select public.pod_pull(null)`)), /permission denied/);
  await assert.rejects(as(null, () => db.query(`select public.pod_push('[]'::jsonb)`)), /permission denied/);
});

test('不正な送信は丸ごと失敗し、途中まで保存されない', async () => {
  const before = (await pull(ALICE)).pod_inbox.length;
  await assert.rejects(push(ALICE, [
    { table: 'pod_inbox', row: { id: 'ib-ok', url: 'https://example.test/ok', status: 'pending', updated_at: t(0) } },
    { table: 'no_such_table', row: {} },
  ]), /unknown table/);
  await assert.rejects(push(ALICE, [{ table: 'pod_inbox', row: { id: 'ib-bad', url: 'https://x.test', status: 'weird', updated_at: t(0) } }]), /check constraint/);
  await assert.rejects(push(ALICE, [{ table: 'pod_episodes', row: episode({ id: 'Bad ID!' }) }]), /check constraint/);
  assert.equal((await pull(ALICE)).pod_inbox.length, before);
});

// ---------- 第2段階：NAS の関数 ----------
const rpc = (user, sql, params = []) => as(user, async () => (await db.query(sql, params)).rows[0].r);
const nasList = user => rpc(user, 'select public.pod_nas_list() as r');
const nasNote = (user, id, st, note) => rpc(user, 'select public.pod_nas_note($1, $2, $3) as r', [id, st, note]);
const nasStore = (user, id, ep, tr) => rpc(user, 'select public.pod_nas_store($1, $2::jsonb, $3::jsonb) as r', [id, JSON.stringify(ep), JSON.stringify(tr)]);
const nasEp = (over = {}) => Object.assign({ id: 'bbc-global-news-2026-12-04-five-killed', show: 'Global News Podcast', title: 'Five killed', published: '2026-12-04', duration_min: 30, links: { episode: 'https://podcasts.apple.com/x', audio: 'https://bbc.test/a.mp3' } }, over);
const TR = [{ t: 0, text: 'This is the Global News Podcast.' }, { t: 4.2, text: 'Hello.' }];

test('NAS：未処理のあとで箱だけを古い順に返す（本人の分だけ）', async () => {
  await push(ALICE, [
    { table: 'pod_inbox', row: { id: 'nas-2', url: 'https://podcasts.apple.com/2', status: 'pending', created_at: t(20), updated_at: t(20) } },
    { table: 'pod_inbox', row: { id: 'nas-1', url: 'https://podcasts.apple.com/1', status: 'pending', created_at: t(10), updated_at: t(10) } },
    { table: 'pod_inbox', row: { id: 'nas-done', url: 'https://podcasts.apple.com/3', status: 'imported', created_at: t(5), updated_at: t(5) } },
    { table: 'pod_inbox', row: { id: 'nas-del', url: 'https://podcasts.apple.com/4', status: 'pending', created_at: t(1), updated_at: t(1), deleted_at: t(1) } },
  ]);
  const ids = (await nasList(ALICE)).map(x => x.id);
  assert.deepEqual(ids.filter(i => i.startsWith('nas-')), ['nas-1', 'nas-2']);
  assert.ok(!(await nasList(BOB)).some(x => x.id.startsWith('nas-')));
  await assert.rejects(as(null, () => db.query('select public.pod_nas_list()')), /permission denied/);
});

test('NAS：進み具合のメモを書ける。要確認にもできる。取り込み済み・削除済みには書かない', async () => {
  assert.equal(await nasNote(ALICE, 'nas-1', 'pending', '文字起こし中 40%'), true);
  let r = (await pull(ALICE)).pod_inbox.find(x => x.id === 'nas-1');
  assert.equal(r.note, '文字起こし中 40%');
  assert.equal(r.status, 'pending');
  assert.equal(await nasNote(ALICE, 'nas-done', 'needs_review', 'x'), false);
  assert.equal(await nasNote(ALICE, 'nas-del', 'needs_review', 'x'), false);
  assert.equal(await nasNote(BOB, 'nas-1', 'needs_review', 'x'), false); // 他人の行は動かせない
  await assert.rejects(nasNote(ALICE, 'nas-1', 'imported', 'x'), /bad status/);
  r = (await pull(ALICE)).pod_inbox.find(x => x.id === 'nas-1');
  assert.equal(r.status, 'pending');
});

test('NAS：本文を保存すると、本文だけのエピソード行ができ、あとで箱が「文字起こし済み」になる', async () => {
  const since = (await pull(ALICE)).server_time;
  assert.equal(await nasStore(ALICE, 'nas-1', nasEp(), TR), true);
  const d = await pull(ALICE, since); // 差分の受信で端末に届く
  const ep = d.pod_episodes.find(x => x.id === nasEp().id);
  assert.deepEqual(ep.transcript, TR);
  assert.ok(ep.transcript_updated_at);
  assert.equal(ep.imported_at, null); // 教材はまだ（アプリの一覧には出ない）
  assert.equal(ep.links.audio, 'https://bbc.test/a.mp3');
  const ib = d.pod_inbox.find(x => x.id === 'nas-1');
  assert.equal(ib.status, 'transcribed');
  assert.equal(ib.episode_id, nasEp().id);
  assert.equal(ib.note, null);
  assert.equal(ib.show, 'Global News Podcast');
  assert.ok(!(await nasList(ALICE)).some(x => x.id === 'nas-1'));
});

test('NAS：その後に教材を取り込んでも本文は残り、取り込んだ教材にNASが本文を入れ直しても要約は消えない', async () => {
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ id: nasEp().id, title: 'From Claude', imported_at: t(500), updated_at: new Date(Date.now() + 60000).toISOString() }) }]);
  let ep = (await pull(ALICE)).pod_episodes.find(x => x.id === nasEp().id);
  assert.equal(ep.title, 'From Claude');
  assert.deepEqual(ep.transcript, TR);
  // 同じ回をもう一度あとで箱に入れて NAS が処理した場合
  await push(ALICE, [{ table: 'pod_inbox', row: { id: 'nas-again', url: 'https://podcasts.apple.com/1', status: 'pending', updated_at: t(30) } }]);
  const TR2 = [{ t: 0, text: 'Better transcript.' }];
  assert.equal(await nasStore(ALICE, 'nas-again', nasEp({ title: 'Raw title' }), TR2), true);
  ep = (await pull(ALICE)).pod_episodes.find(x => x.id === nasEp().id);
  assert.equal(ep.title, 'From Claude');
  assert.deepEqual(ep.summary, { en: ['a'], ja: ['あ'] });
  assert.deepEqual(ep.transcript, TR2);
});

test('NAS：処理中に消されたあとで箱・空の本文・他人の行は保存しない', async () => {
  assert.equal(await nasStore(ALICE, 'nas-del', nasEp({ id: 'deleted-one' }), TR), false);
  assert.ok(!(await pull(ALICE)).pod_episodes.some(x => x.id === 'deleted-one'));
  await assert.rejects(nasStore(ALICE, 'nas-2', nasEp({ id: 'empty-one' }), []), /non-empty/);
  assert.equal(await nasStore(BOB, 'nas-2', nasEp({ id: 'bob-try' }), TR), false);
  assert.ok(!(await pull(BOB)).pod_episodes.some(x => x.id === 'bob-try'));
  await assert.rejects(nasStore(ALICE, 'nas-2', nasEp({ id: 'Bad ID!' }), TR), /check constraint/);
  assert.equal((await pull(ALICE)).pod_inbox.find(x => x.id === 'nas-2').status, 'pending'); // 失敗したら何も変わらない
  await assert.rejects(as(null, () => db.query(`select public.pod_nas_store('nas-2', '{}'::jsonb, '[]'::jsonb)`)), /permission denied/);
});

// ---------- 2026-12-12：教材を先に作った回（TED など）にも NAS が本文を入れる ----------
test('NAS：取り込み済みで本文がない回も対象になり、Claude が付けたIDの回に本文と音声URLが入る', async () => {
  const id = 'ted-talks-daily-2026-11-01-a-favor';
  await push(ALICE, [
    { table: 'pod_episodes', row: episode({ id, title: 'A favor', links: { episode: 'https://podcasts.apple.com/ted', audio: null }, imported_at: t(100), updated_at: t(100) }) },
    { table: 'pod_inbox', row: { id: 'ted-1', url: 'https://podcasts.apple.com/ted', status: 'imported', episode_id: id, created_at: t(2), updated_at: t(100) } },
    { table: 'pod_inbox', row: { id: 'ted-gone', url: 'https://podcasts.apple.com/ted2', status: 'imported', episode_id: 'no-such-episode', created_at: t(3), updated_at: t(100) } },
  ]);
  let items = await nasList(ALICE);
  assert.ok(items.some(x => x.id === 'ted-1' && x.episode_id === id));
  assert.ok(!items.some(x => x.id === 'ted-gone'));       // エピソードがない
  assert.ok(!(await nasList(BOB)).some(x => x.id === 'ted-1'));
  // 進み具合のメモは書けるが、状態は「取り込み済み」のまま
  assert.equal(await nasNote(ALICE, 'ted-1', 'pending', '文字起こし中 20%'), true);
  let ib = (await pull(ALICE)).pod_inbox.find(x => x.id === 'ted-1');
  assert.equal(ib.status, 'imported');
  assert.ok((await nasList(ALICE)).some(x => x.id === 'ted-1'));
  // NAS が計算したIDは違っても、結び付いた回に入る
  assert.equal(await nasStore(ALICE, 'ted-1', nasEp({ id: 'ted-different-id', title: 'Raw', links: { audio: 'https://ted.test/a.mp3' } }), TR), true);
  const d = await pull(ALICE);
  const ep = d.pod_episodes.find(x => x.id === id);
  assert.deepEqual(ep.transcript, TR);
  assert.equal(ep.title, 'A favor');
  assert.equal(ep.links.audio, 'https://ted.test/a.mp3');
  assert.equal(ep.links.episode, 'https://podcasts.apple.com/ted');
  assert.ok(new Date(ep.updated_at) > new Date(t(100)));  // 音声URLが端末に届くよう更新時刻を進める
  assert.ok(!d.pod_episodes.some(x => x.id === 'ted-different-id'));
  ib = d.pod_inbox.find(x => x.id === 'ted-1');
  assert.equal(ib.status, 'imported');
  assert.equal(ib.note, null);
  assert.ok(!(await nasList(ALICE)).some(x => x.id === 'ted-1')); // 本文が入ったので対象外
});

test('NAS：本文だけ後から入れる回が失敗したら「本文：」のメモを付け、くり返さない', async () => {
  const id = 'ted-talks-daily-2026-11-02-broken';
  await push(ALICE, [
    { table: 'pod_episodes', row: episode({ id, imported_at: t(100), updated_at: t(100) }) },
    { table: 'pod_inbox', row: { id: 'ted-2', url: 'https://podcasts.apple.com/ted3', status: 'imported', episode_id: id, created_at: t(4), updated_at: t(100) } },
  ]);
  assert.equal(await nasNote(ALICE, 'ted-2', 'needs_review', '音声が見つかりません'), true);
  const ib = (await pull(ALICE)).pod_inbox.find(x => x.id === 'ted-2');
  assert.equal(ib.status, 'imported');
  assert.equal(ib.note, '本文：音声が見つかりません');
  assert.ok(!(await nasList(ALICE)).some(x => x.id === 'ted-2'));
});

test('広告なし版：リンクの取り直し対象・保存・アプリへの受け渡し（期限と本人の分だけ）', async () => {
  const id = 'bbc-show-2026-12-01-ads';
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ id, links: { audio: 'https://open.live.bbc.co.uk/x.mp3' }, imported_at: t(100), updated_at: t(100) }) }]);
  const targets = () => rpc(ALICE, 'select public.pod_nas_audio_targets() as r');
  const setLink = (user, url, hours) => rpc(user, `select public.pod_nas_set_audio_link($1, $2, now() + $3::float8 * interval '1 hour') as r`, [id, url, hours]);
  const link = user => rpc(user, 'select public.pod_audio_link($1) as r', [id]);
  assert.ok((await targets()).some(x => x.id === id && x.audio === 'https://open.live.bbc.co.uk/x.mp3'));
  await assert.rejects(setLink(ALICE, 'http://clean.test/a.mp3', 6), /https/);
  assert.equal(await setLink(ALICE, 'https://clean.test/a.mp3', 6), true);
  assert.ok(!(await targets()).some(x => x.id === id));            // 6時間もつので取り直さない
  assert.equal(await link(ALICE), 'https://clean.test/a.mp3');
  assert.equal(await link(BOB), null);                             // 他人には見えない
  await setLink(ALICE, 'https://clean.test/b.mp3', 2);
  assert.ok((await targets()).some(x => x.id === id));             // あと3時間を切ったら取り直す
  assert.equal(await link(ALICE), 'https://clean.test/b.mp3');
  await setLink(ALICE, 'https://clean.test/c.mp3', 0.5);
  assert.equal(await link(ALICE), null);                           // あと1時間を切ったリンクはアプリに渡さない
  await setLink(ALICE, null, 24);
  assert.equal(await link(ALICE), null);                           // 広告なし版がない回
  const r = await as(BOB, async () => (await db.query('select * from public.pod_audio_links')).rows);
  assert.equal(r.length, 0);
});

test('広告なし版：本文の作り直し。どの音声から作ったかを記録し、作り直した本文は端末に届く', async () => {
  const id = 'bbc-show-2026-12-02-retext';
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ id, links: { audio: 'https://open.live.bbc.co.uk/y.mp3' }, imported_at: t(100), updated_at: t(100) }) }]);
  await push(ALICE, [{ table: 'pod_inbox', row: { id: 'nas-re', url: 'https://podcasts.apple.com/re', status: 'imported', episode_id: id, created_at: t(5), updated_at: t(100) } }]);
  assert.equal(await nasStore(ALICE, 'nas-re', nasEp({ id }), TR), true);   // 以前の NAS（どの音声か記録なし）
  await new Promise(r => setTimeout(r, 5));
  const list = user => rpc(user, 'select public.pod_nas_retext_list() as r');
  const retext = (tr, src) => rpc(ALICE, 'select public.pod_nas_retext($1, $2::jsonb, $3) as r', [id, tr && JSON.stringify(tr), src]);
  assert.ok((await list(ALICE)).some(x => x.id === id));
  assert.ok(!(await list(BOB)).some(x => x.id === id));
  await assert.rejects(retext(null, 'bad'), /bad source/);
  const before = (await pull(ALICE)).pod_episodes.find(x => x.id === id);
  const NEW = [{ t: 0, text: 'Clean start.' }];
  assert.equal(await retext(NEW, 'clean'), true);
  const after = (await pull(ALICE)).pod_episodes.find(x => x.id === id);
  assert.deepEqual(after.transcript, NEW);
  assert.equal(after.transcript_source, 'clean');
  assert.ok(new Date(after.transcript_updated_at) > new Date(before.transcript_updated_at));
  assert.ok(!(await list(ALICE)).some(x => x.id === id));          // もう対象ではない
  assert.equal(await retext(TR, 'clean'), false);                  // 2回目は書かない
  // 広告なし版がない回は「配信どおり」と記録するだけで、本文は変えない
  const id2 = 'ted-show-2026-12-02-keep';
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ id: id2, links: { audio: 'https://acast.test/z.mp3' }, imported_at: t(100), updated_at: t(100) }) }]);
  await push(ALICE, [{ table: 'pod_inbox', row: { id: 'nas-keep', url: 'https://podcasts.apple.com/keep', status: 'imported', episode_id: id2, created_at: t(6), updated_at: t(100) } }]);
  assert.equal(await nasStore(ALICE, 'nas-keep', nasEp({ id: id2 }), TR), true);
  assert.equal(await rpc(ALICE, 'select public.pod_nas_retext($1, null, $2) as r', [id2, 'original']), true);
  const kept = (await pull(ALICE)).pod_episodes.find(x => x.id === id2);
  assert.deepEqual(kept.transcript, TR);
  assert.equal(kept.transcript_source, 'original');
});

test('広告なし版：NAS が最初から広告なし版で作った本文は、作り直しの対象にならない', async () => {
  const id = 'bbc-show-2026-12-03-fresh';
  await push(ALICE, [{ table: 'pod_inbox', row: { id: 'nas-fresh', url: 'https://podcasts.apple.com/fresh', status: 'pending', created_at: t(7), updated_at: t(7) } }]);
  assert.equal(await nasStore(ALICE, 'nas-fresh', nasEp({ id, transcript_source: 'clean', links: { audio: 'https://open.live.bbc.co.uk/f.mp3' } }), TR), true);
  const ep = (await pull(ALICE)).pod_episodes.find(x => x.id === id);
  assert.equal(ep.transcript_source, 'clean');
  assert.ok(!(await rpc(ALICE, 'select public.pod_nas_retext_list() as r')).some(x => x.id === id));
});

test('YouTube：NAS が動画を保存すると kind=video・説明欄が入り、広告なし版の処理の対象にならない', async () => {
  const id = 'yt-6451773155746f4a5a5745';
  await push(ALICE, [{ table: 'pod_inbox', row: { id: 'nas-yt', url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', status: 'pending', created_at: t(8), updated_at: t(8) } }]);
  const v = nasEp({ id, kind: 'video', show: 'Some Channel', description: 'Sources: https://example.test/paper', transcript_source: 'yt_auto',
                    links: { episode: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', audio: null } });
  assert.equal(await nasStore(ALICE, 'nas-yt', v, TR), true);
  let ep = (await pull(ALICE)).pod_episodes.find(x => x.id === id);
  assert.equal(ep.kind, 'video');
  assert.equal(ep.description, 'Sources: https://example.test/paper');
  assert.deepEqual(ep.sources, []);
  assert.ok(!(await rpc(ALICE, 'select public.pod_nas_retext_list() as r')).some(x => x.id === id));
  assert.ok(!(await rpc(ALICE, 'select public.pod_nas_audio_targets() as r')).some(x => x.id === id));
  // 要約を取り込む（アプリの送信）。説明欄はアプリからは書けないので残る
  const src = [{ label: 'Paper', url: 'https://example.test/paper', note: '元の研究', from: 'description' }];
  await push(ALICE, [{ table: 'pod_episodes', row: episode({ id, kind: 'video', overview: '内容', sources: src, description: 'overwritten?',
                                                             imported_at: t(600), updated_at: new Date(Date.now() + 60000).toISOString() }) }]);
  ep = (await pull(ALICE)).pod_episodes.find(x => x.id === id);
  assert.equal(ep.kind, 'video');
  assert.equal(ep.overview, '内容');
  assert.deepEqual(ep.sources, src);
  assert.equal(ep.description, 'Sources: https://example.test/paper');
  assert.deepEqual(ep.transcript, TR);
});

test('YouTube：kind は podcast / video だけ。今までの回は podcast のまま', async () => {
  assert.equal((await pull(ALICE)).pod_episodes.find(x => x.id === 'test-show-2026-11-30-favors').kind, 'podcast');
  await assert.rejects(push(ALICE, [{ table: 'pod_episodes', row: episode({ id: 'bad-kind', kind: 'movie' }) }]), /check constraint/);
});
