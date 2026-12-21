import type { BallRecord } from "./engine.js";
import { oversNotation } from "./engine.js";

/**
 * Immediate deterministic commentary for every ball. It only restates
 * facts from the ball record (names, runs, score) and never invents a
 * shot description. In Phase 6 an AI line may replace this template;
 * until then it is stored with commentary_source = 'template' so the
 * two are never confused.
 */
export function templateCommentary(
  ball: BallRecord,
  names: { batter: string; bowler: string }
): string {
  const score = `${ball.scoreAfter}/${ball.wicketsAfter} (${oversNotation(ball.legalBallsAfter)} ov)`;
  const prefix = `${names.bowler} to ${names.batter},`;
  if (ball.isWicket) return `${prefix} OUT! Wicket falls. Score ${score}.`;
  if (ball.extrasType === "wide") return `${prefix} wide ball. Score ${score}.`;
  if (ball.extrasType === "no_ball") {
    return ball.runsBat > 0
      ? `${prefix} no-ball, ${ball.runsBat} off the bat. Score ${score}.`
      : `${prefix} no-ball. Score ${score}.`;
  }
  if (ball.runsBat === 0) return `${prefix} no run. Score ${score}.`;
  if (ball.runsBat === 4) return `${prefix} FOUR. Score ${score}.`;
  if (ball.runsBat === 6) return `${prefix} SIX. Score ${score}.`;
  return `${prefix} ${ball.runsBat} run${ball.runsBat === 1 ? "" : "s"}. Score ${score}.`;
}
