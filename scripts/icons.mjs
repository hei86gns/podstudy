// アイコン（PNG）を SVG から作る。Playwright の Chromium で描いて保存する。
// 使い方: npm run icons
import { chromium } from '@playwright/test';
import { mkdirSync } from 'node:fs';

// ヘッドホン＋開いた本。マスク用に余白を広めにとる
const svg = `
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14897f"/><stop offset="1" stop-color="#0b5c56"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" fill="url(#g)"/>
  <g fill="none" stroke="#ffffff" stroke-width="26" stroke-linecap="round" stroke-linejoin="round">
    <path d="M136 268v-28a120 120 0 0 1 240 0v28"/>
  </g>
  <rect x="112" y="262" width="58" height="96" rx="26" fill="#fde68a"/>
  <rect x="342" y="262" width="58" height="96" rx="26" fill="#fde68a"/>
  <g fill="#ffffff">
    <path d="M196 300c22-10 44-10 60 4v86c-16-12-38-14-60-4z"/>
    <path d="M316 300c-22-10-44-10-60 4v86c16-12 38-14 60-4z" opacity=".82"/>
  </g>
</svg>`;

mkdirSync('icons', { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage();
for (const size of [180, 192, 512]) {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<html><body style="margin:0">${svg.replace('<svg ', `<svg width="${size}" height="${size}" `)}</body></html>`);
  await page.screenshot({ path: `icons/icon-${size}.png`, omitBackground: false });
  console.log(`icons/icon-${size}.png`);
}
await browser.close();
