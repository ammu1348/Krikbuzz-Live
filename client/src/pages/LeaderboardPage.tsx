import type { PublicUser } from "../../../shared/types";
import type { LiveMatch } from "../hooks/useLiveMatch";
import { navigate } from "../lib/router";
import { InitialAvatar, StadiumBackdrop, TeamCrest } from "../components/art";
import { LeaderboardTable } from "../components/LeaderboardPanel";

/**
 * Prediction leaderboard (mockup 3): stadium strip, top-3 cards
 * and your points/rank — all from the real leaderboard entries.
 * Signed-out / unranked states are shown honestly.
 */
export function LeaderboardPage({
  live,
  user
}: {
  live: LiveMatch;
  user: PublicUser | null;
}) {
  const top3 = live.leaderboard.slice(0, 3);
  const mine = user
    ? live.leaderboard.find((entry) => entry.userId === user.id)
    : undefined;

  return (
    <div className="grid gap-6">
      {/* Stadium strip */}
      <section
        aria-label="Emerald City XI versus Harbor Royals, simulated T20"
        className="relative overflow-hidden rounded-2xl border border-line text-white"
      >
        <StadiumBackdrop />
        <div className="absolute inset-0 bg-[#0f172a]/55" aria-hidden="true" />
        <div className="relative flex items-center justify-between gap-4 px-5 py-6 sm:px-8">
          <div className="flex items-center gap-3.5">
            <TeamCrest code="EME" size={56} />
            <div>
              <p className="text-lg font-bold leading-tight sm:text-xl">
                Emerald City XI
              </p>
              <p className="text-white/80">(EME)</p>
            </div>
          </div>
          <div className="hidden text-center sm:block">
            <span className="inline-block rounded-full bg-[#10b981] px-5 py-1.5 font-extrabold text-[#04231a]">
              Simulated T20
            </span>
            <p className="mt-2 font-medium text-white/90">EME vs HAR</p>
          </div>
          <div className="flex items-center gap-3.5 text-right">
            <div>
              <p className="text-lg font-bold leading-tight sm:text-xl">
                Harbor Royals
              </p>
              <p className="text-white/80">(HAR)</p>
            </div>
            <TeamCrest code="HAR" size={56} />
          </div>
        </div>
      </section>

      <div>
        <h1 className="text-4xl font-extrabold tracking-tight sm:text-5xl">
          Prediction leaderboard
        </h1>
        <p className="mt-2 text-lg text-muted">
          Points: Exact bucket +10, adjacent bucket +3
        </p>
      </div>

      {/* Top 3 + your card */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-[1fr_1fr_1fr_1.15fr]">
        {top3.map((entry) => (
          <div
            key={entry.userId}
            className={`flex items-center gap-3.5 rounded-2xl border bg-surface px-5 py-5 ${
              entry.rank === 1 ? "border-trophy" : "border-line"
            }`}
          >
            <span
              className={`text-2xl font-extrabold tabular-nums ${
                entry.rank === 1 ? "text-trophy" : "text-muted"
              }`}
            >
              {entry.rank}
            </span>
            <InitialAvatar name={entry.name} size={46} />
            <span className="min-w-0 flex-1 truncate text-lg font-bold">
              {entry.name}
            </span>
            <span className="text-2xl font-extrabold tabular-nums text-trophy">
              {entry.totalPoints}
              <span className="ml-1 text-sm font-bold">pts</span>
            </span>
          </div>
        ))}
        {top3.length === 0 && (
          <div className="rounded-2xl border border-line bg-surface px-5 py-5 text-muted sm:col-span-2 xl:col-span-3">
            No settled predictions yet — the top spots are open.
          </div>
        )}

        <div className="flex items-center rounded-2xl border border-emerald2/70 bg-surface px-6 py-4">
          {mine ? (
            <>
              <div className="flex-1">
                <p className="font-semibold text-muted">Your points</p>
                <p className="text-5xl font-extrabold leading-tight text-accentText">
                  {mine.totalPoints}
                </p>
              </div>
              <div className="border-l border-line pl-6">
                <p className="font-semibold text-muted">Your rank</p>
                <p className="text-5xl font-extrabold leading-tight text-trophy">
                  #{mine.rank}
                </p>
              </div>
            </>
          ) : (
            <div>
              <p className="font-semibold text-muted">Your points</p>
              <p className="mt-1 text-lg font-bold">
                {user ? "No settled predictions yet" : "Log in to join the board"}
              </p>
              <a
                href={user ? "/match/demo#predictions" : "/auth"}
                onClick={(event) => {
                  event.preventDefault();
                  navigate(user ? "/match/demo#predictions" : "/auth");
                }}
                className="mt-1 inline-block font-bold text-accentText underline"
              >
                {user ? "Predict the next over" : "Log in / Sign up"}
              </a>
            </div>
          )}
        </div>
      </div>

      {/* Full table */}
      <section
        aria-label="Full leaderboard"
        className="rounded-2xl border border-line bg-surface p-3 sm:p-4"
      >
        <LeaderboardTable
          leaderboard={live.leaderboard}
          highlightUserId={user?.id}
        />
      </section>
    </div>
  );
}
