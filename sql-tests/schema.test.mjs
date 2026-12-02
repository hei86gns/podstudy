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
  assert.equal(r.rows.length, 5);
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
