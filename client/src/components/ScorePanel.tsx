import type {
  BallEvent,
  InningsScorecard,
  Scorecard
} from "../../../shared/types";
import { BallChip, LastSix, StadiumBackdrop, TeamCrest } from "./art";

/** Team display name for a code, from the real match summary. */
export function teamName(scorecard: Scorecard, code: string): string {
  return code === "EME" ? scorecard.match.teamA : scorecard.match.teamB;
}

export function otherTeam(code: string): string {
  return code === "EME" ? "HAR" : "EME";
}

/** Innings already completed for a team, if any (real scorecard). */
export function completedInnings(
  scorecard: Scorecard,
  code: string
): InningsScorecard | undefined {
  return scorecard.innings.find(
    (inn) => inn.battingTeam === code && inn.innings !== scorecard.currentInnings.innings
  );
}

/** Cricket over.ball label, e.g. last ball of over 9 is "8.6". */
export function overBallLabel(ball: BallEvent): string {
  if (ball.isLegal && ball.legalBallsAfter > 0) {
    const lb = ball.legalBallsAfter;
    return `${Math.floor((lb - 1) / 6)}.${((lb - 1) % 6) + 1}`;
  }
  // Wide / no-ball: legal count did not move.
  return `${ball.over - 1}.${ball.legalBallsAfter % 6}`;
}

function runRate(inn: InningsScorecard): string {
  return inn.runRate.toFixed(2);
}

/**
 * Stadium score banner (mockup 2/3/5): crests either side,
 * batting team + huge green score, centre T20/innings/run-rate
 * and last-6 chips, other team right ("Yet to bat" only when
 * that is really true; otherwise their real innings score).
 */
export function ScoreBanner({
  scorecard,
  balls,
  compact = false
}: {
  scorecard: Scorecard;
  balls: BallEvent[];
  compact?: boolean;
}) {
  const current = scorecard.currentInnings;
  const batting = current.battingTeam;
  const other = otherTeam(batting);
  const otherInn = completedInnings(scorecard, other);
  const match = scorecard.match;

  return (
    <section
      aria-label="Live score"
      className="relative overflow-hidden rounded-2xl border border-line text-white"
    >
      <StadiumBackdrop />
      <div className="absolute inset-0 bg-gradient-to-r from-[#0f172a]/80 via-[#0f172a]/55 to-[#0f172a]/70" aria-hidden="true" />
      <div
        className={`relative grid items-center gap-4 px-5 sm:px-8 ${
          compact ? "py-5" : "py-6 sm:py-8"
        } md:grid-cols-[1fr_auto_1fr]`}
      >
        {/* Batting team */}
        <div className="flex items-center gap-4">
          <TeamCrest code={batting} size={compact ? 56 : 76} />
          <div>
            <p className="text-base font-bold sm:text-lg">
              {teamName(scorecard, batting)} ({batting})
            </p>
            <p className="text-5xl font-extrabold leading-none tracking-tight tabular-nums text-[#34d399] sm:text-6xl">
              {current.score}
              <span className="text-white">/{current.wickets}</span>
            </p>
            <p className="mt-1.5 text-sm text-white/85">
              {current.overs} overs (of 20)
              {current.target !== null && current.innings === 2
                ? ` · Target ${current.target}`
                : ""}
            </p>
          </div>
        </div>

        {/* Centre */}
        <div className="text-left md:text-center">
          <span className="inline-block rounded-full bg-white/90 px-4 py-1 text-sm font-extrabold text-[#12212e]">
            T20
          </span>
          <p className="mt-2 font-bold">
            Innings {current.innings} of 2 · Game {match.gameNo}
          </p>
          <p className="mt-1 text-sm text-white/85">
            Current Run Rate{" "}
            <span className="text-base font-extrabold text-[#34d399]">
              {runRate(current)}
            </span>
            {current.requiredRunRate !== null && (
              <>
                {" "}· Required{" "}
                <span className="font-extrabold text-[#f2c94c]">
                  {current.requiredRunRate.toFixed(2)}
                </span>
              </>
            )}
          </p>
          {match.result ? (
            <p className="mt-2 font-bold text-[#f2c94c]">{match.result}</p>
          ) : (
            <p className="mt-3 flex flex-wrap items-center gap-2 text-sm text-white/85 md:justify-center">
              Last 6 deliveries: <LastSix balls={balls} />
            </p>
          )}
        </div>

        {/* Other team */}
        <div className="flex items-center gap-4 md:justify-end">
          <div className="md:text-right">
            <p className="text-base font-bold sm:text-lg">
              {teamName(scorecard, other)} ({other})
            </p>
            {otherInn ? (
              <>
                <p className="text-4xl font-extrabold leading-tight text-white/95 sm:text-5xl">
                  {otherInn.score}/{otherInn.wickets}
                </p>
                <p className="text-sm text-white/85">
                  {otherInn.overs} overs · Innings {otherInn.innings}
                </p>
              </>
            ) : (
              <p className="text-3xl font-extrabold leading-tight text-white/80 sm:text-4xl">
                Yet to bat
              </p>
            )}
          </div>
          <TeamCrest code={other} size={compact ? 56 : 76} />
        </div>
      </div>
    </section>
  );
}

