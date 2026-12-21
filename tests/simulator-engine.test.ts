import { describe, expect, it } from "vitest";
import {
  applyDelivery,
  oversNotation,
  randomOutcome,
  type DeliveryOutcome,
  type EngineState,
  type PlayerInfo,
  type Squads
} from "../server/src/simulator/engine";
import { templateCommentary } from "../server/src/simulator/commentary";

function makeSquads(): Squads {
  const squads: Squads = {};
  for (const team of ["EME", "HAR"]) {
    squads[team] = Array.from({ length: 11 }, (_, i): PlayerInfo => ({
      id: `${team.toLowerCase()}-${i + 1}`,
      teamCode: team,
      name: `${team} Player ${i + 1}`,
      role: i + 1 >= 7 ? "bowler" : "batter",
      battingOrder: i + 1
    }));
  }
  return squads;
}

const squads = makeSquads();

function freshState(overrides: Partial<EngineState> = {}): EngineState {
  return {
    matchId: "demo",
    gameNo: 1,
    inningsNo: 1,
    battingTeam: "EME",
    bowlingTeam: "HAR",
    strikerId: "eme-1",
    nonStrikerId: "eme-2",
    bowlerId: "har-7",
    nextBatterOrder: 3,
    legalBalls: 0,
    score: 0,
    wickets: 0,
    target: null,
    status: "live",
    deliveriesInOver: 0,
    bowlerLegalBalls: {},
    lastBowlerId: null,
    winnerTeam: null,
    resultText: null,
    ...overrides
  };
}

function play(
  state: EngineState,
  outcomes: DeliveryOutcome[]
): { state: EngineState; balls: ReturnType<typeof applyDelivery>["ball"][] } {
  const balls = [];
  let current = state;
  for (const outcome of outcomes) {
    const result = applyDelivery(current, outcome, squads);
    balls.push(result.ball);
    current = result.nextState;
  }
  return { state: current, balls };
}

const dot: DeliveryOutcome = { kind: "runs", runs: 0 };
const one: DeliveryOutcome = { kind: "runs", runs: 1 };
const wicket: DeliveryOutcome = { kind: "wicket" };

describe("overs notation", () => {
  it("uses cricket notation, never decimal overs", () => {
    expect(oversNotation(0)).toBe("0.0");
    expect(oversNotation(6)).toBe("1.0");
    expect(oversNotation(75)).toBe("12.3");
    expect(oversNotation(120)).toBe("20.0");
  });
});

describe("strike rotation", () => {
  it("odd runs swap strike, even runs keep it", () => {
    const afterOne = applyDelivery(freshState(), one, squads);
    expect(afterOne.nextState.strikerId).toBe("eme-2");
    const afterTwo = applyDelivery(
      freshState(), { kind: "runs", runs: 2 }, squads
    );
    expect(afterTwo.nextState.strikerId).toBe("eme-1");
  });

  it("end of over swaps strike and changes the bowler", () => {
    const { state } = play(freshState(), [dot, dot, dot, dot, dot, dot]);
    expect(state.legalBalls).toBe(6);
    expect(state.strikerId).toBe("eme-2");
    expect(state.bowlerId).not.toBe("har-7");
    expect(state.deliveriesInOver).toBe(0);
  });
});

describe("extras", () => {
  it("wide adds 1 run but is not a legal ball and keeps strike", () => {
    const { ball, nextState } = applyDelivery(
      freshState(), { kind: "wide" }, squads
    );
    expect(ball.isLegal).toBe(false);
    expect(ball.legalBallNoInOver).toBeNull();
    expect(ball.totalRuns).toBe(1);
    expect(nextState.legalBalls).toBe(0);
    expect(nextState.score).toBe(1);
    expect(nextState.strikerId).toBe("eme-1");
    expect(nextState.deliveriesInOver).toBe(1);
  });

  it("no-ball adds 1 extra plus bat runs and is not a legal ball", () => {
    const { ball, nextState } = applyDelivery(
      freshState(), { kind: "no_ball", batRuns: 1 }, squads
    );
    expect(ball.isLegal).toBe(false);
    expect(ball.runsBat).toBe(1);
    expect(ball.extrasRuns).toBe(1);
    expect(ball.totalRuns).toBe(2);
    expect(nextState.legalBalls).toBe(0);
    // Odd bat runs still rotate strike.
    expect(nextState.strikerId).toBe("eme-2");
  });

  it("an over with a wide needs 7 deliveries for 6 legal balls", () => {
    const { state, balls } = play(freshState(), [
      { kind: "wide" }, dot, dot, dot, dot, dot, dot
    ]);
    expect(state.legalBalls).toBe(6);
    expect(balls[6].deliveryNoInOver).toBe(7);
    expect(balls[6].legalBallNoInOver).toBe(6);
  });
});

describe("wickets and batting order", () => {
  it("new batter comes in in batting order", () => {
    const first = applyDelivery(freshState(), wicket, squads);
    expect(first.ball.dismissedPlayerId).toBe("eme-1");
    expect(first.nextState.strikerId).toBe("eme-3");
    expect(first.nextState.nextBatterOrder).toBe(4);
    const second = applyDelivery(first.nextState, wicket, squads);
    expect(second.nextState.strikerId).toBe("eme-4");
  });

  it("all out ends innings 1 and sets the target", () => {
    // 10 wickets, spread so no over-end strike swap hides the order:
    // wickets fall on legal balls; after 6 the over ends and strike swaps,
    // but the innings still ends at the 10th wicket.
    const { state } = play(freshState({ score: 87 }), Array(10).fill(wicket));
    expect(state.wickets).toBe(10);
    expect(state.status).toBe("innings_break");
    expect(state.target).toBe(88);
  });
});

