import type {
  BallEvent, BattingEntry, BowlingEntry, FallOfWicket, InningsScorecard
} from "../../../shared/types.js";
import { oversNotation, type PlayerInfo } from "./engine.js";

// The scorecard is always derived deterministically from persisted balls.
// An LLM never calculates scores or statistics.

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

export interface ScorecardContext {
  inningsNo: number;
  battingTeam: string;
  bowlingTeam: string;
  target: number | null;
  strikerId: string | null;
  nonStrikerId: string | null;
  bowlerId: string | null;
  isCurrentInnings: boolean;
}

export function buildInningsScorecard(
  balls: BallEvent[],
  players: PlayerInfo[],
  ctx: ScorecardContext
): InningsScorecard {
  const byId = new Map(players.map((p) => [p.id, p]));
  const inningsBalls = balls.filter((b) => b.innings === ctx.inningsNo);
  const last = inningsBalls[inningsBalls.length - 1];
  const score = last ? last.scoreAfter : 0;
  const wickets = last ? last.wicketsAfter : 0;
  const legalBalls = last ? last.legalBallsAfter : 0;

  // --- batting card: everyone who has come to the crease ---
  const appeared = new Set<string>();
  for (const ball of inningsBalls) {
    appeared.add(ball.batterId);
    appeared.add(ball.nonStrikerId);
  }
  if (ctx.isCurrentInnings) {
    if (ctx.strikerId) appeared.add(ctx.strikerId);
    if (ctx.nonStrikerId) appeared.add(ctx.nonStrikerId);
  }
  const batting: BattingEntry[] = players
    .filter((p) => p.teamCode === ctx.battingTeam && appeared.has(p.id))
    .sort((a, b) => a.battingOrder - b.battingOrder)
    .map((player) => {
      const faced = inningsBalls.filter((b) => b.batterId === player.id);
      // Balls faced excludes wides but includes no-balls, as in real cricket.
      const ballsFaced = faced.filter((b) => b.extrasType !== "wide").length;
      const runs = faced.reduce((sum, b) => sum + b.runsBat, 0);
      const dismissalBall = inningsBalls.find(
        (b) => b.isWicket && b.dismissedPlayerId === player.id
      );
      return {
        playerId: player.id,
        name: player.name,
        battingOrder: player.battingOrder,
        runs,
        balls: ballsFaced,
        fours: faced.filter((b) => b.runsBat === 4).length,
        sixes: faced.filter((b) => b.runsBat === 6).length,
        strikeRate: ballsFaced > 0 ? round2((runs / ballsFaced) * 100) : 0,
        out: Boolean(dismissalBall),
        dismissal: dismissalBall
          ? `b ${byId.get(dismissalBall.bowlerId)?.name ?? dismissalBall.bowlerId}`
          : null,
        isStriker: ctx.isCurrentInnings && ctx.strikerId === player.id,
        isNonStriker: ctx.isCurrentInnings && ctx.nonStrikerId === player.id
      };
    });

  // --- bowling figures ---
  const bowlerIds = [...new Set(inningsBalls.map((b) => b.bowlerId))];
  const bowling: BowlingEntry[] = bowlerIds
    .map((id) => byId.get(id))
    .filter((p): p is PlayerInfo => Boolean(p))
    .sort((a, b) => a.battingOrder - b.battingOrder)
    .map((player) => {
      const bowled = inningsBalls.filter((b) => b.bowlerId === player.id);
      const legal = bowled.filter((b) => b.isLegal).length;
      const runs = bowled.reduce((sum, b) => sum + b.totalRuns, 0);
      // A maiden is a completed over with zero total runs.
      let maidens = 0;
      for (let over = 1; over <= 20; over += 1) {
        const overBalls = bowled.filter((b) => b.over === over);
        if (
          overBalls.filter((b) => b.isLegal).length === 6 &&
          overBalls.reduce((sum, b) => sum + b.totalRuns, 0) === 0
        ) maidens += 1;
      }
      return {
        playerId: player.id,
        name: player.name,
        legalBalls: legal,
        overs: oversNotation(legal),
        maidens,
        runs,
        wickets: bowled.filter((b) => b.isWicket).length,
        economy: legal > 0 ? round2(runs / (legal / 6)) : 0
      };
    });

  const fallOfWickets: FallOfWicket[] = inningsBalls
    .filter((b) => b.isWicket)
    .map((b) => ({
      wicket: b.wicketsAfter,
      score: b.scoreAfter,
      overs: oversNotation(b.legalBallsAfter),
      playerId: b.dismissedPlayerId ?? b.batterId,
      playerName: byId.get(b.dismissedPlayerId ?? b.batterId)?.name ?? b.batterName
    }));

  // Current partnership: runs since the last wicket fell.
  const lastWicketIndex = inningsBalls.map((b) => b.isWicket).lastIndexOf(true);
  const partnershipBalls = inningsBalls.slice(lastWicketIndex + 1);

  const wides = inningsBalls.filter((b) => b.extrasType === "wide");
  const noBalls = inningsBalls.filter((b) => b.extrasType === "no_ball");
  const ballsLeft = 120 - legalBalls;
  const runsNeeded = ctx.target !== null ? ctx.target - score : null;

  const nameOf = (id: string | null) =>
    id ? { id, name: byId.get(id)?.name ?? id } : null;

  return {
    innings: ctx.inningsNo,
    battingTeam: ctx.battingTeam,
    bowlingTeam: ctx.bowlingTeam,
    score,
    wickets,
    legalBalls,
    overs: oversNotation(legalBalls),
    target: ctx.target,
    runRate: legalBalls > 0 ? round2(score / (legalBalls / 6)) : 0,
    requiredRunRate:
      ctx.inningsNo === 2 && runsNeeded !== null && runsNeeded > 0 && ballsLeft > 0
        ? round2(runsNeeded / (ballsLeft / 6))
        : null,
    extras: {
      wides: wides.length,
      wideRuns: wides.reduce((s, b) => s + b.extrasRuns, 0),
      noBalls: noBalls.length,
      noBallRuns: noBalls.reduce((s, b) => s + b.extrasRuns, 0),
      total: inningsBalls.reduce((s, b) => s + b.extrasRuns, 0)
    },
    batting,
    bowling,
    fallOfWickets,
    partnership: {
      runs: partnershipBalls.reduce((s, b) => s + b.totalRuns, 0),
      legalBalls: partnershipBalls.filter((b) => b.isLegal).length
    },
    striker: ctx.isCurrentInnings ? nameOf(ctx.strikerId) : null,
    nonStriker: ctx.isCurrentInnings ? nameOf(ctx.nonStrikerId) : null,
    bowler: ctx.isCurrentInnings ? nameOf(ctx.bowlerId) : null
  };
}
