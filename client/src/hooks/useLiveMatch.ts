import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BallEvent,
  ChatMessage,
  LeaderboardEntry,
  Prediction,
  PredictionWindow,
  Scorecard,
  WsServerMessage
} from "../../../shared/types";
import {
  LiveFeedTracker,
  applyCommentaryUpdate,
  mergeCommentaryHistory
} from "../lib/liveFeed";
import { getToken } from "../lib/api";

/**
 * Commentary history kept on screen (Step 7B math). AI lines arrive
 * in batches: with the default 72-ball batch at one ball per 2.5s,
 * the oldest ball in a batch is already ~180s (72 balls) old when
 * the batch flushes, plus up to ~5s poll + LLM time (~4 more balls)
 * before replacements land — and a rejected line retries after
 * 30s/60s backoff, landing later still. A 60-ball window (150s) is
 * SMALLER than one batch, so the newest AI lines replaced balls
 * that had already scrolled out of the list: still template-only.
 * 144 deliveries = two full batches = ~6 minutes of play, so a
 * batch (and one retry) lands well inside the visible window.
 * Rendered in a scroll container; 144 rows is cheap.
 */
export const COMMENTARY_HISTORY = 144;

export type ConnectionStatus =
  | "connecting"
  | "live"
  | "reconnecting"
  | "disconnected";

/**
 * The one live-match connection for the whole app (Phase 7 split;
 * logic unchanged from Phases 2-6). Initial scorecard over REST,
 * then live balls over a native WebSocket
 * (/ws?matchId=demo&since=lastSeq). Ordering and gap recovery live
 * in lib/liveFeed.ts: lastSeq never advances past a possibly-missed
 * ball — a jump is verified against the REST balls endpoint (no
 * limit = all missed balls), and if recovery fails the socket
 * reconnects with since=lastSeq so the server replays the gap.
 * Reconnect uses bounded exponential backoff. The hook lives in
 * App so the header status, home hero, match centre and leaderboard
 * all share one socket instead of opening one per page.
 */
