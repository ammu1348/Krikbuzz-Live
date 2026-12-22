/* Pre-paint theme init (external file, not inline: the strict CSP
 * is script-src 'self' with no unsafe-inline, which blocked the old
 * inline version). Loaded normally from <head> in index.html so it
 * runs before first paint and there is no theme flash. Precached
 * critically by sw.js so offline reloads keep the saved theme.
 * Keep the storage key in sync with client/src/lib/theme.ts. */
try {
  var t = localStorage.getItem("krikbuzz_theme");
  if (t !== "dark" && t !== "light") {
    t = matchMedia("(prefers-color-scheme: light)").matches
      ? "light"
      : "dark";
  }
  document.documentElement.dataset.theme = t;
  document.documentElement.style.colorScheme = t;
} catch (e) {
  document.documentElement.dataset.theme = "dark";
  document.documentElement.style.colorScheme = "dark";
}
