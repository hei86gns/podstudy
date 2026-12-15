// 画面の機能（取り込み・学習・クイズ・検索・書き出し・あとで箱）
import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { setup, importEpisode, makeEpisode } from './helpers.mjs';

test.beforeEach(async ({ page }) => { await setup(page); });

test('取り込み → 一覧 → 学習画面（要約の英日切替・語彙の印）', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await expect(page.getByRole('heading', { name: 'Favors among friends' })).toBeVisible();
  // 要約：日本語 → English
  await expect(page.getByText('友人は常に頼みごとをし合う。')).toBeVisible();
  await page.getByRole('button', { name: 'English' }).click();
  await expect(page.getByText('Friends trade favors all the time.')).toBeVisible();
  // 語彙：覚えた／要復習
  await page.getByRole('tab', { name: '語彙' }).click();
  const card = page.locator('.vocab-card').filter({ hasText: 'keep score' });
  await card.getByRole('button', { name: '↻ 要復習' }).click();
  await expect(card.getByRole('button', { name: '↻ 要復習' })).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: /要復習 1/ }).click();
  await expect(page.locator('.vocab-card')).toHaveCount(1);
  // 一覧
  await page.goto('/#/list');
  const ep = page.locator('.ep-card').first();
  await expect(ep).toContainText('Test Show / Corner');
  await expect(ep).toContainText('語彙 6');
  await expect(ep).toContainText('友人・家族間の貸し借り');
});

test('本文タブ：本文がない回は案内を出す', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await page.getByRole('tab', { name: '本文' }).click();
  await expect(page.getByText('本文はまだありません')).toBeVisible();
});

test('不正なJSONは取り込まない（理由を表示）', async ({ page }) => {
  await page.goto('/#/import');
  await page.getByLabel('教材JSON').fill('{"schema":"wrong","id":"Bad ID!"}');
  await page.getByRole('button', { name: '内容を確認' }).click();
  await expect(page.getByText('取り込めません')).toBeVisible();
  await expect(page.getByText(/schema が/)).toBeVisible();
  await expect(page.getByText(/id は半角/)).toBeVisible();
});

test('Claudeの返事（```json で囲まれた文）もそのまま貼れる', async ({ page }) => {
  await importEpisode(page, 'はい、どうぞ。\n```json\n' + JSON.stringify(makeEpisode()) + '\n```\n以上です。');
  await expect(page.getByRole('heading', { name: 'Favors among friends' })).toBeVisible();
});

test('取り込んだ文字に仕込まれたコードは実行されない', async ({ page }) => {
  const evil = makeEpisode({
    title: '<img src=x onerror="window.__pwned=1">Evil',
    theme: '<script>window.__pwned=2</script>',
    summary: { en: ['<b onmouseover="window.__pwned=3">x</b>'], ja: ['<svg onload="window.__pwned=4">'] },
    links: { episode: 'javascript:window.__pwned=5', audio: null, transcript: null },
  });
  await importEpisode(page, evil);
  await expect(page.getByRole('heading', { name: /<img src=x/ })).toBeVisible(); // 文字として表示される
  await page.getByRole('tab', { name: 'その他' }).click();
  await page.goto('/#/list');
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('evil');
  await expect(page.locator('.result')).toHaveCount(1);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  expect(await page.locator('img[src="x"], a[href^="javascript"]').count()).toBe(0);
});

