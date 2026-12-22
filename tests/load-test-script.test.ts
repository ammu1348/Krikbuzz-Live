import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-ignore -- plain .mjs lib, no type declarations; vitest runs it as-is
import {
  evaluatePass,
  expectedSeqsFromBalls,
  latencyStats,
  missedSeqsFromBalls,
  verifyClients,
  verifyReplay,
  verifySequence
} from "../scripts/load-test-lib.mjs";

// scripts/load-test.mjs is a top-level CLI that connects on import, so
// the CLI wiring is guarded by source assertions, while the pure
// pass/fail logic in scripts/load-test-lib.mjs gets real unit tests.
describe("load-test script wiring", () => {
  const script = readFileSync(
    new URL("../scripts/load-test.mjs", import.meta.url),
    "utf8"
  );
  const lib = readFileSync(
    new URL("../scripts/load-test-lib.mjs", import.meta.url),
    "utf8"
  );

  it("passes on max latency < 1000ms, not p95", () => {
    expect(lib).toContain("maxLatency < 1000");
    expect(script + lib).not.toContain("pct(95) < 1000");
    expect(script + lib).not.toContain("p95 < 1000");
  });

  it("reports p50/p95/max and the count at or over 1000ms", () => {
    expect(script).toContain("p50=${p50} p95=${p95} max=${maxLatency}");
    expect(script).toContain("atOrOver1000=${atOrOver1000}");
  });

  it("keeps zero missed/duplicates/disordered/unexpected and exact replay", () => {
    expect(lib).toContain(
      "missed === 0 && duplicates === 0 && disordered === 0"
    );
    expect(lib).toContain("unexpected === 0");
    expect(script).toContain("replayOk");
  });

  it("documents the clock-skew limitation in header and output", () => {
    expect(script).toContain("Clock-skew limitation");
    expect(script).toContain("clock skew can inflate or deflate");
  });

  it("waits for replay_complete and a common baseline before measuring", () => {
    expect(script).toContain("replaySnapshot !== null");
    expect(script).toContain("catch-up barrier");
    expect(script).toContain("baseline");
  });

  it("derives expected seqs from REST truth, not from a client", () => {
    expect(script).toContain("/api/matches/demo/balls?since=");
    expect(script).not.toContain("clients[0].balls");
  });

  it("never slices client deliveries or filters replayed balls", () => {
    expect(script).not.toContain("slice(0, BALLS)");
    expect(script).not.toContain("missedSeqs.includes");
    expect(script).toContain("const replayed = reconnected.replaySnapshot");
  });

  it("keeps the 50-client / 5-ball defaults (250 deliveries)", () => {
    expect(script).toContain('opt("clients", 50)');
    expect(script).toContain('opt("balls", 5)');
  });
});

describe("load-test sequence verification", () => {
  const baseline = 100;
  const expected = [101, 102, 103, 104, 105];

  it("passes an exact match on every client", () => {
    const result = verifyClients(
      expected,
      [expected, [...expected], [...expected]],
      baseline
    );
    expect(result.ok).toBe(true);
    expect(result.missed).toBe(0);
    expect(result.duplicates).toBe(0);
    expect(result.disordered).toBe(0);
    expect(result.unexpected).toBe(0);
  });

  it("counts a missing ball (even if all clients miss the same one)", () => {
    const got = [101, 102, 104, 105];
    const result = verifyClients(expected, [got, [...got]], baseline);
    expect(result.ok).toBe(false);
    expect(result.missed).toBe(2);
    expect(result.perClient[0].missing).toEqual([103]);
  });

  it("counts a duplicate delivery", () => {
    const result = verifySequence(expected, [101, 102, 102, 103, 104, 105], baseline);
    expect(result.ok).toBe(false);
    expect(result.duplicateCount).toBe(1);
    expect(result.duplicates).toEqual([102]);
    expect(result.missing).toEqual([]);
  });

  it("counts out-of-order delivery as disordered", () => {
    const result = verifyClients(
      expected,
      [[101, 103, 102, 104, 105]],
      baseline
    );
    expect(result.ok).toBe(false);
    expect(result.disordered).toBe(1);
    expect(result.perClient[0].outOfOrderCount).toBe(1);
    expect(result.missed).toBe(0);
  });

  it("counts an unexpected extra delivery beyond the window", () => {
    const result = verifySequence(
      expected,
      [101, 102, 103, 104, 105, 106],
      baseline
    );
    expect(result.ok).toBe(false);
    expect(result.unexpected).toEqual([106]);
    expect(result.unexpectedCount).toBe(1);
  });

  it("counts a pre-baseline ball in the live window as unexpected", () => {
    const result = verifySequence(
      expected,
      [100, 101, 102, 103, 104, 105],
      baseline
    );
    expect(result.ok).toBe(false);
    expect(result.unexpected).toEqual([100]);
  });
});

