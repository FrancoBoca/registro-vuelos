/* Service worker: guarda la app en el dispositivo para que abra y funcione sin internet.
   Al cambiar archivos de la app, subí VERSION para forzar la actualización. */
const VERSION = 'v4';
const CACHE = `registro-vuelos-${VERSION}`;
const JSPDF_URL = 'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js';
const ARCHIVOS_APP = [
  './',
  './index.html',
  './app.js',
  './sync.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
];

self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await cache.addAll(ARCHIVOS_APP);
    try { await cache.add(JSPDF_URL); } catch (err) { /* se reintenta cuando la página lo pida */ }
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    const claves = await caches.keys();
    await Promise.all(claves.filter(k => k.startsWith('registro-vuelos-') && k !== CACHE).map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', event => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);

  // Librería de PDF: primero la copia guardada, la red solo si no está.
  if (url.href === JSPDF_URL) {
    event.respondWith((async () => {
      const guardado = await caches.match(JSPDF_URL);
      if (guardado) return guardado;
      const res = await fetch(req);
      const cache = await caches.open(CACHE);
      await cache.put(JSPDF_URL, res.clone());
      return res;
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  // Archivos de la app: responde al instante con la copia guardada y la actualiza en segundo plano.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const guardado = await cache.match(req, { ignoreSearch: true })
      || (req.mode === 'navigate' ? await cache.match('./index.html') : undefined);
    const desdeRed = fetch(req).then(res => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    });
    if (guardado) {
      event.waitUntil(desdeRed.catch(() => {}));
      return guardado;
    }
    try {
      return await desdeRed;
    } catch (err) {
      return new Response('Sin conexión', { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
    }
  })());
});
