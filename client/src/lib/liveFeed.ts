import type { BallEvent } from "../../../shared/types";

/**
 * Client-side live-feed ordering and gap recovery (Phase 3 v2).
 *
 * The rule that matters: `lastSeq` NEVER advances past a ball we may
 * have missed. When a ball arrives with seq > lastSeq + 1 there are two
 * possibilities: a legal sequence gap (rolled-back transaction, the
 * missing seq will never exist) or genuinely missed balls. Only the
 * REST endpoint can tell them apart, so we fetch
 * `GET /api/matches/demo/balls?since=lastSeq` (no limit = all missed
 * balls) and apply the result only if it is COMPLETE — it must contain
 * the triggering ball. If the fetch fails or comes back incomplete
 * (stale/truncated page whose newest seq is below the triggering
 * ball), nothing is applied and lastSeq does not move; we retry a few
 * times with backoff and then ask the caller to reconnect the
 * WebSocket with since=lastSeq, so the server replays everything we
 * missed, in order, exactly once. The buffered ball is not lost: it is
 * part of that replay because lastSeq never passed it.
 */

export type HandleResult = "applied" | "duplicate" | "buffered";

export interface LiveFeedTrackerDeps {
  initialSeq?: number;
  /** Fetch every ball after `since`, ascending. Must throw on failure. */
  fetchMissed: (since: number) => Promise<BallEvent[]>;
  /** Apply one ball to the UI, in ascending seq order. */
  apply: (ball: BallEvent) => void;
  /** Called when recovery failed after all retries; reconnect the WS. */
  onRecoveryFailed?: () => void;
  maxRecoveryAttempts?: number;
  retryDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export class LiveFeedTracker {
  private seq: number;
  private pending: BallEvent[] = [];
  private recoveryFailed = false;
  private readonly fetchMissed: LiveFeedTrackerDeps["fetchMissed"];
  private readonly applyBall: LiveFeedTrackerDeps["apply"];
  private readonly onRecoveryFailed?: () => void;
  private readonly maxRecoveryAttempts: number;
  private readonly retryDelayMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(deps: LiveFeedTrackerDeps) {
    this.seq = deps.initialSeq ?? 0;
    this.fetchMissed = deps.fetchMissed;
    this.applyBall = deps.apply;
    this.onRecoveryFailed = deps.onRecoveryFailed;
    this.maxRecoveryAttempts = deps.maxRecoveryAttempts ?? 3;
    this.retryDelayMs = deps.retryDelayMs ?? 500;
    this.sleep =
      deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  get lastSeq(): number {
    return this.seq;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  /**
   * Seed from an authoritative snapshot (initial scorecard): balls up
   * to `seq` are already displayed, so start tracking after them.
   */
  seed(seq: number): void {
    if (seq > this.seq) {
      this.seq = seq;
      this.pending = this.pending.filter((p) => p.seq > seq);
    }
  }

  /** Call when a fresh WebSocket connection starts (replay incoming). */
  resume(): void {
    this.recoveryFailed = false;
  }

  private applyInOrder(ball: BallEvent): void {
    if (ball.seq <= this.seq) return;
    this.seq = ball.seq;
    this.applyBall(ball);
  }

  async handle(ball: BallEvent): Promise<HandleResult> {
    if (ball.seq <= this.seq) return "duplicate";
    if (this.recoveryFailed) {
      // Waiting for reconnect replay; do not apply anything out of
      // order. The replay (since=lastSeq) redelivers this ball.
      return "buffered";
    }
    if (ball.seq === this.seq + 1) {
      this.applyInOrder(ball);
      // Drain buffered balls that are now next in order.
      while (this.pending.length > 0 && this.pending[0].seq === this.seq + 1) {
        this.applyInOrder(this.pending.shift()!);
      }
      if (this.pending.length === 0) return "applied";
      return this.recover();
    }
    // Jump (or earlier balls still buffered): verify with REST first.
    if (!this.pending.some((p) => p.seq === ball.seq)) {
      this.pending.push(ball);
      this.pending.sort((a, b) => a.seq - b.seq);
    }
    return this.recover();
  }

  private async recover(): Promise<HandleResult> {
    const neededSeq = Math.max(...this.pending.map((p) => p.seq));
    for (let attempt = 1; attempt <= this.maxRecoveryAttempts; attempt += 1) {
      try {
        const missed = await this.fetchMissed(this.seq);
        const complete =
          missed.every((b, i) => i === 0 || b.seq > missed[i - 1].seq) &&
          missed.some((b) => b.seq === neededSeq);
        if (!complete) {
          throw new Error("incomplete recovery page");
        }
        // Complete authoritative page: apply ascending. This may also
        // include balls newer than the trigger; later WebSocket copies
        // of them are deduped by seq.
        for (const ball of missed) this.applyInOrder(ball);
        this.pending = this.pending.filter((p) => p.seq > this.seq);
        // Pending balls are all in the fetched page by construction,
        // so this is normally empty; apply defensively in order.
        for (const ball of this.pending) this.applyInOrder(ball);
        this.pending = [];
        return "applied";
      } catch {
        if (attempt < this.maxRecoveryAttempts) {
          await this.sleep(this.retryDelayMs * attempt);
        }
      }
    }
    // Recovery failed: lastSeq has NOT moved and nothing was applied.
    // Drop the buffer and let the caller reconnect with since=lastSeq;
    // server replay redelivers every missed ball including these.
    this.pending = [];
    this.recoveryFailed = true;
    this.onRecoveryFailed?.();
    return "buffered";
  }
}

/**
 * Commentary history merging (Step 7B). AI lines land minutes after
 * the delivery, possibly while the socket was disconnected, so the
 * client periodically re-fetches a window of balls and merges it:
 *  - fetched rows are authoritative for commentary text/source,
 *    EXCEPT a stale fetch must never downgrade an AI line already
 *    on screen back to Template;
 *  - balls only on screen (newer live balls) are kept;
 *  - result is ascending by seq, capped to the newest `cap` balls.
 */
export function mergeCommentaryHistory(
  previous: BallEvent[],
  fetched: BallEvent[],
  cap: number
): BallEvent[] {
  const bySeq = new Map<number, BallEvent>();
  for (const ball of fetched) bySeq.set(ball.seq, ball);
  for (const ball of previous) {
    const existing = bySeq.get(ball.seq);
    if (!existing) {
      bySeq.set(ball.seq, ball);
    } else if (
      ball.commentarySource === "ai" &&
      existing.commentarySource !== "ai"
    ) {
      // Live AI replacement already applied; stale fetch loses.
      bySeq.set(ball.seq, ball);
    }
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-cap);
}

/** Apply a delayed AI replacement to the visible list, by seq. */
export function applyCommentaryUpdate(
  balls: BallEvent[],
  update: { seq: number; commentary: string; source: "ai" }
): BallEvent[] {
  return balls.map((ball) =>
    ball.seq === update.seq
      ? { ...ball, commentary: update.commentary, commentarySource: update.source }
      : ball
  );
}
