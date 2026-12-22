import { useCallback, useEffect, useState } from "react";
import { ListOrdered, Sparkles } from "lucide-react";
import type { InningsSummary } from "../../../shared/types";
import { unreachableMessage } from "../lib/api";
import { Card, SkeletonCard } from "./ui";

/**
 * Phase 9 bonus: latest completed innings summary, shown on the
 * Scorecard tab. The server computes the facts deterministically;
 * the label says honestly whether the wording is validated AI
 * rewording or the template from the same facts. Public read — no
 * login needed, like the leaderboard.
 */
export function SummaryPanel({
  refreshKey,
  liveSummary
}: {
  refreshKey: string;
  liveSummary?: InningsSummary | null;
}) {
  const [summary, setSummary] = useState<InningsSummary | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const response = await fetch("/api/matches/demo/summary");
      if (!response.ok) {
        throw new Error("Could not load the innings summary.");
      }
      const data = (await response.json()) as {
        summary: InningsSummary | null;
      };
      setSummary(data.summary);
      setLoaded(true);
    } catch (loadError) {
      setError(
        unreachableMessage(loadError, "Could not load the innings summary.")
      );
      setLoaded(true);
    }
  }, []);

  // A summary pushed over WebSocket (async generation on innings
  // finish) replaces the panel content without a refetch.
  useEffect(() => {
    if (liveSummary) {
      setSummary(liveSummary);
      setLoaded(true);
      setError(null);
    }
  }, [liveSummary]);

  // Refetch when the game/innings changes so a newly completed
  // innings replaces the previous summary without a page reload.
  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  if (!loaded) return <SkeletonCard label="Loading innings summary" />;

  return (
    <Card labelledBy="summary-title">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2
          id="summary-title"
          className="flex items-center gap-2 text-xl font-bold tracking-tight"
        >
          <Sparkles size={20} aria-hidden="true" className="text-accentText" />
          Innings summary
        </h2>
        {summary && (
          <span
            title={
              summary.source === "ai"
                ? "AI rewording, validated against the innings facts"
                : "Template summary built from the innings facts"
            }
            className="rounded-full border border-line px-3 py-1 text-xs font-bold uppercase tracking-wide text-muted"
          >
            {summary.source === "ai" ? "AI" : "Template"}
          </span>
        )}
      </div>

      {error ? (
        <div className="mt-4">
          <p role="alert" className="text-muted">
            {error}
          </p>
          <button
            type="button"
            onClick={() => void load()}
            className="mt-3 rounded-full bg-emerald2 px-4 py-2 font-semibold text-accentInk"
          >
            Retry
          </button>
        </div>
      ) : summary ? (
        <>
          <p className="mt-2 text-sm font-semibold text-muted">
            Game {summary.gameNo} · Innings {summary.innings} ·{" "}
            {summary.battingTeam} {summary.score}/{summary.wickets} (
            {summary.overs} overs)
          </p>
          <ol className="mt-4 grid gap-3">
            {summary.highlights.map((highlight, index) => (
              <li
                key={index}
                className="flex items-start gap-3 rounded-xl border border-line bg-surface px-4 py-3"
              >
                <span
                  aria-hidden="true"
                  className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald2 text-sm font-extrabold text-accentInk"
                >
                  {index + 1}
                </span>
                <span className="leading-relaxed">{highlight}</span>
              </li>
            ))}
          </ol>
          <p className="mt-3 flex items-center gap-2 text-xs text-muted">
            <ListOrdered size={14} aria-hidden="true" />
            Three highlights from the completed innings. Numbers come
            from the match database, never from the AI.
          </p>
        </>
      ) : (
        <p className="mt-4 text-muted">
          No completed innings yet. The summary appears here after the
          first innings finishes.
        </p>
      )}
    </Card>
  );
}
