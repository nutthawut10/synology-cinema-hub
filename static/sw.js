// JAV Studio PWA Service Worker
const CACHE_NAME = 'jav-hub-v10';
const STATIC_ASSETS = [
  '/static/js/vendor/hls.min.js',
  '/static/icons/icon-192.svg',
  '/static/icons/icon-512.svg',
  '/manifest.json'
];

const BYPASS_PREFIXES = [
  '/stream/',
  '/hls/',
  '/api/',
  '/admin',
  '/login',
  '/logout',
  '/pin',
  '/player/',
  '/download/',
  '/poster/',
  '/subtitle/'
];

const NEVER_CACHE_PATHS = [
  '/static/js/player.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(STATIC_ASSETS).catch((err) => {
        console.warn('PWA cache.addAll warning:', err);
      }))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

function putInCache(request, response) {
  if (!response || response.status !== 200 || response.type !== 'basic') return;
  const copy = response.clone();
  caches.open(CACHE_NAME)
    .then((cache) => cache.put(request, copy))
    .catch(() => {});
}

function offlineResponse() {
  return new Response('Offline', {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'text/plain; charset=utf-8' }
  });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;

  const url = new URL(event.request.url);
  // Ignore cross-origin requests (e.g., Google Fonts) and non-HTTP(S) schemes
  if (url.origin !== self.location.origin) return;

  // Bypass service worker caching for streaming, auth, dynamic pages, player.js, and API requests
  if (
    BYPASS_PREFIXES.some((prefix) => url.pathname.startsWith(prefix)) ||
    NEVER_CACHE_PATHS.includes(url.pathname)
  ) {
    return;
  }

  // Static assets
  if (url.pathname.startsWith('/static/')) {
    if (url.searchParams.has('v')) {
      // Versioned static assets (?v=...): cache-first with exact query string match
      event.respondWith(
        caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          return fetch(event.request)
            .then((networkResponse) => {
              putInCache(event.request, networkResponse);
              return networkResponse;
            })
            .catch(() => offlineResponse());
        })
      );
    } else {
      // Unversioned static assets: network-first with cache fallback
      event.respondWith(
        fetch(event.request)
          .then((networkResponse) => {
            putInCache(event.request, networkResponse);
            return networkResponse;
          })
          .catch(async () => (await caches.match(event.request)) || offlineResponse())
      );
    }
    return;
  }

  // Navigation & other same-origin GET requests: network-first with cache fallback
  event.respondWith(
    fetch(event.request).catch(async () => {
      const cached = await caches.match(event.request, { ignoreSearch: true });
      return cached || offlineResponse();
    })
  );
});
