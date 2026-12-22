/* Krikbuzz Live service worker (Phase 9B).
 *
 * Static assets ONLY, allowlist-based. API responses, auth, admin,
 * predictions, chat, Ask and anything carrying an Authorization
 * header are NEVER cached — they always go to the network. The
 * WebSocket feed never passes through fetch at all.
 *
 * Versioned cache: bump CACHE_VERSION on shell changes; activate
 * deletes every older krikbuzz-static-* cache so a stale worker
 * cannot break a new deploy. Hashed /assets/* bundles are
 * runtime-cached cache-first (immutable by content hash);
 * navigations are network-first with the cached shell as the
 * offline fallback, so offline shows the app + last scorecard
 * (labelled Offline in the UI), never fake live data.
 */
const CACHE_VERSION = "v1";
const CACHE_NAME = `krikbuzz-static-${CACHE_VERSION}`;
const PRECACHE = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.png",
  "/icons/icon-192.png",
  "/icons/icon-512.png",
  "/icons/maskable-512.png",
  "/icons/apple-touch-icon.png",
  "/images/stadium-wide.webp",
  "/images/stadium-portrait.webp"
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter(
              (key) => key.startsWith("krikbuzz-static-") && key !== CACHE_NAME
            )
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isCacheableStatic(url) {
  return (
    url.pathname.startsWith("/assets/") ||
    url.pathname.startsWith("/images/") ||
    url.pathname.startsWith("/icons/") ||
    url.pathname === "/manifest.webmanifest" ||
    url.pathname === "/favicon.png"
  );
}

function storable(response) {
  if (!response || !response.ok || response.type !== "basic") return false;
  const cacheControl = response.headers.get("cache-control") || "";
  if (/no-store|private/i.test(cacheControl)) return false;
  if (response.headers.has("set-cookie")) return false;
  return true;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // Never cache API/auth/admin or anything authenticated.
  if (url.pathname.startsWith("/api/")) return;
  if (request.headers.has("authorization")) return;

  if (request.mode === "navigate") {
    // Network-first: a fresh deploy wins; offline gets the shell.
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (storable(response)) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put("/index.html", copy));
          }
          return response;
        })
        .catch(() =>
          caches
            .match("/index.html")
            .then((cached) => cached || Response.error())
        )
    );
    return;
  }

  if (!isCacheableStatic(url)) return;

  if (url.pathname.startsWith("/assets/")) {
    // Content-hashed bundles: cache-first is safe.
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((response) => {
            if (storable(response)) {
              const copy = response.clone();
              caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
            }
            return response;
          })
      )
    );
    return;
  }

  // Images/icons/manifest: stale-while-revalidate.
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (storable(response)) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached || Response.error());
      return cached || network;
    })
  );
});