test('同じIDの再取り込み：上書き確認、単語が変わった語は成績リセット、消えた語は外す', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  // v2 と v1 に印をつける（保存されたことを確かめてから次へ）
  await page.getByRole('tab', { name: '語彙' }).click();
  const r2 = page.locator('.vocab-card').filter({ hasText: 'keep score' }).getByRole('button', { name: '↻ 要復習' });
  await r2.click(); await expect(r2).toHaveAttribute('aria-pressed', 'true');
  const l1 = page.locator('.vocab-card').filter({ hasText: 'tit-for-tat' }).getByRole('button', { name: '✓ 覚えた' });
  await l1.click(); await expect(l1).toHaveAttribute('aria-pressed', 'true');
  const ep2 = makeEpisode({ title: 'Favors among friends (v2)' });
  ep2.vocab = ep2.vocab.filter(v => v.id !== 'v6');           // v6 を外す
  ep2.vocab[1] = Object.assign({}, ep2.vocab[1], { term: 'owe one', example_en: 'I owe you one.' }); // v2 の単語が変わる
  await page.goto('/#/import');
  await page.getByLabel('教材JSON').fill(JSON.stringify(ep2));
  await page.getByRole('button', { name: '内容を確認' }).click();
  await expect(page.getByText('上書き', { exact: true })).toBeVisible();
  await expect(page.getByText(/「keep score」→「owe one」/)).toBeVisible();
  await expect(page.getByText(/go the extra mile/)).toBeVisible();
  await page.getByRole('button', { name: '上書きして取り込む' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '上書きする' }).click();
  await expect(page).toHaveURL(/#\/episode\/test-show-2026-11-30-favors$/); // 取り込みが終わって学習画面へ
  await expect(page.getByRole('heading', { name: 'Favors among friends (v2)' })).toBeVisible();
  const st = await page.evaluate(() => {
    const S = window.podstudy.S;
    return {
      v2: S.progress.get('test-show-2026-11-30-favors|v2'),
      v1: S.progress.get('test-show-2026-11-30-favors|v1'),
      v6deleted: !!S.vocab.get('test-show-2026-11-30-favors|v6').deleted_at,
      episodes: [...S.episodes.values()].length,
    };
  });
  expect(st.v2.status).toBeNull();      // 単語が変わったのでリセット
  expect(st.v1.status).toBe('learned'); // 変わっていない語は残る
  expect(st.v6deleted).toBe(true);
  expect(st.episodes).toBe(1);
});

test('クイズ：10問、間違えた語彙は自動で要復習、結果を保存', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await importEpisode(page, makeEpisode({ id: 'test-show-2026-11-29-other', title: 'Another one', vocab: makeEpisode().vocab.map(v => Object.assign({}, v, { id: v.id + 'b', term: v.term + ' x', meaning_ja: v.meaning_ja + '（別）' })) }));
  await page.goto('/#/quiz');
  await page.getByRole('button', { name: /10問ではじめる/ }).click();
  let wrong = 0;
  for (let i = 0; i < 10; i++) {
    const choices = page.locator('.choice');
    await expect(choices).toHaveCount(4);
    await choices.first().click(); // 正解の位置はランダムなので、正解・不正解が混ざる
    await expect(page.locator('.explain')).toBeVisible();
    if (await page.locator('.choice.wrong').count()) wrong++;
    await page.getByRole('button', { name: i === 9 ? '結果を見る' : '次へ' }).click();
  }
  await expect(page.locator('.score-big')).toContainText(String(10 - wrong));
  const r = await page.evaluate(() => {
    const S = window.podstudy.S;
    return { quiz: [...S.quiz.values()], review: [...S.progress.values()].filter(p => p.status === 'review').length, wrongTotal: [...S.progress.values()].reduce((n, p) => n + p.wrong, 0) };
  });
  expect(r.quiz).toHaveLength(1);
  expect(r.quiz[0].total).toBe(10);
  expect(r.quiz[0].score).toBe(10 - wrong);
  expect(r.wrongTotal).toBeLessThanOrEqual(wrong); // 理解チェックの間違いは語彙の記録に入らない
  if (r.wrongTotal > 0) expect(r.review).toBeGreaterThan(0);
});

test('クイズの出題：形式ごとに正しい問題が作れる', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  const res = await page.evaluate(() => {
    const qs = window.podstudy.buildQuiz({ type: 'all' }, { meaning: false, term: false, cloze: true, comp: false }, 10);
    return qs.map(q => ({ prompt: q.prompt, ans: q.choices[q.answer], n: new Set(q.choices).size }));
  });
  expect(res.length).toBe(6);
  for (const q of res) { expect(q.prompt).toContain('＿＿＿＿'); expect(q.prompt.toLowerCase()).not.toContain(q.ans.toLowerCase()); expect(q.n).toBe(4); }
  // 語彙が4つ未満の範囲では選択肢が作れない形式を飛ばす
  const few = await page.evaluate(() => {
    return window.podstudy.buildQuiz({ type: 'review' }, { meaning: true, term: true, cloze: true, comp: true }, 10).length;
  });
  expect(few).toBe(0);
});

