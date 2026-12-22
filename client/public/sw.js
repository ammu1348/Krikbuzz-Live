/* Krikbuzz Live service worker (Phase 9B).
 *
 * Static assets ONLY, allowlist-based. API responses, auth, admin,
 * predictions, chat, Ask and anything carrying an Authorization
 * header are NEVER cached — they always go to the network. The
 * WebSocket feed never passes through fetch at all.
 *
 * Build assets: the hashed JS/CSS bundles (/assets/index-[hash].js)
 * only exist after `vite build`, and on a first visit the page loads
 * them BEFORE this worker controls the page, so runtime caching
 * alone can miss them and an offline reload would get the shell
 * HTML with no JS/CSS to run. The Vite plugin in
 * client/vite.config.ts therefore rewrites the two placeholders
 * below in dist/sw.js at build time: BUILD_ASSETS gets the real
 * hashed file names and CACHE_VERSION a hash of those names plus
 * this template, so every deploy installs into a fresh
 * krikbuzz-static-* cache and activate deletes the older ones.
 * Unbuilt (dev), the placeholders are plain valid JS and the worker
 * is never registered (registration is production-only).
 *
 * Install failure policy: the shell HTML, theme-init.js and the JS/CSS bundles are
 * critical — they are precached with addAll, so if any of them
 * fails the whole install fails, the previous worker (if any) keeps
 * serving, and the browser retries on a later visit instead of
 * activating a broken offline shell. Icons/images/manifest are
 * optional: each is added individually and a failure is only
 * logged, because the app still runs offline without them.
 *
 * Hashed /assets/* bundles are also runtime-cached cache-first
 * (immutable by content hash) as a belt-and-braces path;
 * navigations are network-first with the cached shell as the
 * offline fallback, so offline shows the app + last scorecard
 * (labelled Offline in the UI), never fake live data.
 */
const CACHE_VERSION = /*__CACHE_VERSION__*/"dev";
const CACHE_NAME = `krikbuzz-static-${CACHE_VERSION}`;
const BUILD_ASSETS = /*__BUILD_ASSETS__*/[];
const PRECACHE = [
  "/",
  "/index.html",
  "/theme-init.js",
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
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Critical: shell + hashed JS/CSS. addAll is all-or-nothing,
      // so a missing bundle fails the install (see header) rather
      // than leaving a shell that cannot start offline.
      await cache.addAll(["/", "/index.html", "/theme-init.js", ...BUILD_ASSETS]);
      // Optional: icons/images/manifest. One 404 must not block
      // offline support for the app itself.
      const optional = PRECACHE.filter(
        (url) =>
          url !== "/" && url !== "/index.html" && url !== "/theme-init.js"
      );
      const results = await Promise.allSettled(
        optional.map((url) => cache.add(url))
      );
      results.forEach((result, index) => {
        if (result.status === "rejected") {
          console.warn(
            "[sw] optional precache failed:",
            optional[index],
            result.reason
          );
        }
      });
      await self.skipWaiting();
    })()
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
    url.pathname === "/theme-init.js" ||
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