describe("load-test reconnect replay verification", () => {
  it("passes only on exact replay of the missed seqs", () => {
    expect(verifyReplay([201, 202], [201, 202]).ok).toBe(true);
  });

  it("fails when replay contains an extra message", () => {
    const result = verifyReplay([201, 202], [201, 202, 203]);
    expect(result.ok).toBe(false);
    expect(result.exact).toBe(false);
    expect(result.unexpected).toEqual([203]);
  });

  it("fails on duplicate, missing, or reordered replay", () => {
    expect(verifyReplay([201, 202], [201, 201, 202]).ok).toBe(false);
    expect(verifyReplay([201, 202], [201]).ok).toBe(false);
    expect(verifyReplay([201, 202], [202, 201]).ok).toBe(false);
  });
});

describe("load-test latency stats and pass boundary", () => {
  const passing = {
    missed: 0,
    duplicates: 0,
    disordered: 0,
    unexpected: 0,
    replayOk: true,
    windowOk: true
  };

  it("reports p50/p95/max and at-or-over-1000 count", () => {
    const stats = latencyStats([10, 20, 30, 40, 1500]);
    expect(stats.count).toBe(5);
    expect(stats.maxLatency).toBe(1500);
    expect(stats.atOrOver1000).toBe(1);
    expect(stats.p50).toBe(30);
    expect(stats.p95).toBe(1500);
  });

  it("passes at max latency 999ms and fails at 1000ms", () => {
    expect(
      evaluatePass({ ...passing, maxLatency: latencyStats([100, 999]).maxLatency })
    ).toBe(true);
    expect(
      evaluatePass({ ...passing, maxLatency: latencyStats([100, 1000]).maxLatency })
    ).toBe(false);
  });

  it("fails on any sequence/replay/window defect regardless of latency", () => {
    expect(evaluatePass({ ...passing, maxLatency: 10, missed: 1 })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: 10, duplicates: 1 })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: 10, disordered: 1 })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: 10, unexpected: 1 })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: 10, replayOk: false })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: 10, windowOk: false })).toBe(false);
    expect(evaluatePass({ ...passing, maxLatency: null })).toBe(false);
  });
});

describe("load-test REST-truth seq derivation", () => {
  const balls = (...seqs: number[]) => seqs.map((seq) => ({ seq }));

  it("takes the first K DB seqs after baseline as expected", () => {
    const result = expectedSeqsFromBalls(balls(101, 102, 103, 104), 100, 3);
    expect(result.expected).toEqual([101, 102, 103]);
    expect(result.dbCount).toBe(4);
    expect(result.malformed).toBe(false);
  });

  it("flags a short or malformed DB response", () => {
    expect(expectedSeqsFromBalls(balls(101, 102), 100, 5).expected).toHaveLength(2);
    expect(expectedSeqsFromBalls(balls(102, 101), 100, 2).malformed).toBe(true);
    expect(expectedSeqsFromBalls(balls(100, 101), 100, 2).malformed).toBe(true);
  });

  it("bounds missed seqs by the replay cutoff, excluding later live balls", () => {
    const result = missedSeqsFromBalls(balls(201, 202, 203), 200, 202);
    expect(result.missedSeqs).toEqual([201, 202]);
    expect(result.malformed).toBe(false);
    // A replay that also contained the post-cutoff ball still fails.
    expect(verifyReplay(result.missedSeqs, [201, 202, 203]).ok).toBe(false);
  });
});
