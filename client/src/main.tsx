import React from "react";
import { createRoot } from "react-dom/client";
import App from "./App";
import "./index.css";

// Phase 9B PWA: register the static-only service worker in
// production builds only (dev stays SW-free so Vite HMR/proxy are
// unaffected). Bundled code, not an inline script, so the strict
// CSP (script-src 'self') allows it. Failure is non-fatal: the app
// works exactly as before without offline shell caching.
if (import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {
      // Offline shell unavailable; live app unaffected.
    });
  });
}

createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
