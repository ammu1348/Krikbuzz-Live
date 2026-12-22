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