export function useLiveMatch() {
  const [scorecard, setScorecard] = useState<Scorecard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [myPredictions, setMyPredictions] = useState<Prediction[]>([]);
  const [predictionWindow, setPredictionWindow] =
    useState<PredictionWindow | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const retryRef = useRef<(() => void) | null>(null);

  const mergeChatMessages = useCallback((incoming: ChatMessage[]) => {
    setChatMessages((previous) => {
      const byId = new Map(previous.map((m) => [m.id, m]));
      for (const message of incoming) byId.set(message.id, message);
      // History load and live broadcast can overlap; dedupe by id.
      return [...byId.values()].sort((a, b) => a.id - b.id).slice(-100);
    });
  }, []);

  const refreshMine = useCallback(async () => {
    const token = getToken();
    if (!token) {
      setMyPredictions([]);
      return;
    }
    try {
      const res = await fetch("/api/matches/demo/predictions/me", {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (!res.ok) return;
      const data = (await res.json()) as { predictions: Prediction[] };
      setMyPredictions(data.predictions);
    } catch {
      // Panel simply keeps its last known state.
    }
  }, []);

  const refreshPredictionWindow = useCallback(async () => {
    try {
      const res = await fetch("/api/matches/demo/predictions/window");
      if (!res.ok) return;
      const data = (await res.json()) as {
        predictionWindow: PredictionWindow;
      };
      setPredictionWindow(data.predictionWindow);
    } catch {
      // Keep the last known window; submission revalidates server-side.
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | undefined;
    let scorecardTimer: number | undefined;
    let attempt = 0;
    // Ball handling is serialized through this chain so a gap-fill REST
    // fetch can never apply balls out of order.
    let chain: Promise<void> = Promise.resolve();

    async function refreshScorecard() {
      try {
        const res = await fetch("/api/matches/demo/scorecard");
        if (!res.ok) throw new Error("API error");
        const card = (await res.json()) as Scorecard;
        if (cancelled) return;
        setScorecard(card);
        setError(null);
        // Every ball can move/lock the window (first delivery of an
        // over locks it, extras included), so refresh it with the
        // scorecard after each ball burst.
        void refreshPredictionWindow();
      } catch {
        if (!cancelled) setError("API not reachable — is the server running?");
      }
    }

    // Coalesce bursts (e.g. replay) into one scorecard refetch.
    function scheduleScorecardRefresh() {
      window.clearTimeout(scorecardTimer);
      scorecardTimer = window.setTimeout(() => void refreshScorecard(), 150);
    }

    const tracker = new LiveFeedTracker({
      fetchMissed: async (since) => {
        // No limit: the contract returns ALL missed balls.
        const res = await fetch(`/api/matches/demo/balls?since=${since}`);
        if (!res.ok) throw new Error("balls recovery failed");
        const data = (await res.json()) as { balls: BallEvent[] };
        return data.balls;
      },
      apply: (ball) => {
        setRecentBalls((previous) =>
          [...previous.filter((b) => b.seq !== ball.seq), ball]
            .sort((a, b) => a.seq - b.seq)
            .slice(-COMMENTARY_HISTORY)
        );
        // Score sync: patch the headline score from the ball event
        // itself, immediately — the banner never waits for the
        // scorecard refetch (which still runs, coalesced, to update
        // batting/bowling detail). Only when the ball belongs to
        // the innings currently on screen; a new game/innings is
        // picked up by the refetch moments later.
        setScorecard((previous) => {
          if (
            !previous ||
            previous.match.gameNo !== ball.gameNo ||
            previous.currentInnings.innings !== ball.innings
          ) {
            return previous;
          }
          const legalBalls = ball.legalBallsAfter;
          const target = previous.currentInnings.target;
          const ballsLeft = 120 - legalBalls;
          const currentInnings = {
            ...previous.currentInnings,
            score: ball.scoreAfter,
            wickets: ball.wicketsAfter,
            legalBalls,
            overs: ball.oversAfter,
            runRate: legalBalls > 0 ? ball.scoreAfter / (legalBalls / 6) : 0,
            requiredRunRate:
              target !== null && ballsLeft > 0 && ball.scoreAfter < target
                ? (target - ball.scoreAfter) / (ballsLeft / 6)
                : previous.currentInnings.requiredRunRate
          };
          return {
            ...previous,
            currentInnings,
            innings: previous.innings.map((inn) =>
              inn.innings === ball.innings ? currentInnings : inn
            ),
            match: {
              ...previous.match,
              score: ball.scoreAfter,
              wickets: ball.wicketsAfter,
              legalBalls,
              overs: ball.oversAfter
            }
          };
        });
        scheduleScorecardRefresh();
      },
      onRecoveryFailed: () => {
        // lastSeq did not move; closing triggers reconnect replay
        // from since=lastSeq, which redelivers the whole gap.
        if (!cancelled) setStatus("reconnecting");
        ws?.close();
      }
    });

    function connect() {
      if (cancelled) return;
      const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
      tracker.resume();
      ws = new WebSocket(
        `${protocol}//${window.location.host}/ws?matchId=demo&since=${tracker.lastSeq}`
      );

      ws.onopen = () => {
        attempt = 0;
        if (!cancelled) setStatus("connecting"); // until replay completes
      };

      ws.onmessage = (event) => {
        let message: WsServerMessage;
        try {
          message = JSON.parse(event.data as string) as WsServerMessage;
        } catch {
          return;
        }
        if (message.type === "ball") {
          const ball = message;
          chain = chain.then(() => tracker.handle(ball)).then(() => undefined);
        } else if (message.type === "commentary") {
          // AI line replaces the template in place, by seq.
          if (!cancelled) {
            setRecentBalls((previous) =>
              applyCommentaryUpdate(previous, message)
            );
          }
        } else if (message.type === "chat") {
          if (!cancelled) mergeChatMessages([message.message]);
        } else if (message.type === "leaderboard") {
          if (!cancelled) {
            setLeaderboard(message.leaderboard);
            void refreshMine();
          }
        } else if (message.type === "replay_complete") {
          if (!cancelled) {
            setStatus("live");
            setError(null);
          }
          void refreshScorecard();
          // Pick up AI replacements applied while disconnected.
          void backfillCommentary(tracker.lastSeq);
        }
      };

      ws.onclose = () => {
        if (cancelled) return;
        setStatus("reconnecting");
        // Bounded exponential backoff with jitter: 1s, 2s, 4s … max 15s.
        const delay = Math.min(1000 * 2 ** attempt, 15_000) + Math.random() * 500;
        attempt += 1;
        reconnectTimer = window.setTimeout(connect, delay);
      };

      ws.onerror = () => ws?.close();
    }

    // Re-fetch the commentary window and merge (Step 7B): AI lines
    // applied while this socket was disconnected never arrive as
    // {type:"commentary"} messages, and replay only redelivers balls
    // after lastSeq — without this, reconnected clients keep stale
    // Template labels for balls the database already upgraded.
    async function backfillCommentary(newestSeq: number) {
      if (newestSeq <= 0) return;
      try {
        const res = await fetch(
          `/api/matches/demo/balls?since=${Math.max(
            0,
            newestSeq - (COMMENTARY_HISTORY + 80)
          )}`
        );
        if (!res.ok || cancelled) return;
        const data = (await res.json()) as { balls: BallEvent[] };
        if (cancelled) return;
        setRecentBalls((previous) =>
          mergeCommentaryHistory(previous, data.balls, COMMENTARY_HISTORY)
        );
      } catch {
        // Best-effort; live feed and labels keep working without it.
      }
    }

    async function refreshChat() {
      try {
        const res = await fetch("/api/matches/demo/chat");
        if (!res.ok) return;
        const data = (await res.json()) as { messages: ChatMessage[] };
        if (!cancelled) mergeChatMessages(data.messages);
      } catch {
        // Panel simply keeps its last known state.
      }
    }

    async function refreshLeaderboard() {
      try {
        const res = await fetch("/api/matches/demo/leaderboard");
        if (!res.ok) return;
        const data = (await res.json()) as {
          leaderboard: LeaderboardEntry[];
        };
        if (!cancelled) setLeaderboard(data.leaderboard);
      } catch {
        // Panel simply keeps its last known state.
      }
    }

    let started = false;
    async function start() {
      try {
        const res = await fetch("/api/matches/demo/scorecard");
        if (!res.ok) throw new Error("API error");
        const card = (await res.json()) as Scorecard;
        if (cancelled) return;
        setScorecard(card);
        setRecentBalls(card.lastBalls.slice(-COMMENTARY_HISTORY));
        // Backfill commentary history (see COMMENTARY_HISTORY):
        // fetch a window before the newest ball so older deliveries
        // — whose AI lines may already have landed — are visible on
        // load, not just the newest template lines. Merged by seq;
        // live balls arriving meanwhile are never overwritten.
        const newestSeq =
          card.lastBalls.length > 0
            ? card.lastBalls[card.lastBalls.length - 1].seq
            : 0;
        void backfillCommentary(newestSeq);
        // Seed the tracker at the scorecard's newest ball; the socket
        // then replays only what happens after this point.
        tracker.seed(
          card.lastBalls.length > 0
            ? card.lastBalls[card.lastBalls.length - 1].seq
            : 0
        );
        setError(null);
        void refreshPredictionWindow();
        void refreshLeaderboard();
        void refreshMine();
        void refreshChat();
        if (!started) {
          started = true;
          connect();
        }
      } catch {
        if (cancelled) return;
        setStatus("disconnected");
        setError("API not reachable — is the server running?");
        reconnectTimer = window.setTimeout(() => void start(), 2500);
      }
    }

    // Manual retry from an error card: re-run the boot fetch now
    // instead of waiting for the automatic retry timer.
    retryRef.current = () => {
      window.clearTimeout(reconnectTimer);
      void start();
    };

    void start();
    return () => {
      cancelled = true;
      retryRef.current = null;
      window.clearTimeout(reconnectTimer);
      window.clearTimeout(scorecardTimer);
      ws?.close();
    };
  }, [mergeChatMessages, refreshMine, refreshPredictionWindow]);

  const retry = useCallback(() => retryRef.current?.(), []);

  return {
    scorecard,
    error,
    status,
    recentBalls,
    leaderboard,
    myPredictions,
    setMyPredictions,
    predictionWindow,
    chatMessages,
    mergeChatMessages,
    refreshMine,
    refreshPredictionWindow,
    retry
  };
}

export type LiveMatch = ReturnType<typeof useLiveMatch>;
