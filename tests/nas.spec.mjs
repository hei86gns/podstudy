// 第2段階：NAS の文字起こし → アプリで教材化、の流れ
// NAS の代わりに、NAS と同じ関数（pod_nas_list / pod_nas_note / pod_nas_store）をテストから呼ぶ。
import { test, expect } from '@playwright/test';
import { setup, login, ALICE, makeEpisode, mockState, syncNow, outboxCount } from './helpers.mjs';

const APPLE = 'https://podcasts.apple.com/jp/podcast/test-episode/id111?i=222';
const EP_ID = 'test-news-2026-12-04-test-episode';
const TR = [{ t: 0, text: 'This is the Test News podcast.' }, { t: 65.2, text: 'Good friends do not keep score.' }];

/** NAS と同じく、本人のアカウントでログインして関数を呼ぶ */
async function nas(page, fn, args) {
  const tok = await (await page.request.post('/sb/auth/v1/token?grant_type=password', { data: { email: ALICE.email, password: ALICE.password } })).json();
  const r = await page.request.post('/sb/rest/v1/rpc/' + fn, { data: args, headers: { Authorization: 'Bearer ' + tok.access_token } });
  return r.json();
}

test.beforeEach(async ({ page }) => { await setup(page); });

test('NAS：あとで箱 → 文字起こし中の表示 → 文字起こし済み → 本文と回の情報つきでClaudeへ → 取り込むと本文が付く', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page, ALICE);
  await page.goto('/#/inbox');
  await page.evaluate(u => navigator.clipboard.writeText(u), APPLE);
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.locator('.chip', { hasText: '未処理' })).toBeVisible();
  await expect.poll(() => outboxCount(page)).toBe(0);

  // NAS が未処理として受け取る
  const list = await nas(page, 'pod_nas_list', {});
  expect(list.map(x => x.url)).toEqual([APPLE]);
  const inboxId = list[0].id;

  // 進み具合が見える
  expect(await nas(page, 'pod_nas_note', { p_inbox_id: inboxId, p_status: 'pending', p_note: '文字起こし中 40%' })).toBe(true);
  await syncNow(page);
  await expect(page.getByText('文字起こし中 40%')).toBeVisible();

  // 文字起こしが終わる
  const ep = { id: EP_ID, show: 'Test News', title: 'Test episode', published: '2026-12-04', duration_min: 28, links: { episode: APPLE, audio: 'https://audio.example.test/n.mp3' } };
  expect(await nas(page, 'pod_nas_store', { p_inbox_id: inboxId, p_episode: ep, p_transcript: TR })).toBe(true);
  expect(await nas(page, 'pod_nas_list', {})).toEqual([]);
  await syncNow(page);
  await expect(page.locator('.chip', { hasText: '文字起こし済み' })).toBeVisible();
  await expect(page.getByText('文字起こし中 40%')).toHaveCount(0);

  // 教材がまだない回は、一覧には出ない
  await page.goto('/#/list');
  await expect(page.locator('.ep-card')).toHaveCount(0);

  // Claude に渡す指示文：本文・決まったID・番組名などが入り、「書き起こしを探す」指示は入らない
  await page.goto('/#/inbox');
  await page.getByRole('button', { name: 'Claudeで教材を作る' }).click();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('Good friends do not keep score.');
  expect(clip).toContain(`"id" は必ず "${EP_ID}"`);
  expect(clip).toContain('番組（show）：Test News');
  expect(clip).toContain('公開日（published）：2026-12-04');
  expect(clip).toContain('音声（links.audio）：https://audio.example.test/n.mp3');
  expect(clip).not.toContain('書き起こしの読み方');

  // Claude の教材を取り込む → 一覧に出て、NAS の本文が付いている
  const material = makeEpisode({ id: EP_ID, show: 'Test News', title: 'Test episode', inbox_id: inboxId, links: { episode: APPLE, audio: null, transcript: null } });
  await page.evaluate(t => navigator.clipboard.writeText(t), '```json\n' + JSON.stringify(material) + '\n```');
  await page.getByRole('button', { name: '📋 取り込む' }).first().click();
  await page.getByRole('button', { name: /取り込む$/ }).last().click();
  await expect.poll(() => new URL(page.url()).hash).toBe('#/episode/' + EP_ID);
  await page.getByRole('tab', { name: '本文' }).click();
  await expect(page.locator('.transcript')).toContainText('Good friends do not keep score.');
  await expect(page.getByRole('button', { name: '1:05から再生' })).toBeVisible();
  // 音声のURLは NAS が見つけたものが残る
  expect(await page.evaluate(id => window.podstudy.S.episodes.get(id).links.audio, EP_ID)).toBe('https://audio.example.test/n.mp3');

  await expect.poll(() => outboxCount(page)).toBe(0);
  const st = await mockState(page);
  expect(st.pod_inbox[0].status).toBe('imported');
  expect(st.pod_episodes[0].transcript).toEqual(TR); // 取り込みで本文は消えない
  expect(st.pod_episodes[0].imported_at).toBeTruthy();
});

test('NAS：要確認になった回は理由を表示する', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await login(page, ALICE);
  await page.goto('/#/inbox');
  await page.evaluate(() => navigator.clipboard.writeText('https://podcasts.apple.com/jp/podcast/global-news-podcast/id135067274'));
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.locator('.chip', { hasText: '未処理' })).toBeVisible();
  await expect.poll(() => outboxCount(page)).toBe(0);
  const [item] = await nas(page, 'pod_nas_list', {});
  await nas(page, 'pod_nas_note', { p_inbox_id: item.id, p_status: 'needs_review', p_note: 'Apple Podcasts の「エピソード」のリンクではありません' });
  await syncNow(page);
  await expect(page.locator('.chip', { hasText: '要確認' })).toBeVisible();
  await expect(page.getByText('理由：Apple Podcasts の「エピソード」のリンクではありません')).toBeVisible();
});

test('あとで箱：Podcasts アプリの「リンクをコピー」（文字ではなくリンクの種類）でも追加できる', async ({ page }) => {
  await page.goto('/#/inbox');
  // Podcasts アプリと同じく、クリップボードに「リンク」だけが入っていて「文字」は空
  await page.evaluate(u => {
    const blob = new Blob([u + '\r\n'], { type: 'text/uri-list' });
    navigator.clipboard.read = async () => [{ types: ['text/uri-list'], getType: async () => blob }];
    navigator.clipboard.readText = async () => '';
  }, APPLE);
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.locator('.chip', { hasText: '未処理' })).toBeVisible();
  await expect(page.getByRole('link', { name: APPLE })).toBeVisible();
});
