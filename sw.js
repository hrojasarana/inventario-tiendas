/* ============================================================================
 * SERVICE WORKER — INVENTARIO IA PWA (v24)
 * Cachea el shell offline-safe (HTML + CSS puro + JS + Manifest) para operación
 * sin conexión en patio/almacén. Las llamadas POST a Apps Script van a red.
 * ============================================================================ */

const CACHE_NAME = 'inv-tiendas-v24';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './styles.css?v=24',
  './app.js',
  './app.js?v=24',
  './manifest.json'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => Promise.all(
        APP_SHELL.map((url) =>
          fetch(new Request(url, { cache: 'reload' }))
            .then((resp) => {
              if (resp && resp.ok) return cache.put(url, resp);
              return cache.add(url);
            })
            .catch(() => cache.add(url))
        )
      ))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Nunca interceptar POST (API Google Apps Script) ni otros métodos no-GET
  if (req.method !== 'GET') {
    return;
  }

  const url = new URL(req.url);

  // Dejar pasar imágenes de Google Drive sin ensuciar el caché del shell
  if (url.hostname.includes('drive.google.com') || url.hostname.includes('googleusercontent.com')) {
    return;
  }

  // Estrategia network-first revalidada con fallback a caché para archivos del shell
  event.respondWith(
    fetch(req, { cache: 'no-cache' })
      .then((networkResp) => {
        if (networkResp && (networkResp.status === 200 || networkResp.type === 'opaque')) {
          const clone = networkResp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone)).catch(() => {});
        }
        return networkResp;
      })
      .catch(() => caches.match(req).then((cached) => cached || caches.match(req, { ignoreSearch: true }) || caches.match('./index.html')))
  );
});
