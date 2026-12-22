import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseRoute } from "../client/src/lib/router";
import { resolveTheme } from "../client/src/lib/theme";

// Phase 7 pure client logic: routing table + theme resolution.
describe("parseRoute", () => {
  it("maps the five pages", () => {
    expect(parseRoute("/")).toEqual({ page: "home" });
    expect(parseRoute("/match/demo")).toEqual({ page: "match" });
    expect(parseRoute("/leaderboard")).toEqual({ page: "leaderboard" });
    expect(parseRoute("/auth")).toEqual({ page: "auth" });
    expect(parseRoute("/admin")).toEqual({ page: "admin" });
  });

  it("tolerates a trailing slash and reports unknown paths", () => {
    expect(parseRoute("/leaderboard/")).toEqual({ page: "leaderboard" });
    expect(parseRoute("/match/other")).toEqual({
      page: "not-found",
      path: "/match/other"
    });
  });
});

describe("resolveTheme", () => {
  it("stored choice wins over the system preference", () => {
    expect(resolveTheme("dark", true)).toBe("dark");
    expect(resolveTheme("light", false)).toBe("light");
  });

  it("first visit follows prefers-color-scheme", () => {
    expect(resolveTheme(null, true)).toBe("light");
    expect(resolveTheme(null, false)).toBe("dark");
    expect(resolveTheme("nonsense", true)).toBe("light");
  });
});

// Regression: pitch is var(--bg) with no <alpha-value> in the Tailwind
// config, so bg-pitch/95 and bg-pitch/97 generated no CSS at all and
// scrolled content showed through the sticky header / bottom nav.
// Both bars must use the solid, fully opaque bg-pitch (readable in
// light and dark, since --bg flips with the theme).
describe("sticky nav background", () => {
  const header = readFileSync(
    new URL("../client/src/components/Header.tsx", import.meta.url),
    "utf8"
  );
  const classOf = (pattern: RegExp) => {
    const match = header.match(pattern);
    expect(match, `pattern not found: ${pattern}`).not.toBeNull();
    return (match as RegExpMatchArray)[1].split(/\s+/);
  };

  it("header uses solid bg-pitch, no opacity modifier", () => {
    const classes = classOf(/<header className="([^"]*)"/);
    expect(classes).toContain("sticky");
    expect(classes).toContain("bg-pitch");
    expect(classes.some((c) => c.startsWith("bg-pitch/"))).toBe(false);
  });

  it("mobile bottom nav uses solid bg-pitch, no opacity modifier", () => {
    const classes = classOf(
      /aria-label="Main mobile"\s+className="([^"]*)"/
    );
    expect(classes).toContain("fixed");
    expect(classes).toContain("bg-pitch");
    expect(classes.some((c) => c.startsWith("bg-pitch/"))).toBe(false);
  });
});
