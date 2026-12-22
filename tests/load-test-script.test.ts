import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// scripts/load-test.mjs is a top-level CLI that connects on import, so
// its pass criteria are guarded by source assertions instead of a run.
describe("load-test script pass criteria", () => {
  const script = readFileSync(
    new URL("../scripts/load-test.mjs", import.meta.url),
    "utf8"
  );

  it("passes on max latency < 1000ms, not p95", () => {
    expect(script).toContain("maxLatency < 1000");
    expect(script).not.toContain("pct(95) < 1000");
  });

  it("reports p50/p95/max and the count at or over 1000ms", () => {
    expect(script).toContain("p50=${pct(50)} p95=${pct(95)} max=${maxLatency}");
    expect(script).toContain("atOrOver1000=${atOrOver1000}");
  });

  it("keeps zero missed/duplicates/disordered and exact replay", () => {
    expect(script).toContain(
      "missed === 0 && duplicates === 0 && disordered === 0"
    );
    expect(script).toContain("&& replayOk");
  });

  it("documents the clock-skew limitation in header and output", () => {
    expect(script).toContain("Clock-skew limitation");
    expect(script).toContain("clock skew can inflate or deflate");
  });
});
