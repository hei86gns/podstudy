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
