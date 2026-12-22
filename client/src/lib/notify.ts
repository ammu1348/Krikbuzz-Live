import type { BallEvent } from "../../../shared/types";

/**
 * Phase 9E wicket notifications.
 *
 * Honest scope: these are FOREGROUND notifications — they fire
 * while the app is open (tab visible or backgrounded but alive),
 * via the Notification API when the user has granted permission,
 * with an in-app toast fallback otherwise. There is no push
 * server, no VAPID, no subscription: a closed app receives
 * nothing, and the UI says exactly that. Permission is requested
 * only when the user taps Enable.
 *
 * Dedupe: wickets are tracked by ball `seq`. Replay after a
 * reconnect re-sends old balls; anything at or below the highest
 * seq already seen live, or already notified, never re-notifies.
 */

export const WICKET_NOTIFY_KEY = "krikbuzz_wicket_notifications";

export function loadWicketNotifySetting(
  storage: Pick<Storage, "getItem"> | null = safeStorage()
): boolean {
  try {
    return storage?.getItem(WICKET_NOTIFY_KEY) === "on";
  } catch {
    return false;
  }
}

export function saveWicketNotifySetting(
  enabled: boolean,
  storage: Pick<Storage, "setItem"> | null = safeStorage()
): void {
  try {
    storage?.setItem(WICKET_NOTIFY_KEY, enabled ? "on" : "off");
  } catch {
    // Best-effort preference only.
  }
}

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export class WicketNotifier {
  private notifiedSeqs = new Set<number>();
  /** Highest seq observed while live (post-replay). */
  private liveWatermark = 0;
  private replayComplete = false;

  /** Call on every (re)connect before replay balls arrive. */
  beginReplay(): void {
    this.replayComplete = false;
  }

  /** Call when replay finishes; only later balls can notify. */
  completeReplay(uptoSeq: number): void {
    this.replayComplete = true;
    if (uptoSeq > this.liveWatermark) this.liveWatermark = uptoSeq;
  }

  /**
   * Returns true exactly once per genuinely new live wicket.
   * Replay balls, duplicates and non-wickets return false.
   */
  shouldNotify(ball: Pick<BallEvent, "seq" | "isWicket">): boolean {
    if (!ball.isWicket) {
      if (this.replayComplete && ball.seq > this.liveWatermark) {
        this.liveWatermark = ball.seq;
      }
      return false;
    }
    if (!this.replayComplete) return false;
    if (ball.seq <= this.liveWatermark) return false;
    if (this.notifiedSeqs.has(ball.seq)) return false;
    this.notifiedSeqs.add(ball.seq);
    this.liveWatermark = ball.seq;
    // Bound memory over a long session.
    if (this.notifiedSeqs.size > 500) {
      const oldest = [...this.notifiedSeqs].sort((a, b) => a - b).slice(0, 250);
      for (const seq of oldest) this.notifiedSeqs.delete(seq);
    }
    return true;
  }
}

export function wicketNotificationText(
  ball: BallEvent,
  battingTeamName: string | null
): { title: string; body: string } {
  const dismissed =
    ball.dismissedPlayerId === ball.batterId
      ? ball.batterName
      : ball.dismissedPlayerId === ball.nonStrikerId
        ? ball.nonStrikerName
        : ball.batterName;
  const team = battingTeamName ? `${battingTeamName} ` : "";
  return {
    title: `Wicket! ${dismissed} is out`,
    body: `${team}${ball.scoreAfter}/${ball.wicketsAfter} in ${ball.oversAfter} overs · bowled by ${ball.bowlerName} (simulated match)`
  };
}
