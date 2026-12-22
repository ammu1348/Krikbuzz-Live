import { useEffect, useState } from "react";

export type Theme = "dark" | "light";

const STORAGE_KEY = "krikbuzz_theme";

/**
 * First visit follows the operating system (prefers-color-scheme);
 * after the fan toggles once, their stored choice wins.
 */
export function resolveTheme(
  stored: string | null,
  systemPrefersLight: boolean
): Theme {
  if (stored === "dark" || stored === "light") return stored;
  return systemPrefersLight ? "light" : "dark";
}

export function useTheme(): { theme: Theme; toggleTheme: () => void } {
  const [theme, setTheme] = useState<Theme>(() =>
    resolveTheme(
      window.localStorage.getItem(STORAGE_KEY),
      window.matchMedia("(prefers-color-scheme: light)").matches
    )
  );

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
  }, [theme]);

  function toggleTheme() {
    setTheme((previous) => {
      const next: Theme = previous === "dark" ? "light" : "dark";
      window.localStorage.setItem(STORAGE_KEY, next);
      return next;
    });
  }

  return { theme, toggleTheme };
}
