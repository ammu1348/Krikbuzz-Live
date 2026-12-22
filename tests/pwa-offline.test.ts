import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  loadOfflineScorecard,
  saveOfflineScorecard,
  OFFLINE_SCORECARD_KEY
} from "../client/src/lib/offline";
import type { Scorecard } from "../shared/types";

// Phase 9B: PWA shell + offline scorecard. Browser install/offline
// behaviour itself needs a real browser (manual checklist); these
// tests pin the safety rules: static-only caching, never API/auth,
// versioned caches, manifest/icons present, offline copy labelled
// by save time and corrupt entries ignored. They also pin the
// build-time precache injection: the hashed JS/CSS bundles must be
// written into dist/sw.js by the Vite plugin, because on a first
// visit the page loads them before the worker controls the page,
// so runtime caching alone can leave an offline reload with shell
// HTML but no JS/CSS.

const root = path.resolve(".");
const read = (relative: string) =>
  readFileSync(path.join(root, relative), "utf8");

describe("service worker cache restrictions", () => {
  const sw = read("client/public/sw.js");

  it("never caches API or authenticated requests", () => {
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain('request.headers.has("authorization")');
    expect(sw).toContain('request.method !== "GET"');
    expect(sw).toContain("url.origin !== self.location.origin");
    // No precache entry may be an API route.
    const precache = sw.match(/const PRECACHE = \[([\s\S]*?)\]/)?.[1] ?? "";
    expect(precache).not.toContain("/api/");
    expect(precache).not.toContain("admin");
  });

  it("caches only an allowlist of static paths, versioned", () => {
    expect(sw).toContain("krikbuzz-static-");
    expect(sw).toContain("CACHE_VERSION");
    for (const allowed of ["/assets/", "/images/", "/icons/", "/manifest.webmanifest"]) {
      expect(sw).toContain(allowed);
    }
    // Old versioned caches are deleted on activate.
    expect(sw).toContain("caches.delete");
    // Refuses no-store/private/Set-Cookie responses.
    expect(sw).toContain("no-store|private");
    expect(sw).toContain("set-cookie");
  });

  it("navigations are network-first with shell fallback", () => {
    expect(sw).toContain('request.mode === "navigate"');
    expect(sw).toContain('caches\n            .match("/index.html")');
  });
});