describe("innings switch and chase", () => {
  it("next delivery after the break starts innings 2 with swapped teams", () => {
    const breakState = freshState({
      status: "innings_break", score: 150, wickets: 6,
      legalBalls: 120, target: 151
    });
    const { ball, nextState, transition } = applyDelivery(breakState, one, squads);
    expect(transition.startedInnings).toBe(true);
    expect(ball.inningsNo).toBe(2);
    expect(nextState.battingTeam).toBe("HAR");
    expect(nextState.bowlingTeam).toBe("EME");
    expect(nextState.target).toBe(151);
    expect(nextState.score).toBe(1);
    expect(nextState.strikerId).toBe("har-2"); // swapped after the single
  });

  it("chase ends as soon as the target is reached, win by wickets", () => {
    const chasing = freshState({
      inningsNo: 2, battingTeam: "HAR", bowlingTeam: "EME",
      strikerId: "har-1", nonStrikerId: "har-2", bowlerId: "eme-7",
      score: 148, wickets: 3, legalBalls: 100, target: 151
    });
    const { nextState, transition } = applyDelivery(
      chasing, { kind: "runs", runs: 4 }, squads
    );
    expect(transition.endedMatch).toBe(true);
    expect(nextState.status).toBe("completed");
    expect(nextState.winnerTeam).toBe("HAR");
    expect(nextState.resultText).toBe("Harbor Royals won by 7 wickets");
  });

  it("level scores at the end is a tie", () => {
    const lastBall = freshState({
      inningsNo: 2, battingTeam: "HAR", bowlingTeam: "EME",
      strikerId: "har-1", nonStrikerId: "har-2", bowlerId: "eme-7",
      score: 149, wickets: 5, legalBalls: 119, target: 151,
      deliveriesInOver: 5
    });
    const { nextState } = applyDelivery(lastBall, one, squads);
    expect(nextState.status).toBe("completed");
    expect(nextState.winnerTeam).toBeNull();
    expect(nextState.resultText).toBe("Match tied");
  });

  it("short of the target is a win by runs for the bowling team", () => {
    const lastBall = freshState({
      inningsNo: 2, battingTeam: "HAR", bowlingTeam: "EME",
      strikerId: "har-1", nonStrikerId: "har-2", bowlerId: "eme-7",
      score: 140, wickets: 5, legalBalls: 119, target: 151,
      deliveriesInOver: 5
    });
    const { nextState } = applyDelivery(lastBall, dot, squads);
    expect(nextState.winnerTeam).toBe("EME");
    expect(nextState.resultText).toBe("Emerald City XI won by 10 runs");
  });
});

describe("new game cycle", () => {
  it("next delivery after match end starts game_no + 1, innings reset", () => {
    const completed = freshState({
      status: "completed", inningsNo: 2, score: 151, target: 151,
      winnerTeam: "HAR", resultText: "Harbor Royals won by 7 wickets"
    });
    const { ball, nextState, transition } = applyDelivery(completed, dot, squads);
    expect(transition.startedGame).toBe(true);
    expect(ball.gameNo).toBe(2);
    expect(ball.inningsNo).toBe(1);
    expect(nextState.gameNo).toBe(2);
    expect(nextState.score).toBe(0);
    expect(nextState.wickets).toBe(0);
    expect(nextState.target).toBeNull();
    // Even games: HAR bats first (alternating).
    expect(nextState.battingTeam).toBe("HAR");
  });
});

describe("bowler rotation rules", () => {
  it("no bowler bowls consecutive overs or more than 4 overs in 20", () => {
    let state = freshState();
    const overBowlers: string[] = [];
    for (let over = 0; over < 20; over += 1) {
      overBowlers.push(state.bowlerId);
      ({ state } = play(state, [dot, dot, dot, dot, dot, dot]));
    }
    expect(state.legalBalls).toBe(120);
    expect(state.status).toBe("innings_break");
    for (let i = 1; i < overBowlers.length; i += 1) {
      expect(overBowlers[i]).not.toBe(overBowlers[i - 1]);
    }
    const counts = new Map<string, number>();
    for (const bowler of overBowlers) {
      counts.set(bowler, (counts.get(bowler) ?? 0) + 1);
    }
    expect(counts.size).toBe(5);
    for (const overs of counts.values()) expect(overs).toBeLessThanOrEqual(4);
  });
});

describe("weighted outcome + template commentary", () => {
  it("randomOutcome maps rolls to the documented buckets", () => {
    expect(randomOutcome(() => 0.1)).toEqual({ kind: "runs", runs: 0 });
    expect(randomOutcome(() => 0.5)).toEqual({ kind: "runs", runs: 1 });
    expect(randomOutcome(() => 0.8)).toEqual({ kind: "runs", runs: 4 });
    expect(randomOutcome(() => 0.9)).toEqual({ kind: "runs", runs: 6 });
    expect(randomOutcome(() => 0.95)).toEqual({ kind: "wicket" });
    expect(randomOutcome(() => 0.985)).toEqual({ kind: "wide" });
    expect(randomOutcome(() => 0.995).kind).toBe("no_ball");
  });

  it("template commentary only restates ball facts", () => {
    const { ball } = applyDelivery(
      freshState({ score: 40, wickets: 2, legalBalls: 30 }),
      { kind: "runs", runs: 4 },
      squads
    );
    const line = templateCommentary(ball, { batter: "Aarav", bowler: "Omkar" });
    expect(line).toContain("Omkar to Aarav");
    expect(line).toContain("FOUR");
    expect(line).toContain("44/2 (5.1 ov)");
  });
});
