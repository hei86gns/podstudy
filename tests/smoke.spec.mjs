// オフライン起動と、各ブラウザ・画面サイズでの基本動作
import { test, expect } from '@playwright/test';
import { setup, importEpisode, makeEpisode, login, ALICE, mockState, outboxCount } from './helpers.mjs';

test('基本の流れ：取り込み → 学習 → クイズ → 検索', async ({ page }) => {
  await setup(page);
  await importEpisode(page, makeEpisode());
  await expect(page.getByRole('heading', { name: 'Favors among friends' })).toBeVisible();
  await page.goto('/#/quiz');
  await page.getByRole('button', { name: /問ではじめる/ }).click();
  await page.locator('.choice').first().click();
  await expect(page.locator('.explain')).toBeVisible();
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('favor');
  await expect(page.locator('.result')).toHaveCount(1);
  // 下のタブが画面に収まっている（はみ出しなし）
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
});

test('電波なしで起動し、学習・クイズ・検索・記録ができる → 復帰後に送られる', async ({ page, context, browserName }) => {
  test.skip(browserName === 'webkit', 'Playwright の WebKit は Service Worker のオフライン動作を再現できないため Chromium で確認');
  await setup(page);
  await login(page, ALICE);
  await importEpisode(page, makeEpisode());
  await expect.poll(() => outboxCount(page)).toBe(0);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload(); // Service Worker の管理下で開き直す
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  await context.setOffline(true);
  await page.reload();
  await page.evaluate(() => window.podstudy.ready);
  await expect(page.locator('#sync-pill')).toHaveAttribute('data-state', 'offline');
  await page.goto('/#/list');
  await expect(page.locator('.ep-card')).toHaveCount(1);
  await page.locator('.ep-card').click();
  await expect(page.getByText('オフラインのため再生できません')).toBeVisible();
  await page.getByRole('tab', { name: '語彙' }).click();
  await page.locator('.vocab-card').filter({ hasText: 'pay it forward' }).getByRole('button', { name: '✓ 覚えた' }).click();
  await page.goto('/#/quiz');
  await page.getByRole('button', { name: /問ではじめる/ }).click();
  await page.locator('.choice').first().click();
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('貸し借り');
  await expect(page.locator('.result')).toHaveCount(1);
  expect(await outboxCount(page)).toBeGreaterThan(0);

  await context.setOffline(false);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expect.poll(() => outboxCount(page), { timeout: 10000 }).toBe(0);
  // オフライン中の記録（覚えた・クイズの結果）が、すべてサーバーに届いている
  // （クイズで v3 が出て不正解なら「要復習」に変わるので、値ではなく端末との一致で確かめる）
  const st = await mockState(page);
  const local = await page.evaluate(() => [...window.podstudy.S.progress.values()].map(p => [p.k, p.status, p.correct, p.wrong]).sort());
  const remote = st.pod_progress.map(p => [p.episode_id + '|' + p.vocab_id, p.status, p.correct, p.wrong]).sort();
  expect(remote).toEqual(local);
  expect(local.some(([k]) => k.endsWith('|v3'))).toBe(true);
});
