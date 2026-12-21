import { useEffect, useRef, useState } from "react";
import type { BallEvent, Scorecard } from "../../shared/types";

// Phase 2 placeholder: polls the scorecard REST endpoint every 2.5 seconds.
// The real-time WebSocket feed replaces polling in Phase 3, and the full
// five-page UI arrives in Phase 7. English UI text, simulated match clearly
// labelled, fictional teams and players.
export default function App() {
  const [scorecard, setScorecard] = useState<Scorecard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const lastSeq = useRef(0);
  const [recentBalls, setRecentBalls] = useState<BallEvent[]>([]);

  useEffect(() => {
    let cancelled = false;

    async function refresh() {
      try {
        const [cardRes, ballsRes] = await Promise.all([
          fetch("/api/matches/demo/scorecard"),
          fetch(`/api/matches/demo/balls?since=${lastSeq.current}&limit=100`)
        ]);
        if (!cardRes.ok || !ballsRes.ok) throw new Error("API error");
        const card = (await cardRes.json()) as Scorecard;
        const ballsData = (await ballsRes.json()) as { balls: BallEvent[] };
        if (cancelled) return;
        setScorecard(card);
        setError(null);
        if (ballsData.balls.length > 0) {
          lastSeq.current = ballsData.balls[ballsData.balls.length - 1].seq;
          setRecentBalls((previous) =>
            [...previous, ...ballsData.balls].slice(-12)
          );
        }
      } catch {
        if (!cancelled) setError("API not reachable — is the server running?");
      }
    }

    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      cancelled = true;
      clearInterval(timer);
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

        {error && (
          <p className="mt-8 inline-block rounded-full border border-wicket px-4 py-2 text-sm">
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