/**
 * Live commentary list (mockup 2): over.ball, outcome circle,
 * commentary text, AI/Template label on the right. Newest first.
 * Not aria-live — announcing every ball would flood screen
 * readers; the header status announces connection changes.
 */
export function CommentaryList({
  balls,
  scorecard
}: {
  balls: BallEvent[];
  scorecard: Scorecard;
}) {
  const current = scorecard.currentInnings;
  const rows = balls.slice().reverse();
  return (
    <section
      aria-labelledby="commentary-heading"
      className="rounded-2xl border border-line bg-surface p-5 sm:p-6"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 id="commentary-heading" className="text-xl font-bold tracking-tight">
          Live Commentary
        </h2>
        <p className="text-sm tabular-nums text-muted">
          {current.battingTeam} {current.score}/{current.wickets} (
          {current.overs} ov)
          <span className="mx-2 text-line">|</span>
          CRR {runRate(current)}
        </p>
      </div>
      <p className="mt-1 text-sm text-muted">
        Template lines appear instantly; validated AI lines replace
        them a few minutes later — scroll down for older deliveries.
      </p>
      <ul className="mt-2 max-h-[44rem] divide-y divide-line/70 overflow-y-auto pr-1">
        {rows.map((ball) => (
          <li key={ball.seq} className="flex items-start gap-3 py-3.5 sm:gap-4">
            <span className="w-9 shrink-0 pt-1 text-right font-bold tabular-nums">
              {overBallLabel(ball)}
            </span>
            <BallChip ball={ball} shape="circle" sixGold />
            <p className="min-w-0 flex-1 leading-relaxed text-ivory/95">
              {ball.commentary ?? "—"}
            </p>
            <span
              className={`shrink-0 pt-1 text-sm ${
                ball.commentarySource === "ai"
                  ? "font-semibold text-accentText"
                  : "text-muted"
              }`}
              title={
                ball.commentarySource === "ai"
                  ? "AI commentary, validated against the ball facts"
                  : "Instant template commentary; an AI line may replace it"
              }
            >
              {ball.commentarySource === "ai" ? "AI" : "Template"}
            </span>
          </li>
        ))}
        {rows.length === 0 && (
          <li className="py-4 text-muted">Waiting for the next delivery…</li>
        )}
      </ul>
    </section>
  );
}

