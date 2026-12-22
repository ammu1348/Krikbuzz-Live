import {
  ChevronRight,
  CircleHelp,
  Crosshair,
  MessageCircle,
  Play
} from "lucide-react";
import type { LiveMatch } from "../hooks/useLiveMatch";
import { navigate } from "../lib/router";
import { LastSix, StadiumBackdrop, TeamCrest } from "../components/art";
import {
  completedInnings,
  otherTeam,
  teamName
} from "../components/ScorePanel";
import { ErrorCard, SkeletonCard } from "../components/ui";

const ACTIONS = [
  {
    Icon: Crosshair,
    label: "Predict next over",
    path: "/match/demo#predictions"
  },
  { Icon: MessageCircle, label: "Fan chat", path: "/match/demo#chat" },
  { Icon: CircleHelp, label: "Ask the match", path: "/match/demo#ask" }
] as const;

/**
 * Home (mockup 1): stadium hero, live match card with the real
 * score, and three action rows into the match-page tabs.
 */
export function HomePage({ live }: { live: LiveMatch }) {
  const scorecard = live.scorecard;
  const current = scorecard?.currentInnings;
  const batting = current?.battingTeam;
  const other = batting ? otherTeam(batting) : null;
  const otherInn =
    scorecard && other ? completedInnings(scorecard, other) : undefined;

  return (
    <div className="grid gap-5">
      {/* Hero */}
      <section
        aria-labelledby="home-heading"
        className="relative overflow-hidden rounded-2xl border border-line text-white"
      >
        <StadiumBackdrop eager />
        <div
          className="absolute inset-0 bg-gradient-to-r from-[#0f172a]/90 via-[#0f172a]/55 to-[#0f172a]/10"
          aria-hidden="true"
        />
        <div className="relative px-[clamp(1.5rem,4vw,2.5rem)] py-[clamp(3rem,7vw,5rem)]">
          <h1
            id="home-heading"
            className="text-[clamp(2.25rem,5vw,3.75rem)] font-extrabold leading-[1.05] tracking-tight"
          >
            Every ball. <span className="text-[#34d399]">Live.</span>
          </h1>
          <p className="mt-4 max-w-md text-lg leading-relaxed text-white/90">
            A real-time T20 match experience with live scores,
            ball-by-ball updates and a vibrant fan community.
          </p>
          <p className="mt-2 max-w-md text-sm text-white/70">
            Simulated match · fictional teams and players.
          </p>
          <a
            href="/match/demo"
            onClick={(event) => {
              event.preventDefault();
              navigate("/match/demo");
            }}
            className="mt-7 inline-flex items-center gap-2.5 rounded-xl bg-[#10b981] px-7 py-3.5 text-lg font-extrabold text-[#04231a]"
          >
            <Play size={20} fill="currentColor" aria-hidden="true" />
            Watch live match
          </a>
        </div>
      </section>

      {/* Live match card */}
      {live.error && !scorecard ? (
        <ErrorCard message={live.error} onRetry={live.retry} />
      ) : scorecard && current && batting && other ? (
        <section
          aria-labelledby="live-match-heading"
          className="rounded-2xl border border-line bg-surface px-6 py-5 sm:px-8"
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <h2
              id="live-match-heading"
              className="inline-flex items-center gap-2.5 text-lg font-bold text-accentText"
            >
              <span
                aria-hidden="true"
                className={`h-3 w-3 rounded-full ${
                  live.status === "live" ? "live-dot bg-emerald2" : "bg-trophy"
                }`}
              />
              Live Match
            </h2>
            <span className="border-l border-line pl-4 text-muted">
              T20 (Simulated)
            </span>
            <span className="ml-auto font-medium text-muted">
              {batting} vs {other}
            </span>
          </div>

          <div className="mt-5 grid items-center gap-5 md:grid-cols-[1fr_auto_1fr]">
            <div className="flex items-center gap-4">
              <TeamCrest code={batting} size={72} />
              <div>
                <p className="text-2xl font-bold">{teamName(scorecard, batting)}</p>
                <p className="text-muted">{batting}</p>
              </div>
            </div>

            <div className="border-line text-left md:border-x md:px-10 md:text-center">
              <p className="text-5xl font-extrabold leading-none tracking-tight tabular-nums sm:text-6xl">
                {current.score}/{current.wickets}
                <span className="ml-3 align-middle text-2xl font-medium text-muted">
                  ({current.overs} ov)
                </span>
              </p>
              <p className="mt-2 text-lg text-muted">
                Run Rate{" "}
                <span className="font-extrabold text-accentText">
                  {current.runRate.toFixed(2)}
                </span>
                {current.target !== null && current.innings === 2 && (
                  <> · Target {current.target}</>
                )}
              </p>
            </div>

            <div className="flex items-center gap-4 md:justify-end">
              <TeamCrest code={other} size={72} />
              <div>
                <p className="text-2xl font-bold">{teamName(scorecard, other)}</p>
                <p className="text-muted">
                  {other}
                  {otherInn
                    ? ` · ${otherInn.score}/${otherInn.wickets} (${otherInn.overs} ov)`
                    : " • Yet to bat"}
                </p>
              </div>
            </div>
          </div>

          <div className="mt-6 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-line pt-5">
            <span className="text-muted">Last 6 deliveries</span>
            <LastSix balls={live.recentBalls} />
            {scorecard.match.result && (
              <span className="font-bold text-trophy">
                {scorecard.match.result}
              </span>
            )}
          </div>
        </section>
      ) : (
        <SkeletonCard label="Loading live score" />
      )}

      {/* Action rows */}
      <nav
        aria-label="Match actions"
        className="grid overflow-hidden rounded-2xl border border-line bg-surface md:grid-cols-3"
      >
        {ACTIONS.map(({ Icon, label, path }, index) => (
          <a
            key={label}
            href={path}
            onClick={(event) => {
              event.preventDefault();
              navigate(path);
            }}
            className={`flex items-center gap-4 px-7 py-6 text-xl font-bold transition-colors hover:bg-surface2 ${
              index > 0 ? "border-t border-line md:border-l md:border-t-0" : ""
            }`}
          >
            <Icon size={30} className="shrink-0 text-accentText" aria-hidden="true" />
            {label}
            <ChevronRight size={22} className="ml-auto text-muted" aria-hidden="true" />
          </a>
        ))}
      </nav>
    </div>
  );
}
