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
// by save time and corrupt entries ignored.

const root = path.resolve(".");
const read = (relative: string) =>
  readFileSync(path.join(root, relative), "utf8");

describe("service worker cache restrictions", () => {
  const sw = read("client/public/sw.js");

  it("never caches API or authenticated requests", () => {
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).toContain('request.headers.has("authorization")');
    expect(sw).toContain('request.method !== "GET"');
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
