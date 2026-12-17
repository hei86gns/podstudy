// 本文を音声と一緒に読む：プレーヤーが上に残る・今の行を追いかける・上へ／今の場所へ
import { test, expect } from '@playwright/test';
import { setup, importEpisode, makeEpisode, login, ALICE, mockState, mockSeed, syncNow, outboxCount } from './helpers.mjs';

test.use({ serviceWorkers: 'block' }); // 音声の取得をテストで差し替えるため

const EP_ID = 'test-show-2026-11-30-favors';
const SECONDS = 120;

/** 無音の WAV（8kHz・8bit・モノラル） */
function silentWav(sec) {
  const rate = 8000, n = rate * sec, b = Buffer.alloc(44 + n, 128);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24);
  b.writeUInt32LE(rate, 28); b.writeUInt16LE(1, 32); b.writeUInt16LE(8, 34); b.write('data', 36); b.writeUInt32LE(n, 40);
  return b;
}

test.beforeEach(async ({ page }) => {
  const wav = silentWav(SECONDS);
  await page.route('https://audio.example.test/**', route => route.fulfill({ status: 200, contentType: 'audio/wav', body: wav }));
  await setup(page);
});

test('本文：プレーヤーが上に残り、今の行を追いかけ、指で動かすと止まって「今の場所へ」で戻る', async ({ page }) => {
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const row = Object.assign({}, (await mockState(page)).pod_episodes[0]);
  delete row.user_id; delete row.synced_at;
  const tr = Array.from({ length: SECONDS }, (_, i) => ({ t: i, text: `Line ${i}: friends talk about favors and how they keep score over many years.` }));
  await mockSeed(page, 'pod_episodes', [Object.assign({}, row, { transcript: tr, transcript_updated_at: new Date().toISOString() })]);
  await syncNow(page);
  await page.goto('/#/episode/' + EP_ID + '/transcript');
  await expect(page.locator('.seg-line')).toHaveCount(SECONDS);

  // 長い本文の途中から再生 → その行が光り、画面の中に見えている
  await page.getByRole('button', { name: '1:30から再生' }).click();
  const now = page.locator('.seg-line.now');
  await expect(now).toContainText(/Line (9\d|1\d\d):/);
  await expect(now).toBeInViewport();

  // プレーヤーは画面の上に残っている
  const dock = page.locator('.ep-dock');
  await expect(dock).toBeInViewport();
  expect((await dock.boundingBox()).y).toBeLessThan(120);
  await expect(page.getByRole('button', { name: '一時停止' })).toBeInViewport();

  // 指で上に動かす → 自動スクロールが止まり「今の場所へ」が出る
  await page.mouse.move(200, 500);
  await page.mouse.wheel(0, -5000);
  await expect(page.getByRole('button', { name: '▶ 今の場所へ' })).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(now).not.toBeInViewport(); // 勝手に戻らない

  // 「今の場所へ」で戻る
  await page.getByRole('button', { name: '▶ 今の場所へ' }).click();
  await expect(page.locator('.seg-line.now')).toBeInViewport();
  await expect(page.getByRole('button', { name: '▶ 今の場所へ' })).toBeHidden();

  // 「上へ」でいちばん上に戻る
  await page.getByRole('button', { name: 'いちばん上へ' }).click();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await expect(page.locator('.ep-head h2')).toBeInViewport();
});

