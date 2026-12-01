/*
 * Service worker de Pilot5Q : permet de ROUVRIR l'application hors ligne (onglet fermé ou
 * rechargé sans réseau, en plein tournoi). Les données, elles, sont déjà sur l'appareil
 * (IndexedDB) : il ne manquait que la page et ses fichiers.
 *
 * Stratégie volontairement prudente : LE RÉSEAU D'ABORD, toujours. En ligne, rien ne change — la
 * page et ses fichiers viennent du serveur, et une copie en est gardée au passage. Le cache ne
 * sert que si le réseau ne répond pas. L'API (`/api/*`) n'est jamais interceptée ni mise en cache.
 */
const CACHE = "pilot5q-hors-ligne-v1";
/** Adresse de base de l'application (« / » sur pilot5q.com, « /Pilot5Q/ » sur GitHub Pages). */
const SCOPE = self.registration.scope;
/** Nombre de fichiers gardés au plus : les plus anciens (versions précédentes) sont retirés. */
const MAX_ENTRIES = 80;

/** Fichiers nommés par la page d'accueil (scripts, styles, icônes), sur la même origine. */
function assetsOf(html) {
  const urls = new Set();
  for (const match of html.matchAll(/(?:src|href)="([^"]+)"/g)) {
    try {
      const url = new URL(match[1], SCOPE);
      if (
        url.origin === self.location.origin &&
        /\.(?:js|css|png|webp|jpg|svg)$/.test(url.pathname)
      )
        urls.add(url.href);
    } catch {
      /* adresse illisible : ignorée */
    }
  }
  return [...urls];
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      // À l'installation, la page est déjà affichée : ses fichiers n'ont pas été vus passer. On
      // les met donc en cache maintenant, pour qu'un rechargement hors ligne fonctionne aussitôt.
      const cache = await caches.open(CACHE);
      const response = await fetch(SCOPE, { cache: "no-store" });
      if (response.ok) {
        const html = await response.clone().text();
        await cache.put(SCOPE, response);
        await Promise.all(assetsOf(html).map((url) => cache.add(url).catch(() => undefined)));
      }
      await self.skipWaiting();
    })().catch(() => self.skipWaiting()),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const name of await caches.keys()) if (name !== CACHE) await caches.delete(name);
      await self.clients.claim();
    })(),
  );
});

async function remember(key, response) {
  try {
    const cache = await caches.open(CACHE);
    await cache.put(key, response);
    const keys = await cache.keys();
    // Les clés sortent dans l'ordre d'arrivée : les premières sont les plus anciennes.
    for (const old of keys.slice(0, Math.max(0, keys.length - MAX_ENTRIES))) {
      if (old.url !== SCOPE) await cache.delete(old);
    }
  } catch {
    /* cache plein ou indisponible : on s'en passe */
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (!url.href.startsWith(SCOPE)) return;
  // L'API n'est jamais servie depuis un cache : hors ligne, elle doit échouer franchement.
  if (url.pathname.slice(new URL(SCOPE).pathname.length - 1).startsWith("/api/")) return;

  const navigation = request.mode === "navigate";
  event.respondWith(
    (async () => {
      try {
        const response = await fetch(request);
        // Toutes les adresses de l'application rendent la même page : une seule copie suffit.
        const html = (response.headers.get("Content-Type") ?? "").includes("text/html");
        if (response.ok && response.type === "basic" && (!navigation || html))
          event.waitUntil(remember(navigation ? SCOPE : request, response.clone()));
        return response;
      } catch (error) {
        const cached = await caches.match(navigation ? SCOPE : request, { cacheName: CACHE });
        if (cached) return cached;
        throw error;
      }
    })(),
  );
});
