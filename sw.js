'use strict';

/* Guitar Tuner — network-first service worker.
 * HTML/JS/CSS always come from the network when online (cache only as offline fallback),
 * so fixes reach iOS Safari on the next load.
 */

var CACHE_NAME = 'guitar-tuner-v1.02';
var ASSETS = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './apple-touch-icon.png'
];

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll(ASSETS);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.map(function (key) {
        if (key !== CACHE_NAME) return caches.delete(key);
        return Promise.resolve();
      }));
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function cachePut(req, res) {
  if (res && res.ok && res.type === 'basic') {
    var copy = res.clone();
    caches.open(CACHE_NAME).then(function (cache) {
      cache.put(req, copy);
    }).catch(function () {});
  }
  return res;
}

function networkFirst(req) {
  return fetch(req, { cache: 'no-store' }).then(function (res) {
    return cachePut(req, res);
  }).catch(function () {
    return caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('./index.html');
      return Response.error();
    });
  });
}

function cacheFirst(req) {
  return caches.match(req, { ignoreSearch: true }).then(function (hit) {
    if (hit) return hit;
    return fetch(req).then(function (res) {
      return cachePut(req, res);
    }).catch(function () {
      if (req.mode === 'navigate') return caches.match('./index.html');
      return Response.error();
    });
  });
}

self.addEventListener('fetch', function (event) {
  var req = event.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  var path = url.pathname;
  var isFresh = req.mode === 'navigate' ||
    path === '/' ||
    path.charAt(path.length - 1) === '/' ||
    /\.(html|js|css)$/i.test(path);

  event.respondWith(isFresh ? networkFirst(req) : cacheFirst(req));
});