test('本文：広告などでずれたら「今ここ」で行をタップして合わせ、元に戻せる', async ({ page }) => {
  // 途中へ飛べるように、範囲指定の取得に答える音声にする
  const wav = silentWav(SECONDS);
  await page.route('https://audio.example.test/**', route => {
    const m = /bytes=(\d+)-(\d*)/.exec(route.request().headers()['range'] || '');
    if (!m) return route.fulfill({ status: 200, contentType: 'audio/wav', headers: { 'accept-ranges': 'bytes' }, body: wav });
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : wav.length - 1;
    return route.fulfill({ status: 206, contentType: 'audio/wav', body: wav.subarray(a, b + 1),
      headers: { 'accept-ranges': 'bytes', 'content-range': `bytes ${a}-${b}/${wav.length}` } });
  });
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  const row = Object.assign({}, (await mockState(page)).pod_episodes[0]);
  delete row.user_id; delete row.synced_at;
  const tr = Array.from({ length: SECONDS }, (_, i) => ({ t: i, text: `Line ${i}: friends talk about favors and how they keep score over many years.` }));
  await mockSeed(page, 'pod_episodes', [Object.assign({}, row, { transcript: tr, transcript_updated_at: new Date().toISOString() })]);
  await syncNow(page);
  await page.goto('/#/episode/' + EP_ID + '/transcript');

  // 再生前は「今ここ」は出ない
  await expect(page.getByRole('button', { name: '🎯 今ここ' })).toBeHidden();
  await page.getByRole('button', { name: '1:30から再生' }).click();
  await expect.poll(() => page.evaluate(() => podstudy.audio.currentTime)).toBeGreaterThan(90);
  await expect(page.locator('.seg-line.now')).toContainText(/Line 9\d:/);

  // 「今ここ」→ 今聞こえている行（Line 60）をタップ → その行が光る
  await page.getByRole('button', { name: '🎯 今ここ' }).click();
  await expect(page.locator('.transcript.aligning')).toBeVisible();
  await page.locator('.seg-line', { hasText: 'Line 60:' }).locator('div').click();
  await expect(page.locator('.transcript.aligning')).toHaveCount(0);
  await expect(page.locator('.seg-line.now')).toContainText(/Line 6[0-3]:/);
  await expect(page.locator('.seg-line.now')).toBeInViewport();
  await expect(page.getByText(/音声に合わせて表示中（音声が(29|30|31)秒遅れ）/)).toBeVisible();

  // 時刻ボタンも、ずれを足した位置から再生する（本文 1:10 → 音声 約1:40）
  await page.getByRole('button', { name: '1:10から再生' }).click();
  await expect.poll(() => page.evaluate(() => Math.round(podstudy.audio.currentTime))).toBeGreaterThanOrEqual(99);
  await expect(page.locator('.seg-line.now')).toContainText(/Line 7[0-3]:/);

  // 元に戻す → 時刻どおりの表示に戻る（音声は約1:40なので Line 10x）
  await page.getByRole('button', { name: '元に戻す' }).click();
  await expect(page.getByText(/音声に合わせて表示中/)).toBeHidden();
  await expect(page.locator('.seg-line.now')).toContainText(/Line 1\d\d:/);
});

test('設定で文字サイズを変えられ、次に開いても残る。特大でも横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await setup(page);
  await importEpisode(page, makeEpisode());
  const id = makeEpisode().id;
  const size = () => page.evaluate(() => parseFloat(getComputedStyle(document.body).fontSize));
  expect(await size()).toBe(16);
  await page.locator('#settings-btn').click();
  const group = page.getByRole('group', { name: '文字サイズ' });
  await expect(group.getByRole('button', { name: '標準' })).toHaveAttribute('aria-pressed', 'true');
  await group.getByRole('button', { name: '特大' }).click();
  await expect(group.getByRole('button', { name: '特大' })).toHaveAttribute('aria-pressed', 'true');
  await expect(group.getByRole('button', { name: '標準' })).toHaveAttribute('aria-pressed', 'false');
  expect(await size()).toBeCloseTo(22.4, 1);
  await page.reload();
  await page.evaluate(() => window.podstudy.ready);
  expect(await size()).toBeCloseTo(22.4, 1);
  for (const hash of ['#/list', '#/inbox', '#/search', '#/quiz', '#/import', ...['summary', 'vocab', 'transcript', 'comp', 'discussion', 'more'].map(t => `#/episode/${id}/${t}`)]) {
    await page.goto('/' + hash);
    await page.waitForTimeout(80);
    const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(over, hash).toBeLessThanOrEqual(0);
  }
});
