// スマホ幅：タイトル下の長い説明（テーマ）が折り返され、ページが横に広がらない
import { test, expect } from '@playwright/test';
import { setup, importEpisode, makeEpisode, login, ALICE } from './helpers.mjs';

test('スマホ幅：長いテーマや番組名でもエピソード画面が横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await setup(page);
  await login(page, ALICE);
  const ep = makeEpisode({
    show: 'Good Bad Billionaire — a very long show name that keeps going and going',
    title: 'Daniela Amodei: Anthropic and the price of AI',
    theme: 'AI企業の創業者が安全性と商業的成功をどう両立させようとしているか、そしてその代償は何かを探るエピソード',
  });
  await importEpisode(page, ep);
  await page.goto('/#/episode/' + ep.id + '/summary');
  const theme = page.locator('.ep-head .chip', { hasText: 'AI企業の創業者' });
  await expect(theme).toBeVisible();
  const widths = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, vw: window.innerWidth }));
  expect(widths.doc).toBeLessThanOrEqual(widths.vw);
  const box = await theme.boundingBox();
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  expect(box.height).toBeGreaterThan(30); // 1行に収まらず折り返している
});

test('スマホ幅（375px）：下のタブ6つがすべて画面内に収まる', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await setup(page);
  const tabs = page.locator('.tabbar a');
  await expect(tabs).toHaveCount(6);
  for (const name of ['一覧', 'あとで箱', '動画', '検索・質問', 'クイズ', '取り込み']) {
    const box = await page.locator('.tabbar a', { hasText: name }).boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(375.5);
  }
});
