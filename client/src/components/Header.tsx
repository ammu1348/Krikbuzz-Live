import { useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  CirclePlay,
  Home,
  LogIn,
  LogOut,
  Moon,
  Shield,
  Sun,
  Trophy,
  UserRound
} from "lucide-react";
import type { PublicUser } from "../../../shared/types";
import { navigate, type Route } from "../lib/router";
import type { Theme } from "../lib/theme";
import type { ConnectionStatus } from "../hooks/useLiveMatch";
import { StumpsLogo } from "./art";

const NAV = [
  { path: "/", label: "Home", page: "home", Icon: Home },
  { path: "/match/demo", label: "Live Match", page: "match", Icon: CirclePlay },
  { path: "/leaderboard", label: "Leaderboard", page: "leaderboard", Icon: Trophy }
] as const;

const MOBILE_NAV = [
  ...NAV,
  { path: "/admin", label: "Admin", page: "admin", Icon: Shield }
] as const;

function go(path: string) {
  return (event: React.MouseEvent) => {
    event.preventDefault();
    navigate(path);
  };
}

/**
 * Header matched to the mockups: stumps logo, "Krikbuzz Live"
 * wordmark, nav with the active item as a green pill, theme
 * toggle pill, avatar + chevron menu. Mobile keeps a bottom nav.
 * Connection status stays visible as a small dot + label.
 */
