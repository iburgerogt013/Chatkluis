// Service worker: maakt de app offline te openen. Gesprekken staan in IndexedDB, niet hier.
const VERSION = 'chatkluis-v1.0.0';
const FILES = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/core/crypto.js', 'js/core/hlc.js', 'js/core/store.js', 'js/core/mailbox.js', 'js/core/engine.js',
  'js/ui/dom.js', 'js/ui/icons.js', 'js/ui/qr.js', 'js/ui/settings.js',
  'vendor/qrcode.mjs', 'vendor/jsQR.js',
  'icons/icon.svg', 'icons/icon-mask.svg', 'icons/icon-192.png', 'icons/icon-512.png', 'icons/icon-maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.includes('/v1/')) return;
  e.respondWith(caches.open(VERSION).then(async (cache) => {
    const cached = await cache.match(e.request, { ignoreSearch: true });
    const network = fetch(e.request).then((res) => {
      if (res.ok) cache.put(e.request, res.clone());
      return res;
    }).catch(() => cached);
    return cached || network;
  }));
});
