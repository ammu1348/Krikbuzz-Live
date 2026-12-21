// Pure cricket engine for the simulated T20 match.
//
// This file has no database and no timers: given a state and one delivery
// outcome it returns the ball record and the next state. That makes every
// cricket rule unit-testable with fixed outcomes (no randomness in tests).
//
// Documented simplifications (also in README/ARCHITECTURE):
//   * A wide always adds exactly 1 run and never changes strike.
//   * A no-ball adds 1 extra run plus any runs off the bat (0/1/2/4).
//     There is no free-hit.
//   * A wicket is a generic dismissal credited to the bowler; the new
//     batter takes the striker's end (no run-out crossing logic).
//   * Five bowlers (batting orders 7-11) rotate, max 4 overs each,
//     never two overs in a row.
//   * The team batting first alternates each new game cycle.

export interface PlayerInfo {
  id: string;
  teamCode: string;
  name: string;
  role: string;
  battingOrder: number;
}

export type Squads = Record<string, PlayerInfo[]>;

export type DeliveryOutcome =
  | { kind: "runs"; runs: 0 | 1 | 2 | 3 | 4 | 6 }
  | { kind: "wicket" }
  | { kind: "wide" }
  | { kind: "no_ball"; batRuns: 0 | 1 | 2 | 4 };

export interface EngineState {
  matchId: string;
  gameNo: number;
  inningsNo: 1 | 2;
  battingTeam: string;
  bowlingTeam: string;
  strikerId: string;
  nonStrikerId: string;
  bowlerId: string;
  nextBatterOrder: number;
  legalBalls: number;
  score: number;
  wickets: number;
  target: number | null;
  status: "live" | "innings_break" | "completed";
  /** Deliveries bowled in the current over, including wides/no-balls. */
  deliveriesInOver: number;
  /** Legal balls bowled this innings, per bowler id. */
  bowlerLegalBalls: Record<string, number>;
  /** Bowler of the previous over (cannot bowl consecutive overs). */
  lastBowlerId: string | null;
  winnerTeam: string | null;
  resultText: string | null;
}

export interface BallRecord {
  matchId: string;
  gameNo: number;
  inningsNo: number;
  overNo: number;
  deliveryNoInOver: number;
  legalBallNoInOver: number | null;
  batterId: string;
  nonStrikerId: string;
  bowlerId: string;
  runsBat: number;
  extrasType: "wide" | "no_ball" | null;
  extrasRuns: number;
  totalRuns: number;
  isLegal: boolean;
  isWicket: boolean;
  wicketType: string | null;
  dismissedPlayerId: string | null;
  scoreAfter: number;
  wicketsAfter: number;
  legalBallsAfter: number;
}

export interface TransitionInfo {
  startedGame: boolean;
  startedInnings: boolean;
  endedInnings: boolean;
  endedMatch: boolean;
}

export const MAX_LEGAL_BALLS = 120; // 20 overs
export const MAX_WICKETS = 10;
export const MAX_OVERS_PER_BOWLER = 4;

