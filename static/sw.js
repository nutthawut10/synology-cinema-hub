// JAV Studio PWA Service Worker
const CACHE_NAME = 'jav-hub-v3';
const STATIC_ASSETS = [
  '/',
  '/static/js/vendor/hls.min.js',
  '/static/icons/icon-192.svg',
  '/static/icons/icon-512.svg',
  '/manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => {
      return cache.addAll(STATIC_ASSETS).catch((err) => {
        console.warn('PWA cache.addAll warning:', err);
      });
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.map((key) => {
          if (key !== CACHE_NAME) {
            return caches.delete(key);
          }
        })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);

  // Bypass service worker caching for streaming, auth, dynamic pages, and API mutating requests
  if (
    url.pathname.startsWith('/stream/') ||
    url.pathname.startsWith('/hls/') ||
    url.pathname.startsWith('/api/') ||
    url.pathname.startsWith('/admin') ||
    url.pathname.startsWith('/login') ||
    url.pathname.startsWith('/logout') ||
    url.pathname.startsWith('/pin') ||
    url.pathname.startsWith('/player/') ||
    url.pathname.startsWith('/download/') ||
    url.pathname.startsWith('/poster/') ||
    url.pathname.startsWith('/subtitle/') ||
    event.request.method !== 'GET'
  ) {
    return;
  }

  // For versioned static assets (?v=...), match exact URL (do NOT ignoreSearch) so updates apply immediately
  if (url.pathname.startsWith('/static/')) {
    if (url.searchParams.has('v')) {
      event.respondWith(
        caches.match(event.request).then((cachedResponse) => {
          if (cachedResponse) return cachedResponse;
          return fetch(event.request).then((networkResponse) => {
            if (networkResponse && networkResponse.status === 200) {
              const copy = networkResponse.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
            }
            return networkResponse;
          });
        })
      );
    } else {
      // Unversioned static assets: network-first with cache fallback
      event.respondWith(
        fetch(event.request).then((networkResponse) => {
          if (networkResponse && networkResponse.status === 200) {
            const copy = networkResponse.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
          }
          return networkResponse;
        }).catch(() => caches.match(event.request))
      );
    }
  } else {
    // For navigation requests: Network first, fallback to cache or offline response
    event.respondWith(
      fetch(event.request).catch(async () => {
        const cached = await caches.match(event.request, { ignoreSearch: true });
        return cached || new Response('Offline', { status: 503, statusText: 'Service Unavailable' });
      })
    );
  }
});
