const SHELL = 'hotstreaks-shell-v46';
const root = new URL(self.registration.scope);
const assets = ['./', 'app.css?v=margin-totalspanel', 'app.js?v=margin-totalspanel', 'flex.js?v=margin-totalspanel',
  'pwa.js?v=1', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon-512.png'];
const urls = new Set(assets.map((path) => new URL(path, root).href));

self.addEventListener('install', (event) => {
  // Activate immediately instead of waiting for every open tab/PWA
  // window to close - otherwise phones keep running the old shell.
  self.skipWaiting();
  event.waitUntil(caches.open(SHELL).then((cache) => cache.addAll(assets.map((path) => new Request(new URL(path, root), { cache: 'reload' })))));
});
self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== SHELL && key.startsWith('hotstreaks-shell-')).map((key) => caches.delete(key)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== root.origin) return;
  const isHome = request.mode === 'navigate' && [root.pathname, new URL('index.html', root).pathname].includes(url.pathname);
  if (!isHome && !urls.has(url.href)) return; // never cache fixtures or live analysis
  event.respondWith(fetch(request).catch(async () => {
    const cache = await caches.open(SHELL);
    return (await cache.match(isHome ? root.href : request)) || Response.error();
  }));
});