/** Cricket over notation: 75 legal balls -> "12.3" (never decimal overs). */
export function oversNotation(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

function squad(squads: Squads, teamCode: string): PlayerInfo[] {
  const players = [...(squads[teamCode] ?? [])].sort(
    (a, b) => a.battingOrder - b.battingOrder
  );
  if (players.length !== 11) {
    throw new Error(`Team ${teamCode} must have exactly 11 players`);
  }
  return players;
}

function playerAtOrder(squads: Squads, teamCode: string, order: number): PlayerInfo {
  const player = squad(squads, teamCode).find((p) => p.battingOrder === order);
  if (!player) throw new Error(`No player at batting order ${order} for ${teamCode}`);
  return player;
}

/** The five designated bowlers are batting orders 7-11. */
export function bowlersOf(squads: Squads, teamCode: string): PlayerInfo[] {
  return squad(squads, teamCode).filter((p) => p.battingOrder >= 7);
}

function freshInnings(
  base: EngineState,
  squads: Squads,
  inningsNo: 1 | 2,
  battingTeam: string,
  bowlingTeam: string,
  target: number | null
): EngineState {
  return {
    ...base,
    inningsNo,
    battingTeam,
    bowlingTeam,
    strikerId: playerAtOrder(squads, battingTeam, 1).id,
    nonStrikerId: playerAtOrder(squads, battingTeam, 2).id,
    bowlerId: bowlersOf(squads, bowlingTeam)[0].id,
    nextBatterOrder: 3,
    legalBalls: 0,
    score: 0,
    wickets: 0,
    target,
    status: "live",
    deliveriesInOver: 0,
    bowlerLegalBalls: {},
    lastBowlerId: null,
    winnerTeam: null,
    resultText: null
  };
}

/**
 * If the previous innings/match has ended, roll into the next innings or
 * the next game cycle BEFORE bowling, so the live feed never has a gap
 * longer than one simulator interval. `seq` lives in the database and
 * keeps increasing across these transitions.
 */
export function prepareForDelivery(state: EngineState, squads: Squads): {
  state: EngineState;
  startedGame: boolean;
  startedInnings: boolean;
} {
  if (state.status === "innings_break") {
    // Innings 2: teams swap, target was stored when innings 1 ended.
    const next = freshInnings(
      state, squads, 2, state.bowlingTeam, state.battingTeam, state.target
    );
    return { state: next, startedGame: false, startedInnings: true };
  }
  if (state.status === "completed") {
    // New game cycle. Alternate which team bats first each game:
    // odd games EME bats first, even games HAR bats first.
    const gameNo = state.gameNo + 1;
    const teams = Object.keys(squads).sort(); // ["EME", "HAR"]
    const battingFirst = gameNo % 2 === 1 ? teams[0] : teams[1];
    const bowlingFirst = battingFirst === teams[0] ? teams[1] : teams[0];
    const next = freshInnings(
      { ...state, gameNo }, squads, 1, battingFirst, bowlingFirst, null
    );
    return { state: next, startedGame: true, startedInnings: true };
  }
  return { state, startedGame: false, startedInnings: false };
}

function chooseNextBowler(state: EngineState, squads: Squads): string {
  const eligible = bowlersOf(squads, state.bowlingTeam)
    .filter((p) => p.id !== state.lastBowlerId)
    .filter(
      (p) => (state.bowlerLegalBalls[p.id] ?? 0) < MAX_OVERS_PER_BOWLER * 6
    )
    .sort((a, b) => {
      const ballsDiff =
        (state.bowlerLegalBalls[a.id] ?? 0) - (state.bowlerLegalBalls[b.id] ?? 0);
      return ballsDiff !== 0 ? ballsDiff : a.battingOrder - b.battingOrder;
    });
  if (eligible.length === 0) {
    throw new Error("No eligible bowler: rotation rules cannot be satisfied");
  }
  return eligible[0].id;
}

function teamName(teamCode: string): string {
  return teamCode === "EME" ? "Emerald City XI" : "Harbor Royals";
}

/** Apply one delivery. Pure: inputs are not mutated. */
export function applyDelivery(
  input: EngineState,
  outcome: DeliveryOutcome,
  squads: Squads
): { ball: BallRecord; nextState: EngineState; transition: TransitionInfo } {
  const prepared = prepareForDelivery(input, squads);
  const state: EngineState = {
    ...prepared.state,
    bowlerLegalBalls: { ...prepared.state.bowlerLegalBalls }
  };

  const isLegal = outcome.kind === "runs" || outcome.kind === "wicket";
  const isWicket = outcome.kind === "wicket";
  const runsBat =
    outcome.kind === "runs" ? outcome.runs :
    outcome.kind === "no_ball" ? outcome.batRuns : 0;
  const extrasType =
    outcome.kind === "wide" ? "wide" :
    outcome.kind === "no_ball" ? "no_ball" : null;
  const extrasRuns = extrasType ? 1 : 0;
  const totalRuns = runsBat + extrasRuns;

  const ball: BallRecord = {
    matchId: state.matchId,
    gameNo: state.gameNo,
    inningsNo: state.inningsNo,
    overNo: Math.floor(state.legalBalls / 6) + 1,
    deliveryNoInOver: state.deliveriesInOver + 1,
    legalBallNoInOver: isLegal ? (state.legalBalls % 6) + 1 : null,
    batterId: state.strikerId,
    nonStrikerId: state.nonStrikerId,
    bowlerId: state.bowlerId,
    runsBat,
    extrasType,
    extrasRuns,
    totalRuns,
    isLegal,
    isWicket,
    wicketType: isWicket ? "bowled_or_caught" : null,
    dismissedPlayerId: isWicket ? state.strikerId : null,
    scoreAfter: state.score + totalRuns,
    wicketsAfter: state.wickets + (isWicket ? 1 : 0),
    legalBallsAfter: state.legalBalls + (isLegal ? 1 : 0)
  };

  // --- update the running state ---
  state.score = ball.scoreAfter;
  state.wickets = ball.wicketsAfter;
  state.legalBalls = ball.legalBallsAfter;
  state.deliveriesInOver += 1;
  if (isLegal) {
    state.bowlerLegalBalls[state.bowlerId] =
      (state.bowlerLegalBalls[state.bowlerId] ?? 0) + 1;
  }

  // Strike rotation: odd runs off the bat swap the batters.
  // (A wide never swaps in this simplified model.)
  if (runsBat % 2 === 1) {
    [state.strikerId, state.nonStrikerId] = [state.nonStrikerId, state.strikerId];
  }

  // New batter comes in at the striker's end after a wicket.
  if (isWicket && state.wickets < MAX_WICKETS) {
    state.strikerId = playerAtOrder(
      squads, state.battingTeam, state.nextBatterOrder
    ).id;
    state.nextBatterOrder += 1;
  }

  const overComplete = isLegal && state.legalBalls % 6 === 0;
  const inningsOversDone = state.legalBalls >= MAX_LEGAL_BALLS;
  const allOut = state.wickets >= MAX_WICKETS;
  const chaseDone =
    state.inningsNo === 2 && state.target !== null && state.score >= state.target;

  let endedInnings = false;
  let endedMatch = false;

  if (state.inningsNo === 1 && (inningsOversDone || allOut)) {
    endedInnings = true;
    state.status = "innings_break";
    state.target = state.score + 1;
  } else if (state.inningsNo === 2 && (chaseDone || inningsOversDone || allOut)) {
    endedInnings = true;
    endedMatch = true;
    state.status = "completed";
    const target = state.target ?? state.score + 1;
    if (state.score >= target) {
      state.winnerTeam = state.battingTeam;
      const wicketsLeft = MAX_WICKETS - state.wickets;
      state.resultText =
        `${teamName(state.battingTeam)} won by ${wicketsLeft} ` +
        `${wicketsLeft === 1 ? "wicket" : "wickets"}`;
    } else if (state.score === target - 1) {
      state.winnerTeam = null;
      state.resultText = "Match tied";
    } else {
      state.winnerTeam = state.bowlingTeam;
      const margin = target - 1 - state.score;
      state.resultText =
        `${teamName(state.bowlingTeam)} won by ${margin} ` +
        `${margin === 1 ? "run" : "runs"}`;
    }
  } else if (overComplete) {
    // End of over: batters swap ends and a different bowler bowls next.
    [state.strikerId, state.nonStrikerId] = [state.nonStrikerId, state.strikerId];
    state.lastBowlerId = state.bowlerId;
    state.bowlerId = chooseNextBowler(state, squads);
    state.deliveriesInOver = 0;
  }

  return {
    ball,
    nextState: state,
    transition: {
      startedGame: prepared.startedGame,
      startedInnings: prepared.startedInnings,
      endedInnings,
      endedMatch
    }
  };
}

/**
 * Weighted random outcome. `random` is injectable so tests can pass a
 * fixed function. Probabilities: dot 32%, 1 run 34%, 2 runs 8%,
 * 3 runs 1%, four 11%, six 6%, wicket 5%, wide 2%, no-ball 1%.
 */
export function randomOutcome(random: () => number = Math.random): DeliveryOutcome {
  const roll = random();
  if (roll < 0.32) return { kind: "runs", runs: 0 };
  if (roll < 0.66) return { kind: "runs", runs: 1 };
  if (roll < 0.74) return { kind: "runs", runs: 2 };
  if (roll < 0.75) return { kind: "runs", runs: 3 };
  if (roll < 0.86) return { kind: "runs", runs: 4 };
  if (roll < 0.92) return { kind: "runs", runs: 6 };
  if (roll < 0.97) return { kind: "wicket" };
  if (roll < 0.99) return { kind: "wide" };
  const batRoll = random();
  const batRuns = batRoll < 0.6 ? 0 : batRoll < 0.85 ? 1 : batRoll < 0.95 ? 2 : 4;
  return { kind: "no_ball", batRuns: batRuns as 0 | 1 | 2 | 4 };
}
