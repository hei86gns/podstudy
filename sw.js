/* podstudy Service Worker
 * アプリ本体（HTML・部品・アイコン）を端末に保存し、電波がなくても起動できるようにする。
 * Supabase や音声など、外部への通信には手を出さない（そのまま通す）。
 * 公開時は APP_VERSION を index.html と同じ番号に上げること（テストで一致を確認している）。
 */
const APP_VERSION = '1.1.0';
const CACHE_PREFIX = 'podstudy-';
const CACHE = CACHE_PREFIX + APP_VERSION;
const ASSETS = [
  './',
  './index.html',
  './manifest.webmanifest',
  './vendor/supabase.js',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    // GitHub Pages の10分キャッシュを避けて、必ず最新を取りにいく
    await cache.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' })));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    // 同じドメインには tangocho など他のアプリもあるので、podstudy の古い保存分だけを消す
    const keys = await caches.keys();
    await Promise.all(keys.filter(k => k.startsWith(CACHE_PREFIX) && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;           // 外部（Supabase・音声）は触らない
  if (!url.pathname.startsWith(new URL(self.registration.scope).pathname)) return;

  // 画面を開く時：保存済みの本体をすぐ返す（更新は install で取り込み、次回の起動で反映）
  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const hit = await cache.match('./index.html');
      if (hit) return hit;
      try { return await fetch(req); }
      catch { return new Response('オフラインで、まだアプリが保存されていません。電波のある所で一度開いてください。', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } }); }
    })());
    return;
  }

  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    return fetch(req);
  })());
});