test('検索：日本語の要約・語彙・タイトルから見つかり、抜粋を表示', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('貸し借り');
  await expect(page.locator('.result')).toHaveCount(1);
  await expect(page.locator('.result .snip').first()).toContainText('貸し借り');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('strings attached');
  await expect(page.locator('.result .snip').filter({ hasText: 'strings attached' })).toHaveCount(1);
  await page.locator('.result').first().click();
  await expect(page.getByRole('tab', { name: '語彙' })).toHaveAttribute('aria-selected', 'true');
  await page.goto('/#/search');
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('存在しないことば');
  await expect(page.getByText('見つかりませんでした')).toBeVisible();
});

test('Markdown：ファイル名と中身の形', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  const r = await page.evaluate(() => {
    const ep = window.podstudy.S.episodes.get('test-show-2026-11-30-favors');
    const noSlug = Object.assign({}, ep, { file_slug: null, show: 'TED Business / Corner Piece', title: 'A favor? In this economy?' });
    return { name: window.podstudy.mdFileName(ep), auto: window.podstudy.mdFileName(noSlug), md: window.podstudy.episodeMarkdown(ep) };
  });
  expect(r.name).toBe('2026-11-30_corner_favors.md');
  expect(r.auto).toBe('2026-11-30_corner-piece_a-favor.md');
  for (const s of ['show: "Test Show / Corner"', '# Favors among friends', '## 要約（English）', '## 要約（日本語）', '### tit-for-tat (noun/adj, B2)', '## 理解チェック', '貸し借り ✅', '## 本文']) expect(r.md).toContain(s);
});

test('あとで箱：追加 →「Claudeで教材を作る」1回でコピー → 戻って「取り込む」→ 取り込み済み → 削除', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#/inbox');
  await page.getByText('手で入力する').click();
  await page.getByLabel('エピソードのリンク').fill('https://www.ted.com/podcasts/test-episode');
  await page.getByLabel('番組名').fill('Test Show / Corner');
  await page.getByRole('button', { name: '追加', exact: true }).click();
  await expect(page.locator('.chip', { hasText: '未処理' })).toBeVisible();
  // タップ1回：指示文をコピーして Claude を開く（本文を貼る画面は出ない）
  const popup = page.waitForEvent('popup');
  await page.getByRole('button', { name: 'Claudeで教材を作る' }).click();
  await (await popup).close();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  const inboxId = await page.evaluate(() => [...window.podstudy.S.inbox.values()][0].id);
  expect(clip).toContain('podstudy.episode.v1');
  expect(clip).toContain('https://www.ted.com/podcasts/test-episode');
  expect(clip).toContain('書き起こしを読めませんでした'); // 読めなければ作らない指示
  expect(clip).toContain(`"inbox_id" は "${inboxId}"`);
  expect(clip).not.toContain('## 本文');
  // 戻ると「取り込む」の案内が出る。Claude の返事（```json 付き）をコピーした状態で押す
  await expect(page.locator('.handoff')).toBeVisible();
  const ep = makeEpisode({ links: { episode: 'https://podcasts.apple.com/other', audio: null, transcript: null } });
  await page.evaluate(t => navigator.clipboard.writeText(t), 'できました。\n```json\n' + JSON.stringify(ep) + '\n```');
  await page.locator('.handoff').getByRole('button', { name: '📋 取り込む' }).click();
  // 確認画面：リンクが違っても、案内を出した項目と結びつく
  await expect(page.getByRole('heading', { name: 'Favors among friends' })).toBeVisible();
  await expect(page.getByLabel('あとで箱の項目と結びつける')).toHaveValue(inboxId);
  await page.getByRole('button', { name: '取り込む', exact: true }).click();
  await expect(page).toHaveURL(/#\/episode\/test-show-2026-11-30-favors$/);
  await page.goto('/#/inbox');
  await expect(page.locator('.chip', { hasText: '取り込み済み' })).toBeVisible();
  await expect(page.locator('.handoff')).toHaveCount(0); // 取り込んだら案内は消える
  await expect(page.getByRole('link', { name: '教材を開く' })).toBeVisible();
  // 削除（確認あり）
  await page.getByRole('button', { name: '削除' }).click();
  await page.getByRole('dialog').getByRole('button', { name: '削除する' }).click();
  await expect(page.getByText('あとで箱は空です')).toBeVisible();
  await page.goto('/#/list');
  await expect(page.locator('.ep-card')).toHaveCount(1);
});

