import { randomUUID } from "node:crypto";
import type { DbPool } from "../db/pool.js";
import { rowToBallEvent, rowToState } from "../db/repositories/matches.js";
import type { BallEvent } from "../../../shared/types.js";
import {
  applyDelivery,
  randomOutcome,
  type DeliveryOutcome,
  type EngineState,
  type PlayerInfo,
  type Squads
} from "./engine.js";
import { templateCommentary } from "./commentary.js";
import {
  settleInningsEndWithinTx,
  settleOverWithinTx
} from "../predictions/predictions.js";

export type TickResult =
  | {
      status: "ball";
      ball: BallEvent;
      /**
       * Monotonic timestamp (performance.now) captured immediately after
       * the COMMIT resolves, before any broadcast. The 50-client latency
       * test measures commit -> client receipt against this value.
       */
      committedAtMs: number;
      /** Predictions settled by this ball (over/innings end), if any. */
      settledCount: number;
      /** Set when this ball completed an innings (Phase 9 async summary trigger). */
      endedInnings: { gameNo: number; innings: number } | null;
    }
  | { status: "skipped"; reason: "lease_held_by_other" | "version_conflict" };

export interface PublishMeta {
  settledCount: number;
  endedInnings?: { gameNo: number; innings: number } | null;
}

export type PublishBall = (
  ball: BallEvent,
  committedAtMs: number,
  meta?: PublishMeta
) => void | Promise<void>;

export interface SimulatorService {
  /** Generate exactly one delivery through the full DB transaction. */
  tick(matchId?: string): Promise<TickResult>;
  /**
   * Tick and publish as one serialized unit. Both ball-producing paths
   * (auto loop and admin simulate) go through here, so commit+broadcast
   * are atomic relative to each other and clients always receive balls
   * in ascending seq order even when ticks overlap. A hub-side ordering
   * buffer was rejected: rolled-back transactions leave legal seq gaps,
   * so waiting for "the next seq" could stall forever on a seq that
   * will never exist. The mutex has no such deadlock.
   */
  tickAndPublish(matchId: string, publish: PublishBall): Promise<TickResult>;
  /**
   * Run `fn` inside the same mutex that serializes tick+publish.
   * Prediction submission uses this so it can never interleave with a
   * tick that is starting the predicted over (the DB row lock in both
   * transactions is the cross-process guard).
   */
  withTickLock<T>(fn: () => Promise<T>): Promise<T>;
  /**
   * Release the simulator lease if (and only if) this instance owns it,
   * so a restarted process can tick immediately instead of waiting for
   * lease expiry. Returns true when a lease row was cleared.
   */
  releaseLease(matchId?: string): Promise<boolean>;
  readonly ownerId: string;
}

const LEASE_MS = 30_000;

/**
 * One simulator tick = one database transaction:
 *   lock simulator_state row -> lease + version checks -> cricket engine
 *   -> insert ball + commentary job -> update innings/game/state -> commit.
 * Nothing is broadcast before commit; callers fan the returned
 * ball out through the realtime hub only after this resolves.
 * Restart recovery is automatic: all state lives in the database.
 */
