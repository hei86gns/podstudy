// テスト共通の道具と、架空の教材データ（実在の番組内容は使わない）
import { expect } from '@playwright/test';

export const ALICE = { email: 'alice@example.test', password: 'alice-pass' };
export const BOB = { email: 'bob@example.test', password: 'bob-pass' };

const VOCAB = [
  ['v1', 'tit-for-tat', 'noun/adj', 'しっぺ返し、お互いさまの応酬', 'It turned into a tit-for-tat argument.', '売り言葉に買い言葉の口論になった。'],
  ['v2', 'keep score', 'verb phrase', '貸し借りを数える', 'Good friends do not keep score.', '良い友達は貸し借りを数えない。'],
  ['v3', 'pay it forward', 'verb phrase', '受けた恩を別の人に返す', 'She decided to pay it forward.', '彼女は恩送りをすることにした。'],
  ['v4', 'no strings attached', 'idiom', '見返りなしで', 'The gift came with no strings attached.', 'その贈り物は見返りを求めないものだった。'],
  ['v5', 'call in a favor', 'verb phrase', '貸しを返してもらう', 'He had to call in a favor from an old friend.', '彼は旧友に貸しを返してもらうしかなかった。'],
  ['v6', 'go the extra mile', 'idiom', 'ひと手間かける', 'They always go the extra mile for guests.', '彼らは客のためにいつもひと手間かける。'],
];

export function makeEpisode(over = {}) {
  return Object.assign({
    schema: 'podstudy.episode.v1',
    id: 'test-show-2026-11-30-favors',
    show: 'Test Show / Corner',
    title: 'Favors among friends',
    published: '2026-11-30',
    listened: '2026-12-01',
    duration_min: 30,
    theme: '友人・家族間の貸し借り',
    file_slug: 'corner_favors',
    links: { episode: 'https://podcasts.example.test/ep/1', audio: 'https://audio.example.test/ep1.mp3', transcript: null },
    summary: { en: ['Friends trade favors all the time.', 'Keeping score can hurt relationships.'], ja: ['友人は常に頼みごとをし合う。', '貸し借りを数えると関係が傷つく。'] },
    vocab: VOCAB.map(([id, term, pos, meaning_ja, example_en, example_ja]) => ({ id, term, pos, meaning_ja, example_en, example_ja, level: 'B2' })),
    comprehension: [
      { q: '話の中心は何か？', choices: ['貸し借り', '料理', '天気', 'スポーツ'], answer: 0, explain: '友人間の貸し借りがテーマ。' },
      { q: '貸し借りを数えるとどうなる？', choices: ['関係が良くなる', '関係が傷つく', 'お金が増える', '何も起きない'], answer: 1, explain: '関係が傷つくと述べている。' },
    ],
    discussion: ['When did someone last do you a favor?'],
    transcript: null,
  }, over);
}

export async function setup(page, { reset = true } = {}) {
  if (reset) await page.request.post('/__mock/reset');
  await page.addInitScript(() => {
    window.PODSTUDY_CONFIG = { supabaseUrl: location.origin + '/sb', syncTimeoutMs: 2500, claudeUrl: 'about:blank' };
  });
  await page.goto('/');
  await page.evaluate(() => window.podstudy.ready);
}

export async function importEpisode(page, json) {
  await page.goto('/#/import');
  await page.getByLabel('教材JSON').fill(typeof json === 'string' ? json : JSON.stringify(json));
  await page.getByRole('button', { name: '内容を確認' }).click();
  const btn = page.getByRole('button', { name: /取り込む$/ });
  await btn.click();
  const id = (typeof json === 'string' ? JSON.parse(json.slice(json.indexOf('{'), json.lastIndexOf('}') + 1)) : json).id;
  const dialog = page.getByRole('dialog').getByRole('button', { name: '上書きする' });
  // 取り込みが終わると、その回の学習画面に移る（前回のトーストに惑わされないよう URL で待つ）
  await expect(async () => {
    if (await dialog.isVisible()) await dialog.click();
    expect(new URL(page.url()).hash).toBe('#/episode/' + id);
  }).toPass({ timeout: 5000 });
  await expect(page.locator('.ep-head h2')).toBeVisible();
}

export async function login(page, user) {
  await page.getByRole('button', { name: '設定' }).click();
  await page.getByLabel('メールアドレス').fill(user.email);
  await page.getByLabel('パスワード').fill(user.password);
  await page.getByRole('button', { name: 'ログイン', exact: true }).click();
  await expect(page.getByText('ログイン中：')).toBeVisible();
  await page.getByRole('button', { name: '閉じる' }).click();
}

export const mockMode = (page, m) => page.request.get('/__mock/mode?m=' + m);
export const mockState = async page => (await page.request.get('/__mock/state')).json();
export const mockSeed = (page, table, rows, email = ALICE.email) => page.request.post('/__mock/seed', { data: { table, rows, email } });
export const syncNow = page => page.evaluate(() => window.podstudy.syncNow());
/** 端末内のデータを、比べやすい形で取り出す */
export const localSnapshot = page => page.evaluate(() => {
  const S = window.podstudy.S;
  const dump = m => [...m.values()].map(r => JSON.stringify(r)).sort();
  return { episodes: dump(S.episodes), vocab: dump(S.vocab), progress: dump(S.progress), quiz: dump(S.quiz), inbox: dump(S.inbox) };
});
export const outboxCount = page => page.evaluate(() => window.podstudy.S.outboxCount);
