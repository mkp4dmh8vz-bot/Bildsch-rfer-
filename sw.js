// Service-Worker des Bildschärfers
// - App offline verfügbar (App-Dateien: erst Netz, sonst Cache; Laufzeit ort/: Cache zuerst)
// - setzt COOP/COEP-Header, damit die Seite „cross-origin isolated“ ist
//   -> die CPU-Rechnung darf mehrere Kerne nutzen (GitHub Pages kann diese Header nicht selbst setzen)
// KI-Modelle (modelle/) speichert app.js selbst im Cache.
const VERSION = 'v2.4.0';
const SHELL = 'bildschaerfer-shell-' + VERSION;
const LAUFZEIT = 'bildschaerfer-ort-1.30.0';
const DATEIEN = ['./', 'index.html', 'app.js', 'ort/ort.webgpu.min.mjs', 'manifest.webmanifest',
  'icon-180.png', 'icon-512.png', 'favicon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(SHELL).then(c => c.addAll(DATEIEN)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil((async () => {
    for (const k of await caches.keys()) {
      if (k.startsWith('bildschaerfer-shell-') && k !== SHELL) await caches.delete(k);
      if (k.startsWith('bildschaerfer-ort-') && k !== LAUFZEIT) await caches.delete(k);
    }
    await self.clients.claim();
  })());
});

function isoliert(antwort) {
  if (!antwort || antwort.status === 0 || antwort.type === 'opaque' || antwort.type === 'opaqueredirect') return antwort;
  const h = new Headers(antwort.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  return new Response(antwort.body, { status: antwort.status, statusText: antwort.statusText, headers: h });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/modelle/')) return;

  if (url.pathname.includes('/ort/')) {          // versionierte Laufzeit: Cache zuerst
    e.respondWith((async () => {
      const cache = await caches.open(LAUFZEIT);
      let antwort = await cache.match(req);
      if (!antwort) {
        antwort = await fetch(req);
        if (antwort.ok) cache.put(req, antwort.clone());
      }
      return isoliert(antwort);
    })());
    return;
  }

  e.respondWith((async () => {                  // App-Dateien: Netz zuerst (Updates kommen sofort an)
    const cache = await caches.open(SHELL);
    try {
      const antwort = await fetch(req);
      if (antwort.ok) cache.put(req, antwort.clone());
      return isoliert(antwort);
    } catch {
      return isoliert(await cache.match(req, { ignoreSearch: true })) || Response.error();
    }
  })());
});
