// Service-Worker des Bildschärfers
// - App offline verfügbar (App-Dateien: erst Netz, sonst Cache; Laufzeit ort/: Cache zuerst)
// - setzt COOP/COEP-Header, damit die Seite „cross-origin isolated“ ist
//   -> die CPU-Rechnung darf mehrere Kerne nutzen (GitHub Pages kann diese Header nicht selbst setzen)
// - setzt Sicherheits-Header für die Seite selbst (GitHub Pages kann das nicht):
//   Content-Security-Policy inkl. Schutz vor Einbetten in fremde Seiten, nosniff, kein Referrer,
//   keine Kamera/Mikrofon/Standort-Rechte
// KI-Modelle (modelle/) speichert app.js selbst im Cache.
const VERSION = 'v2.7.1';
const SHELL = 'bildschaerfer-shell-' + VERSION;
const LAUFZEIT = 'bildschaerfer-ort-1.30.0';
const DATEIEN = ['./', 'index.html', 'app.js', 'ort/ort.webgpu.min.mjs', 'manifest.webmanifest',
  'icon-180.png', 'icon-512.png', 'favicon.png'];
// gleiche Regeln wie im <meta>-Tag der Seite, zusätzlich frame-ancestors (geht nur als Header)
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; " +
  "img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'; font-src 'none'; media-src 'none'; object-src 'none'; " +
  "frame-src 'none'; base-uri 'none'; form-action 'none'; manifest-src 'self'; frame-ancestors 'none'";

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

function isoliert(antwort, seite) {
  if (!antwort || antwort.status === 0 || antwort.type === 'opaque' || antwort.type === 'opaqueredirect') return antwort;
  const h = new Headers(antwort.headers);
  h.set('Cross-Origin-Opener-Policy', 'same-origin');
  h.set('Cross-Origin-Embedder-Policy', 'require-corp');
  h.set('Cross-Origin-Resource-Policy', 'same-origin');
  h.set('X-Content-Type-Options', 'nosniff');
  if (seite) {
    h.set('Content-Security-Policy', CSP);
    h.set('X-Frame-Options', 'DENY');
    h.set('Referrer-Policy', 'no-referrer');
    h.set('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()');
  }
  return new Response(antwort.body, { status: antwort.status, statusText: antwort.statusText, headers: h });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.includes('/modelle/')) return;
  const seite = req.mode === 'navigate';

  if (url.pathname.includes('/ort/')) {          // versionierte Laufzeit: Cache zuerst
    e.respondWith((async () => {
      const cache = await caches.open(LAUFZEIT);
      let antwort = await cache.match(req);
      if (!antwort) {
        antwort = await fetch(req);
        if (antwort.ok) cache.put(req, antwort.clone());
      }
      return isoliert(antwort, false);
    })());
    return;
  }

  e.respondWith((async () => {                  // App-Dateien: Netz zuerst (Updates kommen sofort an)
    const cache = await caches.open(SHELL);
    const schluessel = url.origin + url.pathname;  // ohne ?…: je Datei nur ein Cache-Eintrag
    try {
      const antwort = await fetch(req);
      if (antwort.ok) cache.put(schluessel, antwort.clone());
      return isoliert(antwort, seite);
    } catch {
      return isoliert(await cache.match(schluessel, { ignoreSearch: true }), seite) || Response.error();
    }
  })());
});
