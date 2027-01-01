// Bump CACHE when shipping changes so installed apps pick up the new files.
// Keep APP_BUILD in app.js equal to it: the iOS app reloads when they differ.
const CACHE = 'billplanner-v136';
const ASSETS = [
  'index.html',
  'styles.css',
  'i18n.js',
  'theme.js',
  'glass.js',
  'cloud.js',
  'profiles.js',
  'money.js',
  'iou.js',
  'split.js',
  'notes.js',
  'chat.js',
  'mac.js',
  'app.js',
  'billfiles.js',
  'gmail.js',
  'schedule.js',
  'calfeed.js',
  'push.js',
  'ai.js',
  'travel.js',
  'nativetabs.js',
  'widget.js',
  'appicon.js',
  'share.js',
  'photoslips.js',
  'partnerloc.js',
  'special.js',
  'balshare.js',
  'accountlink.js',
  'applock.js',
  'appupdate.js',
  'manifest.webmanifest',
  'icons/centel-192.png',
  'icons/centel-512.png',
  'icons/centel-180.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(ASSETS)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Network first so updates arrive when online; fall back to cache offline.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // API answers are per-account and must never be served from the cache.
  if (req.method !== 'GET' || url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname.startsWith('/install/')) return;
  // Always ask the server (the browser's HTTP cache may hold an old copy); offline, use ours.
  const fresh = req.mode === 'navigate' ? fetch(req) : fetch(req, { cache: 'no-cache' });
  e.respondWith(
    fresh
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
});

// iPhone / browser notifications sent by the api (push.js on the server).
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Centel', {
    body: d.body || '',
    tag: d.tag || undefined,
    icon: 'icons/centel-192.png',
    badge: 'icons/centel-192.png',
    data: { url: d.url || '/' },
  }));
});

// Tapping a notification brings the open app forward, or opens it.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || '/', self.location.origin).href;
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    const open = list.find((c) => c.url.startsWith(self.location.origin));
    if (open) { open.postMessage({ type: 'open', url }); return open.focus(); }
    return self.clients.openWindow(url);
  }));
});
