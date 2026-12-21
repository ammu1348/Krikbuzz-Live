import { useEffect, useState } from "react";
import type { BallEvent, Scorecard, WsServerMessage } from "../../shared/types";
import { LiveFeedTracker } from "./lib/liveFeed";

type ConnectionStatus = "connecting" | "live" | "reconnecting" | "disconnected";

const STATUS_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Connecting…",
  live: "Live",
  reconnecting: "Reconnecting…",
  disconnected: "Disconnected"
};

// Phase 3 placeholder: initial scorecard over REST, then live balls over
// a native WebSocket (/ws?matchId=demo&since=lastSeq). Ordering and gap
// recovery live in lib/liveFeed.ts: lastSeq never advances past a
// possibly-missed ball — a jump is verified against the REST balls
// endpoint (no limit = all missed balls), and if recovery fails the
// socket reconnects with since=lastSeq so the server replays the gap.
// Reconnect uses bounded exponential backoff. Full UI arrives in Phase 7.
export default function App() {
  const [scorecard, setScorecard] = useState<Scorecard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<ConnectionStatus>("connecting");
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);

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
      } catch {
        if (!cancelled) setError("API not reachable — is the server running?");
      }
    }

    // Coalesce bursts (e.g. replay) into one scorecard refetch.
    function scheduleScorecardRefresh() {
      window.clearTimeout(scorecardTimer);
      scorecardTimer = window.setTimeout(() => void refreshScorecard(), 300);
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
        setRecentBalls((previous) => [...previous, ball].slice(-12));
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
        } else if (message.type === "replay_complete") {
          if (!cancelled) {
            setStatus("live");
            setError(null);
          }
          void refreshScorecard();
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

    async function start() {
      try {
        const res = await fetch("/api/matches/demo/scorecard");
        if (!res.ok) throw new Error("API error");
        const card = (await res.json()) as Scorecard;
        if (cancelled) return;
        setScorecard(card);
        setRecentBalls(card.lastBalls.slice(-12));
        // Seed the tracker at the scorecard's newest ball; the socket
        // then replays only what happens after this point.
        tracker.seed(
          card.lastBalls.length > 0
            ? card.lastBalls[card.lastBalls.length - 1].seq
            : 0
        );
        setError(null);
        connect();
      } catch {
        if (cancelled) return;
        setStatus("disconnected");
        setError("API not reachable — is the server running?");
        reconnectTimer = window.setTimeout(() => void start(), 2500);
      }
    }

    void start();
    return () => {
      cancelled = true;
      window.clearTimeout(reconnectTimer);
      window.clearTimeout(scorecardTimer);
      ws?.close();
    };
  }, []);

  const current = scorecard?.currentInnings;
  const match = scorecard?.match;
  const battingName =
    current?.battingTeam === "EME" ? match?.teamA : match?.teamB;

  return (
    <main className="min-h-screen bg-pitch text-ivory">
      <section className="mx-auto max-w-3xl px-6 py-16">
        <p className="text-sm font-semibold uppercase tracking-widest text-emerald2">
          Simulated T20 Match · Fictional Teams
        </p>
        <h1 className="mt-3 text-5xl font-bold">Krikbuzz Live</h1>
        <p className="mt-4 text-lg text-ivory/80">
          Emerald City XI vs Harbor Royals. Fictional teams and players,
          simulated ball by ball.
        </p>

        <p
          className={`mt-8 inline-block rounded-full border px-4 py-2 text-sm ${
            status === "live"
              ? "border-emerald2 text-emerald2"
              : "border-trophy text-trophy"
          }`}
          role="status"
        >
          {status === "live" ? "● " : "○ "}
          {STATUS_LABEL[status]}
        </p>

        {error && (
          <p className="ml-3 mt-8 inline-block rounded-full border border-wicket px-4 py-2 text-sm">
            {error}
          </p>
        )}

        {match && current && (
          <div className="mt-10 rounded-2xl bg-surface p-6">
            <p className="text-sm uppercase tracking-widest text-ivory/60">
              Game {match.gameNo} · Innings {current.innings} · {match.status}
            </p>
            <p className="mt-2 text-4xl font-bold">
              {battingName} {current.score}/{current.wickets}
              <span className="ml-3 text-xl font-normal text-ivory/70">
                ({current.overs} overs)
              </span>
            </p>
            {current.target !== null && current.innings === 2 && (
              <p className="mt-2 text-ivory/80">
                Target {current.target}
                {current.requiredRunRate !== null &&
                  ` · Required run rate ${current.requiredRunRate}`}
              </p>
            )}
            {match.result && (
              <p className="mt-2 font-semibold text-trophy">{match.result}</p>
            )}
            <div className="mt-6 grid gap-2 text-ivory/90">
              <p>
                Striker: {current.striker?.name ?? "—"} · Non-striker:{" "}
                {current.nonStriker?.name ?? "—"}
              </p>
              <p>Bowler: {current.bowler?.name ?? "—"}</p>
              <p>
                Partnership: {current.partnership.runs} runs off{" "}
                {current.partnership.legalBalls} balls
              </p>
            </div>

            <h2 className="mt-8 text-sm font-semibold uppercase tracking-widest text-emerald2">
              Recent balls
            </h2>
            <ul className="mt-3 space-y-2">
              {recentBalls
                .slice()
                .reverse()
                .map((ball) => (
                  <li key={ball.seq} className="text-ivory/90">
                    <span className="mr-2 rounded bg-pitch px-2 py-0.5 text-xs">
                      {ball.isWicket
                        ? "W"
                        : ball.extrasType === "wide"
                          ? "Wd"
                          : ball.extrasType === "no_ball"
                            ? "Nb"
                            : ball.totalRuns}
                    </span>
                    {ball.commentary}
                  </li>
                ))}
              {recentBalls.length === 0 && (
                <li className="text-ivory/60">Waiting for the next delivery…</li>
              )}
            </ul>
          </div>
        )}

        {!match && !error && (
          <p className="mt-8 inline-block rounded-full border border-emerald2 px-4 py-2 text-sm">
            Loading live score…
          </p>
        )}
      </section>
    </main>
  );
}