describe("build-asset precache injection", () => {
  const sw = read("client/public/sw.js");
  const viteConfig = read("client/vite.config.ts");

  it("source sw.js carries valid-JS placeholders, no hardcoded hashes", () => {
    expect(sw).toContain("const BUILD_ASSETS = /*__BUILD_ASSETS__*/[];");
    expect(sw).toContain('const CACHE_VERSION = /*__CACHE_VERSION__*/"dev";');
    // A hashed bundle name must never be pasted into the source:
    // it would go stale on the next build. Only the plugin writes it.
    expect(sw).not.toMatch(/\/assets\/index-[A-Za-z0-9_-]+\.(js|css)/);
    // Unbuilt placeholders are plain valid JS (compile only, not run).
    expect(() => new Function(sw)).not.toThrow();
  });

  it("install precaches shell + build assets as critical, rest optional", () => {
    // Critical: addAll is all-or-nothing, so a missing JS/CSS fails
    // the install instead of activating a shell that cannot start.
    expect(sw).toContain(
      'await cache.addAll(["/", "/index.html", "/theme-init.js", ...BUILD_ASSETS]);'
    );
    // Optional icons/images/manifest: individual adds, failures
    // logged and tolerated so one 404 cannot block offline support.
    expect(sw).toContain("Promise.allSettled(");
    expect(sw).toContain("optional.map((url) => cache.add(url))");
    expect(sw).toContain("[sw] optional precache failed:");
    // Critical precache runs before the optional one.
    expect(sw.indexOf("cache.addAll")).toBeLessThan(
      sw.indexOf("Promise.allSettled(")
    );
    expect(sw).toContain("await self.skipWaiting();");
  });

  it("cache name stays under the prefix activate cleans up", () => {
    expect(sw).toContain(
      "const CACHE_NAME = `krikbuzz-static-${CACHE_VERSION}`;"
    );
    expect(sw).toContain(
      'key.startsWith("krikbuzz-static-") && key !== CACHE_NAME'
    );
    expect(sw).toContain("self.clients.claim()");
  });

  it("vite plugin injects hashed JS/CSS and a derived version at build", () => {
    expect(viteConfig).toContain("precacheBuildAssets()");
    expect(viteConfig).toContain('apply: "build"');
    expect(viteConfig).toContain("generateBundle");
    expect(viteConfig).toContain("closeBundle");
    // Only emitted hashed JS/CSS under /assets/ are collected —
    // never an /api/ route or anything private.
    expect(viteConfig).toContain(
      String.raw`/^assets\/[^/]+\.(js|css)$/`
    );
    // Both placeholders are replaced, and a missing placeholder or
    // missing JS/CSS fails the build instead of shipping silently.
    expect(viteConfig).toContain('"/*__BUILD_ASSETS__*/[]"');
    expect(viteConfig).toContain(`'/*__CACHE_VERSION__*/"dev"'`);
    expect(viteConfig).toContain("placeholder missing");
    expect(viteConfig).toContain("expected hashed JS and CSS");
    // Version is derived from the asset names + sw template, so a
    // new deploy gets a new cache and old caches are cleaned up.
    expect(viteConfig).toContain('createHash("sha256")');
    expect(viteConfig).toContain(String.raw`.update(buildAssets.join("\n"))`);
    expect(viteConfig).toContain(".update(template)");
    expect(viteConfig).toContain('"build-"');
    expect(viteConfig).toContain(
      'writeFileSync(path.join(outDir, "sw.js"), sw)'
    );
  });

  it("simulated injection yields a valid worker precaching the bundles", () => {
    const assets = ["/assets/index-AbC123.js", "/assets/index-XyZ789.css"];
    const injected = sw
      .replace("/*__BUILD_ASSETS__*/[]", JSON.stringify(assets, null, 2))
      .replace(
        '/*__CACHE_VERSION__*/"dev"',
        JSON.stringify("build-0123456789ab")
      );
    expect(injected).not.toContain("__BUILD_ASSETS__");
    expect(injected).not.toContain("__CACHE_VERSION__");
    for (const asset of assets) {
      expect(asset).toMatch(/^\/assets\/index-[A-Za-z0-9_-]+\.(js|css)$/);
      expect(injected).toContain(`"${asset}"`);
    }
    expect(injected).toContain('const CACHE_VERSION = "build-0123456789ab";');
    // The injected precache list itself holds static bundles only.
    const buildAssets =
      injected.match(/const BUILD_ASSETS = \[([\s\S]*?)\]/)?.[1] ?? "";
    expect(buildAssets).not.toContain("/api/");
    expect(buildAssets).not.toContain("admin");
    expect(() => new Function(injected)).not.toThrow();
  });
});