export function createSimulatorService(deps: {
  pool: DbPool;
  ownerId?: string;
  outcomeProvider?: () => DeliveryOutcome;
  now?: () => Date;
}): SimulatorService {
  const ownerId = deps.ownerId ?? `sim-${randomUUID()}`;
  const outcomeProvider = deps.outcomeProvider ?? (() => randomOutcome());
  const now = deps.now ?? (() => new Date());

  // Promise-chain mutex serializing tick+publish (see tickAndPublish).
  let publishChain: Promise<unknown> = Promise.resolve();
  function withPublishLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = publishChain.then(fn, fn);
    publishChain = run.then(
      () => undefined,
      () => undefined
    );
    return run;
  }

  async function tick(matchId = "demo"): Promise<TickResult> {
      const client = await deps.pool.connect();
      try {
        await client.query("BEGIN");

        // Row lock serializes ticks (and, in Phase 4, prediction submits).
        const stateResult = await client.query(
          "SELECT * FROM simulator_state WHERE match_id = $1 FOR UPDATE",
          [matchId]
        );
        if (!stateResult.rows[0]) {
          throw new Error(`Unknown match: ${matchId}`);
        }
        const row = rowToState(stateResult.rows[0]);

        // Lease: another live instance owns the simulator; do not write.
        const leaseExpiry = row.leaseExpiresAt
          ? new Date(row.leaseExpiresAt).getTime()
          : 0;
        if (
          row.leaseOwner &&
          row.leaseOwner !== ownerId &&
          leaseExpiry > now().getTime()
        ) {
          await client.query("ROLLBACK");
          return { status: "skipped", reason: "lease_held_by_other" };
        }

        const playersResult = await client.query(
          "SELECT id, team_code, name, role, batting_order FROM players ORDER BY team_code, batting_order"
        );
        const players: PlayerInfo[] = playersResult.rows.map((r: any) => ({
          id: r.id,
          teamCode: r.team_code,
          name: r.name,
          role: r.role,
          battingOrder: Number(r.batting_order)
        }));
        const squads: Squads = {};
        for (const player of players) {
          (squads[player.teamCode] ??= []).push(player);
        }
        const nameOf = (id: string) =>
          players.find((p) => p.id === id)?.name ?? id;

        // Bowler workloads and deliveries-in-over are derived from the
        // persisted balls of the current innings, so a restart recovers
        // them exactly instead of trusting memory.
        const bowlerLegalBalls: Record<string, number> = {};
        let deliveriesInOver = 0;
        let lastBowlerId: string | null = null;
        if (row.status === "live") {
          const stats = await client.query(
            `SELECT bowler_id, over_no,
                    COUNT(*) FILTER (WHERE is_legal) AS legal_balls,
                    COUNT(*) AS deliveries
             FROM balls
             WHERE match_id = $1 AND game_no = $2 AND innings_no = $3
             GROUP BY bowler_id, over_no`,
            [matchId, row.gameNo, row.inningsNo]
          );
          const currentOver = Math.floor(row.legalBalls / 6) + 1;
          for (const stat of stats.rows) {
            bowlerLegalBalls[stat.bowler_id] =
              (bowlerLegalBalls[stat.bowler_id] ?? 0) + Number(stat.legal_balls);
            if (Number(stat.over_no) === currentOver) {
              deliveriesInOver += Number(stat.deliveries);
            }
            if (Number(stat.over_no) === currentOver - 1) {
              lastBowlerId = stat.bowler_id;
            }
          }
        }

        const engineState: EngineState = {
          matchId: row.matchId,
          gameNo: row.gameNo,
          inningsNo: row.inningsNo as 1 | 2,
          battingTeam: row.battingTeam,
          bowlingTeam: row.bowlingTeam,
          strikerId: row.strikerId ?? "",
          nonStrikerId: row.nonStrikerId ?? "",
          bowlerId: row.bowlerId ?? "",
          nextBatterOrder: row.nextBatterOrder,
          legalBalls: row.legalBalls,
          score: row.score,
          wickets: row.wickets,
          target: row.target,
          status: row.status,
          deliveriesInOver,
          bowlerLegalBalls,
          lastBowlerId,
          winnerTeam: null,
          resultText: null
        };

        const { ball, nextState, transition } = applyDelivery(
          engineState,
          outcomeProvider(),
          squads
        );

        // Game / innings bookkeeping rows.
        const gameId = `${matchId}-game-${nextState.gameNo}`;
        if (transition.startedGame) {
          await client.query(
            `INSERT INTO match_games (id, match_id, game_no, status)
             VALUES ($1, $2, $3, 'live')
             ON CONFLICT (match_id, game_no) DO NOTHING`,
            [gameId, matchId, nextState.gameNo]
          );
        }
        if (transition.startedInnings) {
          await client.query(
            `INSERT INTO innings (id, game_id, innings_no, batting_team, bowling_team, target, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'live')
             ON CONFLICT (game_id, innings_no) DO NOTHING`,
            [
              `${gameId}-innings-${nextState.inningsNo}`,
              gameId,
              nextState.inningsNo,
              nextState.battingTeam,
              nextState.bowlingTeam,
              nextState.inningsNo === 2 ? nextState.target : null
            ]
          );
        }

        const commentary = templateCommentary(ball, {
          batter: nameOf(ball.batterId),
          bowler: nameOf(ball.bowlerId)
        });

        const inserted = await client.query(
          `INSERT INTO balls (
             match_id, game_no, innings_no, over_no, delivery_no_in_over,
             legal_ball_no_in_over, batter_id, non_striker_id, bowler_id,
             runs_bat, extras_type, extras_runs, total_runs, is_legal,
             is_wicket, wicket_type, dismissed_player_id,
             score_after, wickets_after, legal_balls_after,
             commentary_text, commentary_source
           ) VALUES (
             $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
             $18,$19,$20,$21,'template'
           ) RETURNING seq`,
          [
            ball.matchId, ball.gameNo, ball.inningsNo, ball.overNo,
            ball.deliveryNoInOver, ball.legalBallNoInOver, ball.batterId,
            ball.nonStrikerId, ball.bowlerId, ball.runsBat, ball.extrasType,
            ball.extrasRuns, ball.totalRuns, ball.isLegal, ball.isWicket,
            ball.wicketType, ball.dismissedPlayerId, ball.scoreAfter,
            ball.wicketsAfter, ball.legalBallsAfter, commentary
          ]
        );
        const seq = Number(inserted.rows[0].seq);

        // Queue AI commentary replacement for Phase 6. The template line
        // above is already visible; the feed never waits for an LLM.
        await client.query(
          "INSERT INTO commentary_jobs (seq, status) VALUES ($1, 'pending')",
          [seq]
        );

        // Phase 4 settlement, atomic with the ball insert: completing
        // an over settles its predictions on actual runs (extras
        // included); ending the innings settles the partial over and
        // voids future-over predictions at 0. Idempotent via the
        // points IS NULL guard in the settlement queries.
        let settledCount = 0;
        const overComplete = ball.isLegal && ball.legalBallNoInOver === 6;
        if (transition.endedInnings) {
          settledCount = await settleInningsEndWithinTx(client, {
            matchId,
            gameNo: ball.gameNo,
            innings: ball.inningsNo,
            lastOverBowled: ball.overNo
          });
        } else if (overComplete) {
          settledCount = await settleOverWithinTx(client, {
            matchId,
            gameNo: ball.gameNo,
            innings: ball.inningsNo,
            over: ball.overNo
          });
        }

        if (transition.endedInnings) {
          await client.query(
            `UPDATE innings SET status = 'completed'
             WHERE game_id = $1 AND innings_no = $2`,
            [gameId, nextState.inningsNo]
          );
          if (nextState.inningsNo === 1 && nextState.target !== null) {
            // Record the target on the innings-2 row when it is created;
            // simulator_state already carries it across the break.
          }
        }
        if (transition.endedMatch) {
          await client.query(
            `UPDATE match_games
             SET status = 'completed', winner_team = $3, ended_at = now()
             WHERE match_id = $1 AND game_no = $2`,
            [matchId, nextState.gameNo, nextState.winnerTeam]
          );
        }

        // Optimistic version check inside the row lock: a concurrent tick
        // that somehow changed the state makes this update match 0 rows,
        // and we roll back instead of double-inserting a delivery.
        const updated = await client.query(
          `UPDATE simulator_state SET
             game_no = $2, innings_no = $3, batting_team = $4,
             bowling_team = $5, striker_id = $6, non_striker_id = $7,
             bowler_id = $8, next_batter_order = $9, legal_balls = $10,
             score = $11, wickets = $12, target = $13, status = $14,
             lease_owner = $15, lease_expires_at = $16,
             version = version + 1, updated_at = now()
           WHERE match_id = $1 AND version = $17`,
          [
            matchId, nextState.gameNo, nextState.inningsNo,
            nextState.battingTeam, nextState.bowlingTeam, nextState.strikerId,
            nextState.nonStrikerId, nextState.bowlerId,
            nextState.nextBatterOrder, nextState.legalBalls, nextState.score,
            nextState.wickets, nextState.target, nextState.status, ownerId,
            new Date(now().getTime() + LEASE_MS).toISOString(), row.version
          ]
        );
        if (updated.rowCount === 0) {
          await client.query("ROLLBACK");
          return { status: "skipped", reason: "version_conflict" };
        }

        await client.query("COMMIT");
        const committedAtMs = performance.now();

        return {
          status: "ball",
          committedAtMs,
          settledCount,
          endedInnings: transition.endedInnings
            ? { gameNo: ball.gameNo, innings: ball.inningsNo }
            : null,
          ball: rowToBallEvent({
            seq,
            match_id: ball.matchId,
            game_no: ball.gameNo,
            innings_no: ball.inningsNo,
            over_no: ball.overNo,
            delivery_no_in_over: ball.deliveryNoInOver,
            legal_ball_no_in_over: ball.legalBallNoInOver,
            batter_id: ball.batterId,
            batter_name: nameOf(ball.batterId),
            non_striker_id: ball.nonStrikerId,
            non_striker_name: nameOf(ball.nonStrikerId),
            bowler_id: ball.bowlerId,
            bowler_name: nameOf(ball.bowlerId),
            runs_bat: ball.runsBat,
            extras_type: ball.extrasType,
            extras_runs: ball.extrasRuns,
            total_runs: ball.totalRuns,
            is_legal: ball.isLegal,
            is_wicket: ball.isWicket,
            wicket_type: ball.wicketType,
            dismissed_player_id: ball.dismissedPlayerId,
            score_after: ball.scoreAfter,
            wickets_after: ball.wicketsAfter,
            legal_balls_after: ball.legalBallsAfter,
            commentary_text: commentary,
            commentary_source: "template",
            created_at: now()
          })
        };
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Transaction may already be finished; surface the real error.
        }
        throw error;
      } finally {
        client.release();
      }
  }

  return {
    tick,
    ownerId,
    withTickLock: withPublishLock,

    tickAndPublish(matchId, publish) {
      return withPublishLock(async () => {
        const result = await tick(matchId);
        if (result.status === "ball") {
          await publish(result.ball, result.committedAtMs, {
            settledCount: result.settledCount,
          endedInnings: result.endedInnings
          });
        }
        return result;
      });
    },

    async releaseLease(matchId = "demo") {
      // Owner-checked: never clear another live instance's lease.
      const result = await deps.pool.query(
        `UPDATE simulator_state
         SET lease_owner = NULL, lease_expires_at = NULL
         WHERE match_id = $1 AND lease_owner = $2`,
        [matchId, ownerId]
      );
      return (result.rowCount ?? 0) > 0;
    }
  };
}

/**
 * Release the lease during graceful shutdown, bounded by a timeout so
 * shutdown can never hang on a stuck database. Failures are logged,
 * not thrown: worst case the lease simply expires on its own (30s),
 * which is the pre-v2 behaviour.
 */
export async function releaseLeaseWithTimeout(
  simulator: Pick<SimulatorService, "releaseLease">,
  timeoutMs = 3000,
  log: (message: string) => void = console.error
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      simulator.releaseLease(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error(`lease release timed out after ${timeoutMs}ms`)),
          timeoutMs
        );
      })
    ]);
  } catch (error) {
    log(
      `Simulator lease release failed (it will expire on its own): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
