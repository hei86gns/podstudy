// 同期とデータ保護（いちばん大事なテスト）
// tangocho の supaLoad() で起きたデータ消失と同じ事故が起きないことを確かめる。
import { test, expect } from '@playwright/test';
import { setup, importEpisode, makeEpisode, login, ALICE, BOB, mockMode, mockState, mockSeed, syncNow, localSnapshot, outboxCount } from './helpers.mjs';

const EP_ID = 'test-show-2026-11-30-favors';

test.beforeEach(async ({ page }) => { await setup(page); });

test('ログインすると端末の変更が送られ、本人の行として保存される（本文は送らない）', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  expect(await outboxCount(page)).toBeGreaterThan(0);
  await login(page, ALICE);
  await expect.poll(() => outboxCount(page)).toBe(0);
  const st = await mockState(page);
  expect(st.pod_episodes).toHaveLength(1);
  expect(st.pod_episodes[0].user_id).toBe('11111111-1111-4111-8111-111111111111');
  expect(st.pod_vocab).toHaveLength(6);
  const calls = await (await page.request.get('/__mock/calls')).json();
  for (const c of calls.filter(c => c.fn === 'pod_push')) {
    for (const ch of c.body.p_changes) { expect(ch.row).not.toHaveProperty('transcript'); expect(ch.row).not.toHaveProperty('k'); }
  }
  await expect(page.locator('#sync-pill')).toHaveAttribute('data-state', 'ok');
});

for (const m of ['empty', 'null', 'garbage', 'missing', 'error500', 'hang', 'pushfail']) {
  test(`サーバーが「${m}」でも端末のデータは消えない`, async ({ page }) => {
    await importEpisode(page, makeEpisode());
    await page.getByRole('tab', { name: '語彙' }).click();
    await page.locator('.vocab-card').filter({ hasText: 'keep score' }).getByRole('button', { name: '↻ 要復習' }).click();
    await page.goto('/#/inbox');
    await page.getByText('手で入力する').click();
    await page.getByLabel('エピソードのリンク').fill('https://podcasts.example.test/ep/9');
    await page.getByRole('button', { name: '追加', exact: true }).click();
    await login(page, ALICE);
    await expect.poll(() => outboxCount(page)).toBe(0);
    const before = await localSnapshot(page);
    await page.evaluate(() => window.podstudy.syncNow()); // 正常な同期のあと
    // サーバーをおかしくして、もう一度同期
    await mockMode(page, m);
    await syncNow(page);
    expect(await localSnapshot(page)).toEqual(before);
    // 再起動しても残っている
    await page.reload();
    await page.evaluate(() => window.podstudy.ready);
    await syncNow(page);
    expect(await localSnapshot(page)).toEqual(before);
    if (m !== 'empty' && m !== 'normal') await expect(page.locator('#sync-pill')).toHaveAttribute('data-state', /error|ok/);
    await page.goto('/#/list');
    await expect(page.locator('.ep-card')).toHaveCount(1);
  });
}

test('送信に失敗した変更はキューに残り、次の同期で送られる', async ({ page }) => {
  await login(page, ALICE);
  await mockMode(page, 'pushfail');
  await importEpisode(page, makeEpisode());
  await syncNow(page);
  expect(await outboxCount(page)).toBeGreaterThan(0);
  expect((await mockState(page)).pod_episodes).toHaveLength(0);
  await page.reload(); // 閉じても残る
  await page.evaluate(() => window.podstudy.ready);
  expect(await outboxCount(page)).toBeGreaterThan(0);
  await mockMode(page, 'normal');
  await syncNow(page);
  expect(await outboxCount(page)).toBe(0);
  expect((await mockState(page)).pod_episodes).toHaveLength(1);
});

test('衝突：updated_at が新しい方を採用する（受信・送信の両方向）', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const local = await page.evaluate(id => window.podstudy.S.episodes.get(id), EP_ID);
  // 別の端末が「新しい」変更をした → 受け取って採用
  const newer = new Date(Date.parse(local.updated_at) + 60_000).toISOString();
  await mockSeed(page, 'pod_episodes', [Object.assign({}, local, { k: undefined, title: 'Edited on iPad', updated_at: newer })]);
  await syncNow(page);
  expect(await page.evaluate(id => window.podstudy.S.episodes.get(id).title, EP_ID)).toBe('Edited on iPad');
  // 別の端末から「古い」変更が届いた → 採用しない
  const older = new Date(Date.parse(local.updated_at) - 60_000).toISOString();
  await mockSeed(page, 'pod_episodes', [Object.assign({}, local, { k: undefined, title: 'Stale', updated_at: older })]);
  await syncNow(page);
  expect(await page.evaluate(id => window.podstudy.S.episodes.get(id).title, EP_ID)).toBe('Edited on iPad');
});

