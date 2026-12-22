import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  CircleDot,
  Check,
  RefreshCw,
  Clock3,
  MessageSquareText,
  Play,
  ShieldAlert,
  Trophy,
  Users
} from "lucide-react";
import type { AdminMetrics, PublicUser } from "../../../shared/types";
import type { LiveMatch } from "../hooks/useLiveMatch";
import { authHeaders, unreachableMessage } from "../lib/api";
import { navigate } from "../lib/router";
import { StadiumBackdrop, TeamCrest } from "../components/art";
import {
  otherTeam,
  teamName
} from "../components/ScorePanel";
import { ErrorCard, SkeletonCard, primaryButtonClass } from "../components/ui";

/**
 * Admin console (mockup 5): simulator & system health with
 * REAL numbers only — database counts, the hub's live WebSocket
 * client count, and AI coverage computed from ai/template
 * counts. No fabricated latency/health, and no pause/stop
 * control: the demo must stay live during evaluation.
 */
export function AdminPage({
  user,
  live
}: {
  user: PublicUser | null;
  live: LiveMatch;
}) {
  const [metrics, setMetrics] = useState<AdminMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [simulateMessage, setSimulateMessage] = useState<string | null>(null);
  const [simulating, setSimulating] = useState(false);

  const loadMetrics = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/metrics", {
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error ?? "Metrics could not be loaded");
      }
      setMetrics(data.metrics as AdminMetrics);
    } catch (caught) {
      setError(unreachableMessage(caught, "Metrics could not be loaded"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (user?.role === "admin") void loadMetrics();
  }, [user, loadMetrics]);

  async function simulateOneBall() {
    setSimulating(true);
    setSimulateMessage(null);
    try {
      const res = await fetch("/api/matches/demo/simulate", {
        method: "POST",
        headers: authHeaders()
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error ?? "Simulate failed");
      }
      setSimulateMessage(
        `One extra delivery bowled (seq ${data.ball?.seq ?? "?"}). The live feed shows it immediately.`
      );
      void loadMetrics();
    } catch (caught) {
      setSimulateMessage(unreachableMessage(caught, "Simulate failed"));
    } finally {
      setSimulating(false);
    }
  }

  if (!user || user.role !== "admin") {
    return (
      <div className="mx-auto grid w-full max-w-lg gap-6 pt-6">
        <h1 className="text-4xl font-extrabold tracking-tight">
          Simulator &amp; system health
        </h1>
        <section className="rounded-2xl border border-line bg-surface p-6">
          <p className="flex items-center gap-2 text-lg font-bold">
            <ShieldAlert size={22} className="text-trophy" aria-hidden="true" />
            Admin access only
          </p>
          <p className="mt-2 text-muted">
            {user
              ? `You are signed in as ${user.name} (fan). This page needs an admin account.`
              : "You are not signed in. This page needs an admin account."}
          </p>
          {!user && (
            <a
              href="/auth"
              onClick={(event) => {
                event.preventDefault();
                navigate("/auth");
              }}
              className={`${primaryButtonClass} mt-5`}
            >
              Log in
            </a>
          )}
        </section>
      </div>
    );
  }

  const scorecard = live.scorecard;
  const current = scorecard?.currentInnings;
  const totalCommentary = metrics
    ? metrics.aiCommentary + metrics.templateCommentary
    : 0;
  const aiPct =
    metrics && totalCommentary > 0
      ? Math.round((metrics.aiCommentary / totalCommentary) * 100)
      : 0;
  const templatePct = totalCommentary > 0 ? 100 - aiPct : 0;

  const cards = metrics
    ? [
        {
          Icon: CircleDot,
          label: "Balls stored",
          value: metrics.balls.toLocaleString("en-IN")
        },
        {
          Icon: Trophy,
          label: "Games played",
          value: metrics.games.toLocaleString("en-IN")
        },
        {
          Icon: Users,
          label: "Connected fans",
          value: metrics.connectedFans.toLocaleString("en-IN")
        },
        {
          Icon: MessageSquareText,
          label: "AI commentary coverage",
          value: `${aiPct}%`
        }
      ]
    : [];

  const jobs = metrics
    ? [
        {
          name: "AI commentary generation",
          status: "Pending",
          Icon: Clock3,
          iconClass: "text-trophy",
          count: metrics.commentaryJobsPending.toLocaleString("en-IN"),
          countClass: ""
        },
        {
          name: "AI commentary generation",
          status: "Processing",
          Icon: RefreshCw,
          iconClass: "text-accentText",
          count: metrics.commentaryJobsProcessing.toLocaleString("en-IN"),
          countClass: ""
        },
        {
          name: "AI commentary generation",
          status: "Completed (AI applied)",
          Icon: Check,
          iconClass: "text-accentText",
          count: metrics.commentaryJobsCompleted.toLocaleString("en-IN"),
          countClass: ""
        },
        {
          name: "AI commentary generation",
          status: "Failed",
          Icon: AlertTriangle,
          iconClass: "text-wicket",
          count: metrics.commentaryJobsFailed.toLocaleString("en-IN"),
          countClass: "text-wicket"
        },
        {
          name: "Chat moderation events",
          status: "Recorded",
          Icon: Check,
          iconClass: "text-accentText",
          count: metrics.moderationEvents.toLocaleString("en-IN"),
          countClass: ""
        }
      ]
    : [];

  return (
    <div className="grid gap-5">
      {/* Heading row */}
      <div className="flex flex-wrap items-start gap-4">
        <div className="min-w-0 flex-1">
          <h1 className="text-4xl font-extrabold tracking-tight">
            Simulator &amp; system health
          </h1>
          <p className="mt-1.5 text-lg text-muted">
            Operations console for Krikbuzz Live simulated cricket matches
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-4">
          {metrics && (
            <span className="inline-flex items-center gap-2.5 font-medium">
              <span
                aria-hidden="true"
                className={`h-3 w-3 rounded-full ${
                  metrics.simulatorLive
                    ? "live-dot bg-emerald2"
                    : "bg-trophy"
                }`}
              />
              {metrics.simulatorLive
                ? "Simulator live"
                : "Simulator off (local setting)"}
            </span>
          )}
          <button
            type="button"
            onClick={() => void simulateOneBall()}
            disabled={simulating}
            className="inline-flex items-center gap-2 rounded-xl bg-emerald2 px-6 py-3 font-extrabold text-accentInk disabled:opacity-50"
          >
            <Play size={18} fill="currentColor" aria-hidden="true" />
            {simulating ? "Bowling…" : "Generate one delivery"}
          </button>
        </div>
      </div>
      {simulateMessage && (
        <p role="status" className="font-medium text-accentText">
          {simulateMessage}
        </p>
      )}

      {/* Score banner */}
      {scorecard && current && (
        <section
          aria-label="Current score"
          className="relative overflow-hidden rounded-2xl border border-line text-white"
        >
          <StadiumBackdrop />
          <div className="absolute inset-0 bg-gradient-to-r from-[#0f172a]/80 via-[#0f172a]/55 to-[#0f172a]/70" aria-hidden="true" />
          <div className="relative flex flex-wrap items-center gap-x-8 gap-y-4 px-6 py-6 sm:px-8">
            <div className="flex items-center gap-4">
              <TeamCrest code={current.battingTeam} size={60} />
              <div>
                <p className="text-xl font-bold">
                  {teamName(scorecard, current.battingTeam)}
                </p>
                <p className="text-white/80">{current.battingTeam}</p>
              </div>
            </div>
            <div className="flex items-center gap-6">
              <p className="text-6xl font-extrabold leading-none tracking-tight">
                {current.score}
                <span className="text-[#ff8a7a]">/{current.wickets}</span>
              </p>
              <div className="border-l border-[#334155] pl-6">
                <p className="text-2xl font-bold">{current.overs} ov</p>
                <p className="text-lg text-white/85">
                  RR {current.runRate.toFixed(2)}
                </p>
              </div>
            </div>
            <div className="ml-auto flex items-center gap-4 text-right">
              <div>
                <p className="text-xl font-bold">
                  {teamName(scorecard, otherTeam(current.battingTeam))}
                </p>
                <p className="text-white/80">{otherTeam(current.battingTeam)}</p>
              </div>
              <TeamCrest code={otherTeam(current.battingTeam)} size={60} />
            </div>
          </div>
        </section>
      )}

      {error ? (
        <ErrorCard message={error} onRetry={() => void loadMetrics()} />
      ) : metrics ? (
        <>
          {/* Metric cards */}
          <dl className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-4">
            {cards.map(({ Icon, label, value }) => (
              <div
                key={label}
                className="flex items-center gap-5 rounded-2xl border border-line bg-surface px-6 py-5"
              >
                <Icon size={38} className="shrink-0 text-accentText" aria-hidden="true" />
                <div>
                  <dt className="text-muted">{label}</dt>
                  <dd className="text-4xl font-extrabold tabular-nums">{value}</dd>
                </div>
              </div>
            ))}
          </dl>

          {/* Coverage bar */}
          <section
            aria-labelledby="coverage-heading"
            className="grid items-center gap-5 rounded-2xl border border-line bg-surface px-6 py-6 lg:grid-cols-[1fr_2.2fr]"
          >
            <div>
              <h2 id="coverage-heading" className="text-xl font-bold">
                AI commentary coverage
              </h2>
              <p className="mt-1 text-muted">
                Breakdown of commentary generated for deliveries
              </p>
            </div>
            <div>
              <div
                className="flex h-9 overflow-hidden rounded-lg text-sm font-extrabold"
                role="img"
                aria-label={`AI commentary ${aiPct} percent, template ${templatePct} percent`}
              >
                {totalCommentary > 0 ? (
                  <>
                    <div
                      className="flex items-center justify-center bg-[#10b981] text-[#04231a]"
                      style={{ width: `${aiPct}%` }}
                    >
                      {aiPct >= 8 ? `${aiPct}%` : ""}
                    </div>
                    <div
                      className="flex items-center justify-center bg-[#f2c94c] text-[#4a3403]"
                      style={{ width: `${templatePct}%` }}
                    >
                      {templatePct >= 8 ? `${templatePct}%` : ""}
                    </div>
                  </>
                ) : (
                  <div className="flex w-full items-center justify-center bg-surface2 text-muted">
                    No deliveries yet
                  </div>
                )}
              </div>
              <div className="mt-3 flex flex-wrap gap-x-10 gap-y-1.5">
                <span className="inline-flex items-center gap-2">
                  <span aria-hidden="true" className="h-3.5 w-3.5 rounded bg-[#10b981]" />
                  AI commentary – {aiPct}% (
                  {metrics.aiCommentary.toLocaleString("en-IN")} deliveries)
                </span>
                <span className="inline-flex items-center gap-2">
                  <span aria-hidden="true" className="h-3.5 w-3.5 rounded bg-[#f2c94c]" />
                  Template – {templatePct}% (
                  {metrics.templateCommentary.toLocaleString("en-IN")} deliveries)
                </span>
              </div>
            </div>
          </section>

          {/* Jobs */}
          <section aria-labelledby="jobs-heading">
            <h2 id="jobs-heading" className="text-2xl font-extrabold">
              Jobs
            </h2>
            <p className="mt-1 text-muted">
              Background processing for simulation content
            </p>
            <div className="mt-4 overflow-x-auto rounded-2xl border border-line bg-surface">
              <table className="w-full text-left" style={{ minWidth: 560 }}>
                <caption className="sr-only">Background job counts</caption>
                <thead>
                  <tr className="border-b border-line text-muted">
                    <th scope="col" className="px-6 py-3.5 font-semibold">Job</th>
                    <th scope="col" className="px-6 py-3.5 font-semibold">Status</th>
                    <th scope="col" className="px-6 py-3.5 font-semibold">Count</th>
                  </tr>
                </thead>
                <tbody>
                  {jobs.map((job) => (
                    <tr
                      key={`${job.name}-${job.status}`}
                      className="border-b border-line/60 last:border-0"
                    >
                      <th scope="row" className="px-6 py-4 font-medium">
                        {job.name}
                      </th>
                      <td className="px-6 py-4">
                        <span className="inline-flex items-center gap-2.5 font-medium">
                          <job.Icon
                            size={19}
                            className={job.iconClass}
                            aria-hidden="true"
                          />
                          {job.status}
                        </span>
                      </td>
                      <td
                        className={`px-6 py-4 text-lg font-extrabold tabular-nums ${job.countClass}`}
                      >
                        {job.count}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {metrics.lastCommentaryErrorCategory && (
              <p className="mt-4 text-sm text-muted">
                Last commentary job error:{" "}
                <span className="font-semibold text-wicket">
                  {metrics.lastCommentaryErrorCategory}
                </span>{" "}
                (category only — template lines stay visible while jobs
                retry)
              </p>
            )}
            {/* Phase 9C: aggregated security-event counters since
                process start. Counts only — no IPs, emails, tokens
                or payloads are stored or shown. */}
            <div className="mt-6 rounded-xl border border-line p-4">
              <h3 className="font-bold">Security events</h3>
              <p className="mt-1 text-sm text-muted">
                Aggregated counters since{" "}
                {new Date(metrics.securityEvents.since).toLocaleString()}{" "}
                (process start; reset on restart). Counts only — no
                personal data is recorded.
              </p>
              <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
                {[
                  ["Rejected auth", metrics.securityEvents.rejectedAuth],
                  ["Rate-limit events", metrics.securityEvents.rateLimit],
                  ["Unauthorized attempts", metrics.securityEvents.unauthorized],
                  ["Invalid requests", metrics.securityEvents.invalidRequests],
                  ["Rejected chat", metrics.securityEvents.rejectedChat],
                  ["WebSocket rejections", metrics.securityEvents.wsRejections]
                ].map(([label, value]) => (
                  <div key={label as string}>
                    <dt className="text-sm text-muted">{label}</dt>
                    <dd className="text-lg font-extrabold tabular-nums">
                      {(value as number).toLocaleString("en-IN")}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
            <p className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-muted">
              <span>
                Registered users {metrics.users.toLocaleString("en-IN")} ·
                Predictions {metrics.predictions.toLocaleString("en-IN")} (
                {metrics.settledPredictions.toLocaleString("en-IN")} settled) ·
                Approved chat messages{" "}
                {metrics.chatMessages.toLocaleString("en-IN")}
              </span>
              <button
                type="button"
                onClick={() => void loadMetrics()}
                disabled={loading}
                className="inline-flex items-center gap-1.5 font-bold text-accentText disabled:opacity-50"
              >
                <RefreshCw size={15} aria-hidden="true" />
                {loading ? "Refreshing…" : "Refresh metrics"}
              </button>
            </p>
          </section>
        </>
      ) : (
        <SkeletonCard label="Loading admin metrics" />
      )}
    </div>
  );
}