test('あとで箱：「コピーしたリンクを追加」は押すだけで入る（文章まじりでも可・重複はしない）', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#/inbox');
  await page.evaluate(() => navigator.clipboard.writeText('A favor? In this economy? https://podcasts.apple.com/jp/podcast/x/id123?i=456'));
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.getByRole('link', { name: 'https://podcasts.apple.com/jp/podcast/x/id123?i=456' })).toBeVisible();
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.getByText('このリンクはもう入っています')).toBeVisible();
  await page.evaluate(() => navigator.clipboard.writeText('リンクではない文字'));
  await page.getByRole('button', { name: '📋 コピーしたリンクを追加' }).click();
  await expect(page.getByText(/リンクが見つかりませんでした/)).toBeVisible();
  expect(await page.evaluate(() => [...window.podstudy.S.inbox.values()].length)).toBe(1);
});

test('取り込み：コピーしたものが教材でなければ、分かりやすく伝える', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/#/import');
  await page.evaluate(() => navigator.clipboard.writeText('書き起こしを読めませんでした'));
  await page.getByRole('button', { name: '📋 コピーした教材を取り込む' }).click();
  await expect(page.getByText(/教材が見つかりません/)).toBeVisible();
});

test('Apple Podcasts のリンクから TED の書き起こしページを推測して指示文に入れる', async ({ page }) => {
  const r = await page.evaluate(() => {
    const g = window.podstudy.guessTedTranscriptUrl;
    const it = { id: 'ib-1', url: 'https://podcasts.apple.com/jp/podcast/a-favor-in-this-economy/id1234567890?i=1000700000000', show: null, episode_id: null };
    return {
      apple: g(it.url),
      ted: g('https://www.ted.com/podcasts/a-favor-in-this-economy'),
      show: g('https://podcasts.apple.com/jp/podcast/corner-piece/id1234567890'),
      ja: g('https://podcasts.apple.com/jp/podcast/%E3%83%86%E3%82%B9%E3%83%88/id1?i=2'),
      other: g('https://example.test/x'),
      prompt: window.podstudy.claudeMaterialPrompt(it, ''),
    };
  });
  expect(r.apple).toBe('https://www.ted.com/podcasts/a-favor-in-this-economy');
  expect(r.ted).toBe('https://www.ted.com/podcasts/a-favor-in-this-economy');
  expect(r.show).toBeNull();   // 番組のページ（?i= がない）は推測しない
  expect(r.ja).toBeNull();     // 日本語のタイトルは推測しない
  expect(r.other).toBeNull();
  expect(r.prompt).toContain('まず https://www.ted.com/podcasts/a-favor-in-this-economy を開いて読む');
});

test('NAS の本文がある回は、本文を指示文に入れる', async ({ page }) => {
  const r = await page.evaluate(() => {
    const it = { id: 'ib-1', url: 'https://podcasts.example.test/1', show: 'X', episode_id: 'x-2026-01-01-y' };
    return { with: window.podstudy.claudeMaterialPrompt(it, 'Hello transcript'), without: window.podstudy.claudeMaterialPrompt(it, '') };
  });
  expect(r.with).toContain('## 本文');
  expect(r.with).toContain('Hello transcript');
  expect(r.with).not.toContain('## 書き起こしの読み方');
  expect(r.with).toContain('"id" は必ず "x-2026-01-01-y"');
  expect(r.without).toContain('## 書き起こしの読み方');
  expect(r.without).not.toContain('undefined');
  expect(r.without).not.toMatch(/^null$/m); // 空の行が「null」と出ない
});

