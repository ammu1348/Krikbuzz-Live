import { describe, expect, it, vi } from "vitest";
import { LiveFeedTracker } from "../client/src/lib/liveFeed";
import type { BallEvent } from "../shared/types";

// Unit tests for client gap recovery (Phase 3 v2): lastSeq must never
// advance past a possibly-missed ball when REST recovery fails or
// returns an incomplete page.
function ball(seq: number): BallEvent {
  return { type: "ball", seq } as BallEvent;
}

function trackerWith(fetchMissed: (since: number) => Promise<BallEvent[]>) {
  const applied: number[] = [];
  const onRecoveryFailed = vi.fn();
  const tracker = new LiveFeedTracker({
    initialSeq: 10,
    fetchMissed,
    apply: (b) => applied.push(b.seq),
    onRecoveryFailed,
    maxRecoveryAttempts: 3,
    retryDelayMs: 1,
    sleep: async () => undefined
  });
  return { tracker, applied, onRecoveryFailed };
}

describe("LiveFeedTracker gap recovery", () => {
  it("applies the next ball directly and ignores duplicates", async () => {
    const { tracker, applied } = trackerWith(async () => {
      throw new Error("should not fetch");
    });
    expect(await tracker.handle(ball(11))).toBe("applied");
    expect(await tracker.handle(ball(11))).toBe("duplicate");
    expect(await tracker.handle(ball(9))).toBe("duplicate");
    expect(applied).toEqual([11]);
    expect(tracker.lastSeq).toBe(11);
  });

  it("recovery success fills the gap, then applies the buffered ball", async () => {
    const fetchMissed = vi.fn(async (since: number) => {
      expect(since).toBe(10);
      return [ball(11), ball(12), ball(13)];
    });
    const { tracker, applied, onRecoveryFailed } = trackerWith(fetchMissed);
    expect(await tracker.handle(ball(13))).toBe("applied");
    expect(applied).toEqual([11, 12, 13]);
    expect(tracker.lastSeq).toBe(13);
    expect(onRecoveryFailed).not.toHaveBeenCalled();
  });

  it("legal seq gap: recovery page with only the triggering ball applies it", async () => {
    const { tracker, applied } = trackerWith(async () => [ball(13)]);
    expect(await tracker.handle(ball(13))).toBe("applied");
    expect(applied).toEqual([13]);
    expect(tracker.lastSeq).toBe(13);
  });

  it("recovery failure leaves lastSeq unchanged and applies nothing", async () => {
    const fetchMissed = vi.fn(async () => {
      throw new Error("REST down");
    });
    const { tracker, applied, onRecoveryFailed } = trackerWith(fetchMissed);
    expect(await tracker.handle(ball(13))).toBe("buffered");
    expect(fetchMissed).toHaveBeenCalledTimes(3); // bounded retries
    expect(applied).toEqual([]);
    expect(tracker.lastSeq).toBe(10); // never advanced past the gap
    expect(onRecoveryFailed).toHaveBeenCalledTimes(1);

    // Further balls are not applied out of order while awaiting the
    // reconnect replay.
    expect(await tracker.handle(ball(14))).toBe("buffered");
    expect(applied).toEqual([]);
    expect(tracker.lastSeq).toBe(10);
  });

  it("incomplete recovery page leaves lastSeq unchanged", async () => {
    // Page stops at 12 but the triggering ball is 13: truncated/stale.
    const { tracker, applied, onRecoveryFailed } = trackerWith(async () => [
      ball(11),
      ball(12)
    ]);
    expect(await tracker.handle(ball(13))).toBe("buffered");
    expect(applied).toEqual([]); // not even the partial page
    expect(tracker.lastSeq).toBe(10);
    expect(onRecoveryFailed).toHaveBeenCalledTimes(1);
  });

  it("retry eventually succeeds and applies everything in order", async () => {
    let calls = 0;
    const { tracker, applied, onRecoveryFailed } = trackerWith(async () => {
      calls += 1;
      if (calls < 3) throw new Error("flaky");
      return [ball(11), ball(12), ball(13)];
    });
    expect(await tracker.handle(ball(13))).toBe("applied");
    expect(calls).toBe(3);
    expect(applied).toEqual([11, 12, 13]);
    expect(tracker.lastSeq).toBe(13);
    expect(onRecoveryFailed).not.toHaveBeenCalled();
  });

  it("after failed recovery, reconnect replay redelivers the gap in order", async () => {
    let restDown = true;
    const { tracker, applied } = trackerWith(async () => {
      if (restDown) throw new Error("REST down");
      return [ball(11), ball(12), ball(13)];
    });
    expect(await tracker.handle(ball(13))).toBe("buffered");
    expect(tracker.lastSeq).toBe(10);

    // Socket reconnects with since=10; server replays 11, 12, 13.
    restDown = false;
    tracker.resume();
    expect(await tracker.handle(ball(11))).toBe("applied");
    expect(await tracker.handle(ball(12))).toBe("applied");
    expect(await tracker.handle(ball(13))).toBe("applied");
    expect(applied).toEqual([11, 12, 13]);
    expect(tracker.lastSeq).toBe(13);
  });
});

// Step 7B: delayed AI replacement + reconnect backfill merging.
import {
  applyCommentaryUpdate,
  mergeCommentaryHistory
} from "../client/src/lib/liveFeed";

function cball(seq: number, source: "ai" | "template"): BallEvent {
  return {
    type: "ball",
    seq,
    commentary: source === "ai" ? `AI line ${seq}` : `Template line ${seq}`,
    commentarySource: source
  } as BallEvent;
}

describe("commentary history merge (Step 7B)", () => {
  it("delayed replacement updates the correct seq in place", () => {
    const balls = [cball(1, "template"), cball(2, "template"), cball(3, "template")];
    const updated = applyCommentaryUpdate(balls, {
      seq: 2, commentary: "AI line 2", source: "ai"
    });
    expect(updated.map((b) => b.commentarySource)).toEqual(["template", "ai", "template"]);
    expect(updated[1].commentary).toBe("AI line 2");
  });

  it("reconnect backfill upgrades stale Template labels from the DB window", () => {
    // On screen before disconnect: all template. While offline the
    // worker upgraded seq 1-2; the backfill fetch returns them as AI.
    const previous = [cball(1, "template"), cball(2, "template"), cball(3, "template")];
    const fetched = [cball(1, "ai"), cball(2, "ai"), cball(3, "template"), cball(4, "template")];
    const merged = mergeCommentaryHistory(previous, fetched, 144);
    expect(merged.map((b) => [b.seq, b.commentarySource])).toEqual([
      [1, "ai"], [2, "ai"], [3, "template"], [4, "template"]
    ]);
  });

  it("stale fetch never downgrades a live AI line; cap keeps newest", () => {
    const previous = [cball(1, "ai"), cball(5, "template")];
    const fetched = [cball(1, "template"), cball(2, "ai"), cball(3, "ai")];
    const merged = mergeCommentaryHistory(previous, fetched, 3);
    expect(merged.map((b) => b.seq)).toEqual([2, 3, 5]);
    const kept = mergeCommentaryHistory(previous, fetched, 144);
    expect(kept.find((b) => b.seq === 1)?.commentarySource).toBe("ai");
  });
});