test('遅れて届いた変更も取りこぼさない（オフライン端末が後から送ったケース）', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  await syncNow(page);
  // 別端末がオフライン中に「1時間前」に作った変更を、今になって送ってきた
  const p = { episode_id: EP_ID, vocab_id: 'v3', status: 'learned', correct: 2, wrong: 0, last_seen: null, updated_at: new Date(Date.now() - 3600_000).toISOString(), deleted_at: null };
  await mockSeed(page, 'pod_progress', [p]);
  await syncNow(page);
  expect(await page.evaluate(id => window.podstudy.S.progress.get(id + '|v3')?.status, EP_ID)).toBe('learned');
});

test('NAS の本文：受信して表示し、教材の再取り込みや空の本文で消えない', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const st = await mockState(page);
  const row = Object.assign({}, st.pod_episodes[0]);
  delete row.user_id; delete row.synced_at;
  // NAS が本文を入れた（updated_at は変えず transcript だけ）
  await mockSeed(page, 'pod_episodes', [Object.assign({}, row, { transcript: [{ t: 12.5, text: 'Good friends do not keep score, she said.' }], transcript_updated_at: new Date().toISOString() })]);
  await syncNow(page);
  await page.goto('/#/episode/' + EP_ID + '/transcript');
  await expect(page.locator('.transcript')).toContainText('Good friends do not keep score');
  await expect(page.locator('.transcript mark', { hasText: 'keep score' })).toBeVisible(); // 語彙をハイライト
  await expect(page.getByRole('button', { name: '0:12から再生' })).toBeVisible();
  // 同じ ID を再取り込み → 本文は残る
  await importEpisode(page, makeEpisode({ title: 'Re-imported' }));
  await page.goto('/#/episode/' + EP_ID + '/transcript');
  await expect(page.locator('.transcript')).toContainText('Good friends do not keep score');
  await expect.poll(() => outboxCount(page)).toBe(0);
  // サーバー側の本文も消えていない（送信では本文を上書きしない）
  expect((await mockState(page)).pod_episodes[0].transcript).toEqual([{ t: 12.5, text: 'Good friends do not keep score, she said.' }]);
  // サーバーから本文なし（null）の新しい行が来ても、端末の本文は残す
  const r2 = (await mockState(page)).pod_episodes[0];
  await mockSeed(page, 'pod_episodes', [Object.assign({}, r2, { user_id: undefined, transcript: null, title: 'Newer without transcript', updated_at: new Date(Date.now() + 60_000).toISOString() })]);
  await syncNow(page);
  const local = await page.evaluate(id => window.podstudy.S.episodes.get(id), EP_ID);
  expect(local.title).toBe('Newer without transcript');
  expect(local.transcript).toEqual([{ t: 12.5, text: 'Good friends do not keep score, she said.' }]);
});

test('削除の印が来た時だけ消す（他の端末での削除）', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const v = (await mockState(page)).pod_vocab.find(x => x.vocab_id === 'v1');
  await mockSeed(page, 'pod_vocab', [Object.assign({}, v, { user_id: undefined, deleted_at: new Date().toISOString(), updated_at: new Date(Date.now() + 1000).toISOString() })]);
  await syncNow(page);
  await page.goto('/#/episode/' + EP_ID + '/vocab');
  await expect(page.locator('.vocab-card')).toHaveCount(5);
});

test('別の端末のデータを新しい端末で受け取れる（初回の同期）', async ({ page, browser }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const ctx2 = await browser.newContext();
  const page2 = await ctx2.newPage();
  await setup(page2, { reset: false });
  await login(page2, ALICE);
  await page2.goto('/#/list');
  await expect(page2.locator('.ep-card')).toHaveCount(1);
  await ctx2.close();
});

test('別のアカウントでログインしたら同期を止め、前の人のデータを送らない', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  await page.getByRole('button', { name: '設定' }).click();
  await page.getByRole('button', { name: 'ログアウト' }).click();
  await page.getByRole('dialog').last().getByRole('button', { name: 'ログアウト' }).click();
  await page.getByRole('button', { name: '閉じる' }).click();
  // ログアウト中に変更（キューに入る）
  await page.goto('/#/episode/' + EP_ID + '/vocab');
  await page.locator('.vocab-card').first().getByRole('button', { name: '✓ 覚えた' }).click();
  await login(page, BOB);
  await syncNow(page);
  await expect(page.locator('#sync-pill')).toHaveAttribute('data-state', 'blocked');
  const st = await mockState(page);
  expect([...st.pod_episodes, ...st.pod_vocab, ...st.pod_progress].some(r => r.user_id === '22222222-2222-4222-8222-222222222222')).toBe(false);
  // 端末のデータは残っている
  await page.goto('/#/list');
  await expect(page.locator('.ep-card')).toHaveCount(1);
});

test('ログインしなくても全部の機能が端末だけで使える', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await page.goto('/#/quiz');
  await expect(page.getByRole('button', { name: /問ではじめる/ })).toBeEnabled();
  await expect(page.locator('#sync-pill')).toHaveAttribute('data-state', 'none');
  const calls = await (await page.request.get('/__mock/calls')).json();
  expect(calls).toHaveLength(0);
});
