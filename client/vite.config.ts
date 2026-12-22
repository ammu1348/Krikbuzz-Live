import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

/**
 * Precache the hashed build bundles in the service worker.
 *
 * Why: on a first visit the browser downloads /assets/index-[hash].js
 * and .css before the service worker controls the page, so the
 * worker's runtime cache may never see them — an offline reload
 * would then serve the cached shell HTML with no JS/CSS. This
 * plugin (build only, no new dependency) collects the emitted
 * JS/CSS file names from the bundle and rewrites the placeholders
 * in the public/sw.js template when writing dist/sw.js:
 *
 *   const BUILD_ASSETS = /*__BUILD_ASSETS__*\/[];
 *   const CACHE_VERSION = /*__CACHE_VERSION__*\/"dev";
 *
 * CACHE_VERSION is a hash of the asset names plus the sw.js
 * template, so any deploy that changes a bundle (or the worker
 * itself) installs into a new krikbuzz-static-* cache and the
 * worker's activate step deletes the older caches. The build fails
 * loudly if no JS/CSS was emitted or a placeholder is missing —
 * shipping a worker that cannot work offline must not pass silently.
 */
function precacheBuildAssets(): Plugin {
  let outDir = "";
  let publicDir = "";
  let buildAssets: string[] = [];
  return {
    name: "krikbuzz-precache-build-assets",
    apply: "build",
    enforce: "post",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
      publicDir =
        typeof config.publicDir === "string" && config.publicDir
          ? config.publicDir
          : path.join(config.root, "public");
    },
    generateBundle(_options, bundle) {
      // Bundle keys are the emitted file names (e.g.
      // "assets/index-CFEPM52W.js"); keep only the hashed JS/CSS
      // the shell needs to start offline. Sorted so the version
      // hash below is deterministic for identical builds.
      buildAssets = Object.keys(bundle)
        .filter((fileName) => /^assets\/[^/]+\.(js|css)$/.test(fileName))
        .map((fileName) => `/${fileName}`)
        .sort();
    },
    closeBundle(error) {
      if (error) return; // Build already failed; don't mask it.
      const hasJs = buildAssets.some((asset) => asset.endsWith(".js"));
      const hasCss = buildAssets.some((asset) => asset.endsWith(".css"));
      if (!hasJs || !hasCss) {
        throw new Error(
          `precacheBuildAssets: expected hashed JS and CSS in the ` +
            `bundle, got [${buildAssets.join(", ")}]`
        );
      }
      const template = readFileSync(path.join(publicDir, "sw.js"), "utf8");
      // theme-init.js is precached critically under a stable name,
      // so its content must feed the cache version too — otherwise
      // an edit to it alone would keep serving the old cached copy.
      const themeInit = readFileSync(
        path.join(publicDir, "theme-init.js"),
        "utf8"
      );
      const version =
        "build-" +
        createHash("sha256")
          .update(buildAssets.join("\n"))
          .update("\n")
          .update(template)
          .update("\n")
          .update(themeInit)
          .digest("hex")
          .slice(0, 12);
      const sw = template
        .replace(
          "/*__BUILD_ASSETS__*/[]",
          JSON.stringify(buildAssets, null, 2)
        )
        .replace('/*__CACHE_VERSION__*/"dev"', JSON.stringify(version));
      if (sw.includes("__BUILD_ASSETS__") || sw.includes("__CACHE_VERSION__")) {
        throw new Error(
          "precacheBuildAssets: placeholder missing in client/public/sw.js"
        );
      }
      writeFileSync(path.join(outDir, "sw.js"), sw);
      console.log(
        `[pwa] dist/sw.js precaches ${buildAssets.join(", ")} ` +
          `(cache krikbuzz-static-${version})`
      );
    }
  };
}

export default defineConfig({
  root: "client",
  plugins: [react(), precacheBuildAssets()],
  build: { outDir: "dist", emptyOutDir: true },
  server: {
    port: 5173,
    proxy: {
      "/api": "http://localhost:4000",
      "/ws": { target: "ws://localhost:4000", ws: true }
    }
  }
});
