import { useEffect, useState } from "react";
import {
  BarChart3,
  ClipboardList,
  MessageSquare,
  Sparkles,
  Users
} from "lucide-react";
import type { PublicUser } from "../../../shared/types";
import type { LiveMatch } from "../hooks/useLiveMatch";
import { navigate } from "../lib/router";
import {
  CommentaryList,
  CreaseRail,
  InningsTables,
  ScoreBanner
} from "../components/ScorePanel";
import { PredictionPanel } from "../components/PredictionPanel";
import { AskPanel } from "../components/AskPanel";
import { ChatPanel } from "../components/ChatPanel";
import { SummaryPanel } from "../components/SummaryPanel";
import { ErrorCard, SkeletonCard } from "../components/ui";

const TABS = [
  { id: "commentary", label: "Commentary", Icon: MessageSquare },
  { id: "scorecard", label: "Scorecard", Icon: ClipboardList },
  { id: "predictions", label: "Predictions", Icon: BarChart3 },
  { id: "chat", label: "Fan Chat", Icon: Users },
  { id: "ask", label: "Ask the Match", Icon: Sparkles }
] as const;

type TabId = (typeof TABS)[number]["id"];

function tabFromHash(): TabId {
  const hash = window.location.hash.replace("#", "");
  return TABS.some((tab) => tab.id === hash) ? (hash as TabId) : "commentary";
}

/**
 * Live match centre (mockup 2): stadium score banner, real tab
 * switching (deep-linkable via #commentary/#scorecard/
 * #predictions/#chat/#ask), commentary + crease rail, full
 * scorecard, and the existing prediction/chat/ask panels.
 */
export function MatchPage({
  live,
  user
}: {
  live: LiveMatch;
  user: PublicUser | null;
}) {
  const [tab, setTab] = useState<TabId>(() => tabFromHash());
  const [inningsShown, setInningsShown] = useState<number | null>(null);

  useEffect(() => {
    const sync = () => setTab(tabFromHash());
    window.addEventListener("hashchange", sync);
    window.addEventListener("popstate", sync);
    return () => {
      window.removeEventListener("hashchange", sync);
      window.removeEventListener("popstate", sync);
    };
  }, []);

  function selectTab(next: TabId) {
    setTab(next);
    navigate(`/match/demo#${next}`);
  }

  const scorecard = live.scorecard;
  const inningsList = scorecard?.innings ?? [];
  const shownInnings =
    inningsList.find((inn) => inn.innings === inningsShown) ??
    scorecard?.currentInnings;

  return (
    <div className="grid gap-0">
      <h1 className="sr-only">
        Live Match — Emerald City XI vs Harbor Royals, simulated T20
      </h1>

      {live.error && !scorecard ? (
        <ErrorCard message={live.error} onRetry={live.retry} />
      ) : scorecard ? (
        <ScoreBanner scorecard={scorecard} balls={live.recentBalls} />
      ) : (
        <SkeletonCard label="Loading live score" />
      )}
      {live.error && scorecard && (
        <p
          role="alert"
          className="mt-3 inline-block justify-self-start rounded-full border border-wicket px-4 py-1.5 text-sm text-wicket"
        >
          {live.error}
        </p>
      )}

      {/* Phase 9E wicket notifications: foreground only. Permission
          is asked only when enabling; a closed app gets nothing
          (no push server), and the label says so. */}
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <button
          type="button"
          aria-pressed={live.wicketNotifyEnabled}
          onClick={() => void live.toggleWicketNotifications()}
          className="rounded-full border border-line bg-surface px-4 py-1.5 text-sm font-semibold text-ivory/90 hover:border-emerald2"
        >
          Wicket alerts: {live.wicketNotifyEnabled ? "On" : "Off"}
        </button>
        <span className="text-sm text-muted">
          Alerts work while the app is open — this is not background
          push, so a closed app receives nothing.
        </span>
      </div>

      {/* Tabs */}
      <div
        role="tablist"
        aria-label="Match sections"
        className="no-scrollbar -mx-4 mt-2 flex overflow-x-auto border-b border-line px-4 sm:-mx-6 sm:px-6 lg:-mx-8 lg:px-8"
      >
        {TABS.map(({ id, label, Icon }) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              role="tab"
              id={`tab-${id}`}
              aria-selected={active}
              aria-controls={`panel-${id}`}
              onClick={() => selectTab(id)}
              className={`relative flex shrink-0 items-center gap-2.5 px-5 py-4 text-base transition-colors sm:px-7 ${
                active
                  ? "font-extrabold text-ivory"
                  : "font-medium text-muted hover:text-ivory"
              }`}
            >
              <Icon size={19} aria-hidden="true" />
              {label}
              {active && (
                <span
                  aria-hidden="true"
                  className="absolute inset-x-3 bottom-0 h-1 rounded-full bg-emerald2"
                />
              )}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`panel-${tab}`}
        aria-labelledby={`tab-${tab}`}
        className="pt-5"
      >
        {tab === "commentary" &&
          (scorecard ? (
            <div className="grid items-start gap-5 lg:grid-cols-[1.9fr_1fr]">
              <CommentaryList balls={live.recentBalls} scorecard={scorecard} />
              <CreaseRail
                scorecard={scorecard}
                onPredict={() => selectTab("predictions")}
              />
            </div>
          ) : (
            <SkeletonCard label="Loading commentary" />
          ))}

        {tab === "scorecard" &&
          (scorecard && shownInnings ? (
            <div className="grid gap-5">
              {inningsList.length > 1 && (
                <div className="flex flex-wrap gap-2" role="group" aria-label="Choose innings">
                  {inningsList.map((inn) => (
                    <button
                      key={inn.innings}
                      type="button"
                      aria-pressed={shownInnings.innings === inn.innings}
                      onClick={() => setInningsShown(inn.innings)}
                      className={`rounded-full px-4 py-2 font-semibold ${
                        shownInnings.innings === inn.innings
                          ? "bg-emerald2 text-accentInk"
                          : "border border-line text-muted hover:text-ivory"
                      }`}
                    >
                      Innings {inn.innings} · {inn.battingTeam} {inn.score}/
                      {inn.wickets}
                    </button>
                  ))}
                </div>
              )}
              <SummaryPanel
                refreshKey={`${scorecard.match.gameNo}-${scorecard.match.innings}-${scorecard.match.status}`}
                liveSummary={live.inningsSummary}
              />
              <InningsTables scorecard={scorecard} innings={shownInnings} />
            </div>
          ) : (
            <SkeletonCard label="Loading scorecard" />
          ))}

        {tab === "predictions" && (
          <div className="mx-auto w-full max-w-2xl">
            <PredictionPanel
              user={user}
              predictionWindow={live.predictionWindow}
              myPredictions={live.myPredictions}
              onPredictionSaved={(prediction) =>
                live.setMyPredictions((previous) => [prediction, ...previous])
              }
              onWindowStale={() => void live.refreshPredictionWindow()}
            />
          </div>
        )}

        {tab === "chat" && (
          <div className="mx-auto w-full max-w-2xl">
            <ChatPanel
              user={user}
              messages={live.chatMessages}
              onMessageApproved={(message) => live.mergeChatMessages([message])}
            />
          </div>
        )}

        {tab === "ask" && (
          <div className="mx-auto w-full max-w-2xl">
            <AskPanel />
          </div>
        )}
      </div>
    </div>
  );
}
