import { useState } from "react";
import type { PublicUser } from "../../shared/types";
import { useLiveMatch } from "./hooks/useLiveMatch";
import { navigate, useRoute } from "./lib/router";
import { useTheme } from "./lib/theme";
import { clearSession, getStoredUser } from "./lib/api";
import { useOnlineStatus } from "./lib/offline";
import { Header } from "./components/Header";
import { HomePage } from "./pages/HomePage";
import { MatchPage } from "./pages/MatchPage";
import { LeaderboardPage } from "./pages/LeaderboardPage";
import { AuthPage } from "./pages/AuthPage";
import { AdminPage } from "./pages/AdminPage";

/**
 * Phase 7 app shell: one shared live-match connection, a tiny
 * History-API router (five real pages, deep-linkable), persisted
 * light/dark theme, sticky header + mobile bottom nav.
 */
export default function App() {
  const route = useRoute();
  const { theme, toggleTheme } = useTheme();
  const live = useLiveMatch();
  const online = useOnlineStatus();
  const [user, setUser] = useState<PublicUser | null>(() => getStoredUser());

  function handleSignedIn(signedInUser: PublicUser) {
    setUser(signedInUser);
    void live.refreshMine();
  }

  function handleLogout() {
    clearSession();
    setUser(null);
    live.setMyPredictions([]);
  }

  return (
    <div className="min-h-screen bg-pitch text-ivory">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:absolute focus:left-4 focus:top-4 focus:z-30 focus:rounded-full focus:bg-emerald2 focus:px-4 focus:py-2 focus:font-semibold focus:text-accentInk"
      >
        Skip to main content
      </a>
      <Header
        route={route}
        user={user}
        status={live.status}
        theme={theme}
        onToggleTheme={toggleTheme}
        onLogout={handleLogout}
      />
      {(!online || live.offlineSavedAt) && (
        <p
          role="status"
          className="border-b border-line bg-surface px-4 py-2 text-center text-sm font-semibold text-muted"
        >
          Offline
          {live.offlineSavedAt
            ? ` — showing the last saved scorecard, last updated ${new Date(
                live.offlineSavedAt
              ).toLocaleString()}. It will refresh automatically when you reconnect.`
            : " — live updates will resume automatically when you reconnect."}
        </p>
      )}
      <main
        id="main-content"
        className={
          route.page === "auth"
            ? "w-full pb-16 md:pb-0"
            : "mx-auto w-full max-w-7xl px-4 pb-24 pt-5 sm:px-6 sm:pb-12 lg:px-8"
        }
      >
        {route.page === "home" && <HomePage live={live} />}
        {route.page === "match" && <MatchPage live={live} user={user} />}
        {route.page === "leaderboard" && (
          <LeaderboardPage live={live} user={user} />
        )}
        {route.page === "auth" && (
          <AuthPage
            user={user}
            onSignedIn={handleSignedIn}
            onLogout={handleLogout}
          />
        )}
        {route.page === "admin" && <AdminPage user={user} live={live} />}
        {route.page === "not-found" && (
          <div className="grid gap-4 py-10 text-center">
            <h1 className="text-3xl font-extrabold">Page not found</h1>
            <p className="text-muted">
              There is no page at <code>{route.path}</code>.
            </p>
            <p>
              <a
                href="/"
                className="font-semibold text-accentText underline"
                onClick={(event) => {
                  event.preventDefault();
                  navigate("/");
                }}
              >
                Go to the home page
              </a>
            </p>
          </div>
        )}
      </main>
      {live.wicketToast && (
        <p
          role="status"
          className="fixed bottom-20 left-1/2 z-30 w-[min(92vw,28rem)] -translate-x-1/2 rounded-2xl border border-emerald2 bg-surface px-4 py-3 text-center font-semibold shadow-lg sm:bottom-6"
        >
          {live.wicketToast}
        </p>
      )}
      <footer className="border-t border-line pb-20 sm:pb-0">
        <div className="mx-auto flex max-w-7xl flex-wrap gap-x-6 gap-y-2 px-4 py-6 text-sm text-muted sm:px-6">
          <span>
            Krikbuzz Live — simulated T20 cricket. Fictional teams and
            players; no real match data.
          </span>
          <span>AI commentary is validated against ball facts; template lines are labelled.</span>
        </div>
      </footer>
    </div>
  );
}
