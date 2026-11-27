const CACHE_NAME = 'narou-reader-v093-cloud-dev1';
const STATIC_ASSETS = [
  '/manifest.webmanifest',
  '/styles-v092.css',
  '/app-v093.js',
  '/cloud-v093.js',
  '/cloud-v093.css',
  '/toc/n3669fw.json',
  '/local/elmea-side-story-01.json',
  '/speech-keepalive.wav'
];

// Install only stable static assets.
// index.html is intentionally NOT precached so the app shell version is checked fresh.
self.addEventListener('install', event => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(STATIC_ASSETS))
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('message', event => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', event => {
  const req = event.request;
  const url = new URL(req.url);

  // Firebase Hosting reserved paths must bypass service worker caching.
  if (url.origin===self.location.origin && url.pathname.startsWith('/__/')) return;

  // Always network-first/no-cache for the app shell and service worker.
  if (url.origin === self.location.origin && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/sw.js')) {
    event.respondWith(
      fetch(req, { cache: 'no-store' }).catch(() => caches.match('/index.html'))
    );
    return;
  }

  // Static versioned assets: cache-first is safe because filenames change per version.
  if (url.origin === self.location.origin &&
      (url.pathname.endsWith('.css') || url.pathname.endsWith('.js') || url.pathname.endsWith('.webmanifest') || url.pathname.endsWith('.png') || url.pathname.endsWith('.svg'))) {
    event.respondWith(
      caches.match(req).then(cached => cached || fetch(req).then(resp => {
        const copy = resp.clone();
        caches.open(CACHE_NAME).then(cache => cache.put(req, copy));
        return resp;
      }))
    );
    return;
  }

  // Everything else goes directly to the network.
  event.respondWith(fetch(req));
});