/** "At the Crease" + "Bowler" rail from the real scorecard. */
export function CreaseRail({
  scorecard,
  onPredict
}: {
  scorecard: Scorecard;
  onPredict: () => void;
}) {
  const current = scorecard.currentInnings;
  const batters = current.batting.filter((b) => b.isStriker || b.isNonStriker);
  // Striker first, like the mockup.
  batters.sort((a, b) => Number(b.isStriker) - Number(a.isStriker));
  const bowler = current.bowler
    ? current.bowling.find((b) => b.playerId === current.bowler?.id)
    : undefined;

  return (
    <section
      aria-labelledby="crease-heading"
      className="rounded-2xl border border-line bg-surface p-5 sm:p-6"
    >
      <h2 id="crease-heading" className="text-xl font-bold tracking-tight">
        At the Crease
      </h2>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-72 text-sm">
          <caption className="sr-only">Batters at the crease</caption>
          <thead>
            <tr className="text-right text-muted">
              <th scope="col" className="py-1 text-left font-medium">
                <span className="sr-only">Batter</span>
              </th>
              {["R", "B", "4s", "6s", "SR"].map((h) => (
                <th key={h} scope="col" className="py-1 pl-3 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {batters.map((batter) => (
              <tr key={batter.playerId} className="border-t border-line/60">
                <th scope="row" className="py-2.5 pr-2 text-left font-semibold">
                  <span className="inline-flex items-center gap-2">
                    {batter.isStriker && (
                      <span
                        aria-hidden="true"
                        className="live-dot h-2 w-2 rounded-full bg-emerald2"
                      />
                    )}
                    {batter.name}
                    {batter.isStriker ? " *" : ""}
                  </span>
                </th>
                <td className="py-2.5 pl-3 text-right font-bold tabular-nums">
                  {batter.runs}
                </td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{batter.balls}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{batter.fours}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{batter.sixes}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">
                  {batter.strikeRate.toFixed(1)}
                </td>
              </tr>
            ))}
            {batters.length === 0 && (
              <tr>
                <td colSpan={6} className="py-3 text-muted">
                  Innings break — batters to come.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <h3 className="mt-6 text-xl font-bold tracking-tight">Bowler</h3>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full min-w-72 text-sm">
          <caption className="sr-only">Current bowler</caption>
          <thead>
            <tr className="text-right text-muted">
              <th scope="col" className="py-1 text-left font-medium">
                <span className="sr-only">Bowler</span>
              </th>
              {["O", "M", "R", "W", "Econ"].map((h) => (
                <th key={h} scope="col" className="py-1 pl-3 font-medium">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {bowler ? (
              <tr className="border-t border-line/60">
                <th scope="row" className="py-2.5 pr-2 text-left font-semibold">
                  {bowler.name}
                </th>
                <td className="py-2.5 pl-3 text-right tabular-nums">{bowler.overs}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{bowler.maidens}</td>
                <td className="py-2.5 pl-3 text-right tabular-nums">{bowler.runs}</td>
                <td className="py-2.5 pl-3 text-right font-bold tabular-nums">
                  {bowler.wickets}
                </td>
                <td className="py-2.5 pl-3 text-right tabular-nums">
                  {bowler.economy.toFixed(2)}
                </td>
              </tr>
            ) : (
              <tr>
                <td colSpan={6} className="py-3 text-muted">
                  No bowler yet this innings.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <button
        type="button"
        onClick={onPredict}
        className="mt-6 flex w-full items-center justify-center gap-2 rounded-xl bg-emerald2 px-6 py-3.5 text-base font-extrabold text-accentInk"
      >
        Predict Next Over <span aria-hidden="true">→</span>
      </button>
      <p className="mt-3 text-center text-sm text-muted">
        Partnership {current.partnership.runs} off{" "}
        {current.partnership.legalBalls} balls
      </p>
    </section>
  );
}

/** Full batting + bowling tables for one innings (Scorecard tab). */
export function InningsTables({
  scorecard,
  innings
}: {
  scorecard: Scorecard;
  innings: InningsScorecard;
}) {
  return (
    <div className="grid gap-6">
      <section
        aria-label={`${teamName(scorecard, innings.battingTeam)} batting`}
        className="rounded-2xl border border-line bg-surface p-5 sm:p-6"
      >
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h3 className="text-lg font-bold">
            {teamName(scorecard, innings.battingTeam)} ({innings.battingTeam})
            — Innings {innings.innings}
          </h3>
          <p className="font-bold">
            {innings.score}/{innings.wickets}{" "}
            <span className="font-medium text-muted">
              ({innings.overs} ov) · CRR {runRate(innings)}
            </span>
          </p>
        </div>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full min-w-130 text-sm" style={{ minWidth: 520 }}>
            <caption className="sr-only">Batting scorecard</caption>
            <thead>
              <tr className="text-right text-muted">
                <th scope="col" className="py-1.5 text-left font-medium">Batter</th>
                {["R", "B", "4s", "6s", "SR"].map((h) => (
                  <th key={h} scope="col" className="py-1.5 pl-4 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {innings.batting.map((batter) => (
                <tr key={batter.playerId} className="border-t border-line/60">
                  <th scope="row" className="py-2.5 pr-3 text-left">
                    <span className="font-semibold">
                      {batter.name}
                      {batter.isStriker ? " *" : ""}
                    </span>
                    <span className="block text-xs font-normal text-muted">
                      {batter.out
                        ? (batter.dismissal ?? "out")
                        : batter.isStriker || batter.isNonStriker
                          ? "not out"
                          : "yet to bat"}
                    </span>
                  </th>
                  <td className="py-2.5 pl-4 text-right font-bold tabular-nums">{batter.runs}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{batter.balls}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{batter.fours}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{batter.sixes}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">
                    {batter.strikeRate.toFixed(1)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="mt-3 text-sm text-muted">
          Extras {innings.extras.total} (wides {innings.extras.wideRuns},
          no-balls {innings.extras.noBallRuns})
          {innings.fallOfWickets.length > 0 &&
            ` · Fall of wickets: ${innings.fallOfWickets
              .map((f) => `${f.wicket}-${f.score} (${f.playerName}, ${f.overs} ov)`)
              .join(", ")}`}
        </p>
      </section>

      <section
        aria-label={`${teamName(scorecard, innings.bowlingTeam)} bowling`}
        className="rounded-2xl border border-line bg-surface p-5 sm:p-6"
      >
        <h3 className="text-lg font-bold">
          {teamName(scorecard, innings.bowlingTeam)} ({innings.bowlingTeam})
          bowling
        </h3>
        <div className="mt-3 overflow-x-auto">
          <table className="w-full text-sm" style={{ minWidth: 480 }}>
            <caption className="sr-only">Bowling scorecard</caption>
            <thead>
              <tr className="text-right text-muted">
                <th scope="col" className="py-1.5 text-left font-medium">Bowler</th>
                {["O", "M", "R", "W", "Econ"].map((h) => (
                  <th key={h} scope="col" className="py-1.5 pl-4 font-medium">{h}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {innings.bowling.map((bowler) => (
                <tr key={bowler.playerId} className="border-t border-line/60">
                  <th scope="row" className="py-2.5 pr-3 text-left font-semibold">
                    {bowler.name}
                  </th>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{bowler.overs}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{bowler.maidens}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">{bowler.runs}</td>
                  <td className="py-2.5 pl-4 text-right font-bold tabular-nums">{bowler.wickets}</td>
                  <td className="py-2.5 pl-4 text-right tabular-nums">
                    {bowler.economy.toFixed(2)}
                  </td>
                </tr>
              ))}
              {innings.bowling.length === 0 && (
                <tr>
                  <td colSpan={6} className="py-3 text-muted">No overs bowled yet.</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
