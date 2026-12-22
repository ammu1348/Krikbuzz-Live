import { Crown } from "lucide-react";
import type { LeaderboardEntry } from "../../../shared/types";
import { InitialAvatar } from "./art";

/**
 * Leaderboard table (mockup 3): pastel initial avatars, gold
 * points, leader crown. All values are the real API entries.
 */
export function LeaderboardTable({
  leaderboard,
  highlightUserId
}: {
  leaderboard: LeaderboardEntry[];
  highlightUserId?: string | null;
}) {
  if (leaderboard.length === 0) {
    return (
      <p className="py-4 text-muted">
        No settled predictions yet — be the first on the board.
      </p>
    );
  }
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left" style={{ minWidth: 560 }}>
        <caption className="sr-only">
          Prediction leaderboard, ranked by total points
        </caption>
        <thead>
          <tr className="bg-surface2 text-sm text-muted">
            <th scope="col" className="rounded-l-xl px-5 py-3.5 font-semibold">Rank</th>
            <th scope="col" className="px-5 py-3.5 font-semibold">Fan</th>
            <th scope="col" className="px-5 py-3.5 font-semibold">Points</th>
            <th scope="col" className="px-5 py-3.5 font-semibold">Correct</th>
            <th scope="col" className="rounded-r-xl px-5 py-3.5 font-semibold">Settled</th>
          </tr>
        </thead>
        <tbody>
          {leaderboard.map((entry) => (
            <tr
              key={entry.userId}
              className={`border-b border-line/60 ${
                entry.userId === highlightUserId ? "bg-emerald2/10" : ""
              }`}
            >
              <td className="px-5 py-3.5">
                <span
                  className={`inline-flex items-center gap-1.5 text-lg font-extrabold tabular-nums ${
                    entry.rank === 1 ? "text-trophy" : ""
                  }`}
                >
                  {entry.rank}
                  {entry.rank === 1 && (
                    <Crown size={16} className="text-trophy" aria-label="Leader" />
                  )}
                </span>
              </td>
              <td className="px-5 py-3.5">
                <span className="inline-flex items-center gap-3 font-semibold">
                  <InitialAvatar name={entry.name} size={38} />
                  {entry.name}
                  {entry.userId === highlightUserId && (
                    <span className="rounded-full bg-emerald2 px-2 py-0.5 text-xs font-extrabold text-accentInk">
                      You
                    </span>
                  )}
                </span>
              </td>
              <td className="px-5 py-3.5 text-lg font-extrabold tabular-nums text-trophy">
                {entry.totalPoints}
              </td>
              <td className="px-5 py-3.5 tabular-nums">{entry.correctCount}</td>
              <td className="px-5 py-3.5 tabular-nums">{entry.settledCount}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