test('Claudeに質問：範囲のMarkdownをコピー（キーワードで絞り込み）', async ({ page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await importEpisode(page, makeEpisode());
  await importEpisode(page, makeEpisode({ id: 'test-other-2026-11-01-weather', show: 'Weather Hour', title: 'Rainy days', summary: { en: ['Rain.'], ja: ['雨の話。'] } }));
  await page.goto('/#/search');
  await page.getByRole('button', { name: '全エピソード' }).click();
  await expect(page.getByText('対象 2件')).toBeVisible();
  await page.getByRole('searchbox', { name: '検索キーワード' }).fill('雨');
  await expect(page.getByText('対象 1件')).toBeVisible();
  await page.getByRole('button', { name: 'コピーしてClaudeを開く' }).click();
  await expect(page.getByText(/1件のメモをコピーしました/)).toBeVisible();
  const clip = await page.evaluate(() => navigator.clipboard.readText());
  expect(clip).toContain('# Rainy days');
  expect(clip).not.toContain('# Favors among friends');
});

test('どの画面にも「null」「undefined」などの文字が出ない', async ({ page }) => {
  await importEpisode(page, makeEpisode());
  await importEpisode(page, makeEpisode({ id: 'test-other-2026-11-01-weather', show: 'Weather Hour', title: 'Rainy days' }));
  const id = 'test-show-2026-11-30-favors';
  const routes = ['#/list', '#/inbox', '#/search', '#/quiz', '#/import',
    ...['summary', 'vocab', 'transcript', 'comp', 'discussion', 'more'].map(t => `#/episode/${id}/${t}`)];
  for (const r of routes) {
    await page.goto('/' + r);
    if (r === '#/search') {
      await page.getByRole('searchbox', { name: '検索キーワード' }).fill('favor');
      for (const name of ['このエピソード', '番組で絞る', '全エピソード']) { await page.getByRole('button', { name, exact: true }).click(); expect(await page.locator('main').innerText(), r + ' ' + name).not.toMatch(/\b(null|undefined|NaN)\b|\[object/); }
    }
    expect(await page.locator('main').innerText(), r).not.toMatch(/\b(null|undefined|NaN)\b|\[object/);
  }
  await page.getByRole('button', { name: '設定' }).click();
  expect(await page.getByRole('dialog').innerText()).not.toMatch(/\b(null|undefined|NaN)\b|\[object/);
});

test('index.html と sw.js のバージョン番号が一致している', async () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
  const v1 = html.match(/const APP_VERSION = '([^']+)'/)[1];
  const v2 = sw.match(/const APP_VERSION = '([^']+)'/)[1];
  expect(v1).toBe(v2);
});

test('BBC の http の音声URLは https に直して取り込み、再生できる', async ({ page }) => {
  const http = 'http://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/http/vpid/p0test.mp3';
  const ep = makeEpisode({ links: { episode: 'https://podcasts.example.test/ep/1', audio: http, transcript: null } });
  await importEpisode(page, ep);
  await expect(page.getByText('https ではないため')).toHaveCount(0);
  const audio = await page.evaluate(id => window.podstudy.S.episodes.get(id).links.audio, ep.id);
  expect(audio).toBe('https://open.live.bbc.co.uk/mediaselector/6/redir/version/2.0/mediaset/audio-nondrm-download-rss/proto/https/vpid/p0test.mp3');
});

test('学習画面：長いテーマや番組名は折り返し、iPhone幅で横にはみ出さない', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const long = 'AI開発の安全性を重視して創業したAnthropicが、巨額の資金調達と事業拡大のはざまで「安全」と「成長」をどう両立させようとしているのかを、共同創業者の歩みから読み解く回';
  await importEpisode(page, makeEpisode({ theme: long, show: 'Good Bad Billionaire / A Very Long Show Name That Keeps Going On And On' }));
  const sizes = await page.evaluate(() => ({ doc: document.documentElement.scrollWidth, win: window.innerWidth }));
  expect(sizes.doc).toBeLessThanOrEqual(sizes.win);
  for (const sel of ['.ep-head .chip.multi >> nth=0', '.ep-head .chip.multi >> nth=1']) {
    const box = await page.locator(sel).boundingBox();
    expect(box.x + box.width).toBeLessThanOrEqual(390);
  }
});