describe("manifest + icons + registration", () => {
  it("manifest is installable-shaped with existing icons", () => {
    const manifest = JSON.parse(read("client/public/manifest.webmanifest"));
    expect(manifest.name).toBe("Krikbuzz Live");
    expect(manifest.short_name).toBe("Krikbuzz");
    expect(manifest.display).toBe("standalone");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.theme_color).toBe("#0f172a");
    const sizes = manifest.icons.map((icon: any) => icon.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(
      manifest.icons.some((icon: any) => icon.purpose === "maskable")
    ).toBe(true);
    for (const icon of manifest.icons) {
      expect(existsSync(path.join(root, "client/public", icon.src))).toBe(true);
    }
    expect(existsSync(path.join(root, "client/public/favicon.png"))).toBe(true);
    expect(
      existsSync(path.join(root, "client/public/icons/apple-touch-icon.png"))
    ).toBe(true);
  });

  it("index.html links manifest/icons/theme; SW registers in prod only", () => {
    const html = read("client/index.html");
    expect(html).toContain('rel="manifest"');
    expect(html).toContain("/manifest.webmanifest");
    expect(html).toContain("apple-touch-icon");
    expect(html).toContain("theme-color");
    const main = read("client/src/main.tsx");
    expect(main).toContain("import.meta.env.PROD");
    expect(main).toContain('serviceWorker.register("/sw.js"');
    // Registration is bundled code, never an inline script (CSP).
    expect(html).not.toContain("serviceWorker");
  });

  it("theme init is external (CSP-safe), pre-paint and precached", () => {
    const html = read("client/index.html");
    // No inline <script> anywhere: script-src 'self' blocks it and
    // the console CSP error must not come back. Every script tag
    // carries a src.
    const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
    expect(scriptTags.length).toBeGreaterThan(0);
    for (const tag of scriptTags) expect(tag).toContain("src=");
    // Loaded normally in <head> (no defer/async) before the app
    // bundle, so the saved theme applies before first paint.
    expect(html).toContain('<script src="/theme-init.js"></script>');
    expect(html.indexOf("/theme-init.js")).toBeLessThan(
      html.indexOf("/src/main.tsx")
    );
    expect(html).not.toContain("krikbuzz_theme");
    // The external file holds the logic, key in sync with theme.ts.
    const themeInit = read("client/public/theme-init.js");
    expect(themeInit).toContain('localStorage.getItem("krikbuzz_theme")');
    expect(themeInit).toContain("document.documentElement.dataset.theme");
    expect(read("client/src/lib/theme.ts")).toContain(
      'const STORAGE_KEY = "krikbuzz_theme";'
    );
    expect(() => new Function(themeInit)).not.toThrow();
    // Offline: precached critically and on the fetch allowlist.
    const sw = read("client/public/sw.js");
    const precache = sw.match(/const PRECACHE = \[([\s\S]*?)\]/)?.[1] ?? "";
    expect(precache).toContain('"/theme-init.js"');
    expect(sw).toContain('url.pathname === "/theme-init.js"');
    // Its content feeds the cache version (stable name, so an edit
    // alone must still bust the old cache).
    const viteConfig = read("client/vite.config.ts");
    expect(viteConfig).toContain('path.join(publicDir, "theme-init.js")');
    expect(viteConfig).toContain(".update(themeInit)");
  });
});

describe("offline scorecard storage", () => {
  function fakeStorage() {
    const map = new Map<string, string>();
    return {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => void map.set(key, value),
      removeItem: (key: string) => void map.delete(key),
      map
    };
  }

  const card = {
    match: { score: 120 },
    currentInnings: { innings: 1 },
    innings: [{ innings: 1 }],
    lastBalls: []
  } as unknown as Scorecard;

  it("round-trips the public scorecard with its save time", () => {
    const storage = fakeStorage();
    const now = new Date("2026-12-22T10:00:00.000Z");
    saveOfflineScorecard(card, storage, now);
    const loaded = loadOfflineScorecard(storage);
    expect(loaded?.savedAt).toBe("2026-12-22T10:00:00.000Z");
    expect(loaded?.scorecard.match.score).toBe(120);
    // Only the scorecard key is written — no token/private data.
    expect([...storage.map.keys()]).toEqual([OFFLINE_SCORECARD_KEY]);
  });

  it("ignores corrupt or foreign entries instead of rendering them", () => {
    const storage = fakeStorage();
    storage.setItem(OFFLINE_SCORECARD_KEY, "not json");
    expect(loadOfflineScorecard(storage)).toBeNull();
    storage.setItem(
      OFFLINE_SCORECARD_KEY,
      JSON.stringify({ savedAt: "whenever", scorecard: { match: {} } })
    );
    expect(loadOfflineScorecard(storage)).toBeNull();
    expect(loadOfflineScorecard(fakeStorage())).toBeNull();
  });
});
