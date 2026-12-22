import { useEffect, useState } from "react";

/**
 * Tiny History-API router (Phase 7). Five known pages, no extra
 * dependency: navigate() pushes a real URL (deep links work — the
 * production server serves index.html for these paths and Vite does
 * the same in dev), and popstate keeps Back/Forward working.
 */
export type Route =
  | { page: "home" }
  | { page: "match" }
  | { page: "leaderboard" }
  | { page: "auth" }
  | { page: "admin" }
  | { page: "not-found"; path: string };

export function parseRoute(pathname: string): Route {
  const path = pathname.length > 1 ? pathname.replace(/\/+$/, "") : pathname;
  switch (path) {
    case "/":
      return { page: "home" };
    case "/match/demo":
      return { page: "match" };
    case "/leaderboard":
      return { page: "leaderboard" };
    case "/auth":
      return { page: "auth" };
    case "/admin":
      return { page: "admin" };
    default:
      return { page: "not-found", path };
  }
}

export function navigate(path: string): void {
  // Paths may carry a hash (match-page tabs, e.g.
  // "/match/demo#predictions"): same-page hash changes still push
  // a history entry and notify listeners.
  const current = window.location.pathname + window.location.hash;
  if (current === path) return;
  window.history.pushState(null, "", path);
  window.dispatchEvent(new PopStateEvent("popstate"));
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() =>
    parseRoute(window.location.pathname)
  );
  useEffect(() => {
    const onPopState = () => {
      setRoute(parseRoute(window.location.pathname));
      window.scrollTo({ top: 0 });
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);
  return route;
}