export function Header({
  route,
  user,
  status,
  theme,
  onToggleTheme,
  onLogout
}: {
  route: Route;
  user: PublicUser | null;
  status: ConnectionStatus;
  theme: Theme;
  onToggleTheme: () => void;
  onLogout: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    function onClick(event: MouseEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }
    document.addEventListener("mousedown", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const initials = user
    ? user.name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() ?? "")
        .join("")
    : null;
  const statusLabel =
    status === "live"
      ? "Live"
      : status === "connecting"
        ? "Connecting…"
        : status === "reconnecting"
          ? "Reconnecting…"
          : "Disconnected";

  return (
    <>
      {/* Solid bg-pitch, not bg-pitch/95: pitch is var(--bg) with no
          <alpha-value>, so Tailwind generates nothing for the opacity
          modifier and scrolled content showed through the sticky bar. */}
      <header className="sticky top-0 z-30 border-b border-line bg-pitch">
        <div className="mx-auto flex w-full max-w-7xl items-center gap-3 px-4 py-3 sm:px-6 lg:px-8">
          <a
            href="/"
            onClick={go("/")}
            className="flex items-center gap-2.5 text-xl font-extrabold tracking-tight"
            aria-label="Krikbuzz Live — home"
          >
            <StumpsLogo size={30} />
            <span>
              Krikbuzz <span className="text-accentText">Live</span>
            </span>
          </a>

          <nav
            aria-label="Main"
            className="ml-6 hidden items-center gap-1 border-l border-line pl-6 md:flex"
          >
            {NAV.map(({ path, label, page, Icon }) => {
              const active = route.page === page;
              return (
                <a
                  key={path}
                  href={path}
                  aria-current={active ? "page" : undefined}
                  onClick={go(path)}
                  className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-[15px] font-semibold transition-colors ${
                    active
                      ? "bg-emerald2 text-accentInk"
                      : "text-ivory/90 hover:bg-surface2"
                  }`}
                >
                  <Icon size={17} aria-hidden="true" />
                  {label}
                </a>
              );
            })}
            {user?.role === "admin" && (
              <a
                href="/admin"
                aria-current={route.page === "admin" ? "page" : undefined}
                onClick={go("/admin")}
                className={`inline-flex items-center gap-2 rounded-full px-4 py-2 text-[15px] font-semibold transition-colors ${
                  route.page === "admin"
                    ? "bg-emerald2 text-accentInk"
                    : "text-ivory/90 hover:bg-surface2"
                }`}
              >
                <Shield size={17} aria-hidden="true" />
                Admin
              </a>
            )}
          </nav>

          <div className="ml-auto flex items-center gap-3">
            <span
              role="status"
              className="hidden items-center gap-2 text-sm font-medium text-muted lg:inline-flex"
            >
              <span
                aria-hidden="true"
                className={`h-2.5 w-2.5 rounded-full ${
                  status === "live" ? "live-dot bg-emerald2" : "bg-trophy"
                }`}
              />
              {statusLabel}
            </span>

            {/* Theme toggle pill, moon/sun like the mockups. */}
            <button
              type="button"
              onClick={onToggleTheme}
              aria-label={
                theme === "dark"
                  ? "Switch to light theme"
                  : "Switch to dark theme"
              }
              aria-pressed={theme === "light"}
              className="relative h-9 w-16 shrink-0 rounded-full border border-line bg-surface2 transition-colors"
            >
              <Sun
                size={15}
                aria-hidden="true"
                className={`absolute left-2 top-1/2 -translate-y-1/2 ${
                  theme === "light" ? "text-accentInk" : "text-muted"
                }`}
              />
              <Moon
                size={15}
                aria-hidden="true"
                className={`absolute right-2 top-1/2 -translate-y-1/2 ${
                  theme === "dark" ? "text-accentInk" : "text-muted"
                }`}
              />
              <span
                aria-hidden="true"
                className={`absolute top-1 h-6.5 w-6.5 rounded-full bg-emerald2 transition-all ${
                  theme === "dark" ? "right-1" : "left-1"
                }`}
                style={{ height: 26, width: 26 }}
              />
            </button>

            <div className="relative" ref={menuRef}>
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={user ? `Account menu for ${user.name}` : "Account menu"}
                className="flex items-center gap-1.5 rounded-full py-0.5 pl-0.5 pr-1 hover:bg-surface2"
              >
                <span className="inline-flex h-10 w-10 items-center justify-center rounded-full bg-[#5b7186] text-sm font-extrabold text-white">
                  {initials ?? <UserRound size={20} aria-hidden="true" />}
                </span>
                {user?.role === "admin" && (
                  <span className="hidden text-[15px] font-medium sm:inline">
                    Admin
                  </span>
                )}
                <ChevronDown size={17} aria-hidden="true" className="text-muted" />
              </button>
              {menuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-40 mt-2 w-60 rounded-2xl border border-line bg-surface p-2 shadow-xl"
                >
                  {user ? (
                    <>
                      <p className="px-3 pb-1 pt-2 font-semibold">{user.name}</p>
                      <p className="px-3 pb-2 text-sm text-muted">
                        {user.email} · {user.role}
                      </p>
                      <a
                        role="menuitem"
                        href="/auth"
                        onClick={(event) => {
                          go("/auth")(event);
                          setMenuOpen(false);
                        }}
                        className="flex items-center gap-2 rounded-xl px-3 py-2 font-medium hover:bg-surface2"
                      >
                        <UserRound size={16} aria-hidden="true" /> My account
                      </a>
                      {user.role === "admin" && (
                        <a
                          role="menuitem"
                          href="/admin"
                          onClick={(event) => {
                            go("/admin")(event);
                            setMenuOpen(false);
                          }}
                          className="flex items-center gap-2 rounded-xl px-3 py-2 font-medium hover:bg-surface2"
                        >
                          <Shield size={16} aria-hidden="true" /> Admin console
                        </a>
                      )}
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          onLogout();
                          setMenuOpen(false);
                        }}
                        className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-left font-medium hover:bg-surface2"
                      >
                        <LogOut size={16} aria-hidden="true" /> Log out
                      </button>
                    </>
                  ) : (
                    <>
                      <p className="px-3 pb-2 pt-2 text-sm text-muted">
                        You are browsing as a guest.
                      </p>
                      <a
                        role="menuitem"
                        href="/auth"
                        onClick={(event) => {
                          go("/auth")(event);
                          setMenuOpen(false);
                        }}
                        className="flex items-center gap-2 rounded-xl px-3 py-2 font-medium hover:bg-surface2"
                      >
                        <LogIn size={16} aria-hidden="true" /> Log in / Sign up
                      </a>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      </header>

      <nav
        aria-label="Main mobile"
        className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line bg-pitch pb-[env(safe-area-inset-bottom)] md:hidden"
      >
        {MOBILE_NAV.map(({ path, label, page, Icon }) => {
          const active = route.page === page;
          return (
            <a
              key={path}
              href={path}
              aria-current={active ? "page" : undefined}
              onClick={go(path)}
              className={`flex flex-1 flex-col items-center gap-0.5 py-2.5 text-xs font-semibold ${
                active ? "text-accentText" : "text-muted"
              }`}
            >
              <Icon size={21} aria-hidden="true" />
              {label}
            </a>
          );
        })}
      </nav>
    </>
  );
}
