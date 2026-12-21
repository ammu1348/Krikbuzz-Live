import { randomUUID } from "node:crypto";
import type { DbClient, DbPool } from "../db/pool.js";
import { rowToState } from "../db/repositories/matches.js";
import type {
  LeaderboardEntry,
  Prediction,
  PredictionBucket,
  PredictionWindow
} from "../../../shared/types.js";

/**
 * Phase 4 predictions + leaderboard.
 *
 * Rules (approved Phase 0, documented in README/ARCHITECTURE):
 *   * Any authenticated user (fan or admin) may predict.
 *   * Target: ONLY the immediate upcoming over — the successor of
 *     the latest over that has a persisted delivery (before the first
 *     ball: over 1; mid-over: the next over; between overs: the over
 *     about to start; during over 20 of innings 1: innings 2 over 1;
 *     during over 20 of innings 2 / after completion: innings 1
 *     over 1 of the next game cycle; innings break: innings 2 over 1).
 *     Arbitrary future overs are rejected. game_no always comes from
 *     server state, never the client.
 *   * One prediction per user per (match, game, innings, over) — the
 *     database unique constraint is the final guard.
 *   * Locking: prediction creation runs inside the simulator's
 *     in-process tick mutex AND locks the simulator_state row
 *     (SELECT ... FOR UPDATE) in its transaction, the same row the
 *     tick locks. So a prediction can never be accepted for an over
 *     whose first ball has already committed: whichever transaction
 *     goes second re-reads the state and validates against it.
 *   * Settlement happens inside the tick transaction that completes
 *     the over (6 legal balls) or ends the innings mid-over, scoring
 *     on ACTUAL runs in the over including extras: correct bucket 10,
 *     adjacent bucket 3, otherwise 0. Idempotent via points IS NULL.
 *   * Void rule: if the innings ends before the predicted immediate
 *     over is bowled (e.g. all out in the current over), that
 *     prediction settles void at 0 points with actual_runs NULL — it
 *     never stays pending forever.
 *   * Leaderboard: users with at least one settled prediction, top
 *     100, ordered by total points desc, correct count desc, then
 *     user id asc (fully deterministic; ranks are sequential).
 */

export const BUCKETS: PredictionBucket[] = ["0-5", "6-10", "11+"];

export function bucketForRuns(runs: number): PredictionBucket {
  if (runs <= 5) return "0-5";
  if (runs <= 10) return "6-10";
  return "11+";
}

export function pointsFor(bucket: PredictionBucket, actualRuns: number): number {
  const actual = bucketForRuns(actualRuns);
  if (bucket === actual) return 10;
  const distance = Math.abs(BUCKETS.indexOf(bucket) - BUCKETS.indexOf(actual));
  return distance === 1 ? 3 : 0;
}

export interface WindowState {
  gameNo: number;
  inningsNo: number;
  legalBalls: number;
  status: "live" | "innings_break" | "completed";
}

/**
 * The ONE immediate upcoming over, derived from persisted deliveries.
 *
 * `latestStartedOver` is the over_no of the newest persisted ball in
 * the current (game, innings), or null when no ball has been bowled
 * in it yet. An over counts as started the moment ANY delivery row
 * exists for it — including a wide or no-ball, which does not change
 * legalBalls. That is exactly why this never derives "over started"
 * from legalBalls % 6: a first-delivery wide would otherwise leave
 * the over looking unstarted and predictions would stay open after
 * the wide was already seen.
 *
 * Rule per state:
 *   * before first ball of the innings: over 1
 *   * mid-over N (any delivery persisted, over incomplete): over N+1
 *   * between overs (over N complete, N+1 untouched): over N+1
 *   * over 20 of innings 1 started: innings 2, over 1
 *   * over 20 of innings 2 started: next game, innings 1, over 1
 *   * innings break: innings 2, over 1
 *   * match completed: next game, innings 1, over 1
 */
export function immediatePredictionWindow(
  state: WindowState,
  latestStartedOver: number | null
): Omit<PredictionWindow, "locked"> {
  if (state.status === "innings_break") {
    return { gameNo: state.gameNo, innings: 2, over: 1 };
  }
  if (state.status === "completed") {
    return { gameNo: state.gameNo + 1, innings: 1, over: 1 };
  }
  // No persisted ball in this innings: fall back to legalBalls only
  // to locate the started over (e.g. state seeded mid-innings). When
  // balls exist they are authoritative, extras included.
  const startedOver =
    latestStartedOver ??
    (state.legalBalls === 0
      ? 0
      : Math.floor((state.legalBalls - 1) / 6) + 1);
  if (startedOver >= 20) {
    return state.inningsNo === 1
      ? { gameNo: state.gameNo, innings: 2, over: 1 }
      : { gameNo: state.gameNo + 1, innings: 1, over: 1 };
  }
  return {
    gameNo: state.gameNo,
    innings: state.inningsNo,
    over: startedOver + 1
  };
}

export class PredictionConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PredictionConflictError";
  }
}

export class MatchNotFoundError extends Error {
  constructor() {
    super("Match not found");
    this.name = "MatchNotFoundError";
  }
}

function rowToPrediction(row: any): Prediction {
  return {
    id: row.id,
    userId: row.user_id,
    matchId: row.match_id,
    gameNo: Number(row.game_no),
    innings: Number(row.innings_no),
    over: Number(row.over_no),
    bucket: row.bucket,
    points: row.points === null ? null : Number(row.points),
    actualRuns:
      row.actual_runs === null || row.actual_runs === undefined
        ? null
        : Number(row.actual_runs),
    settledAt:
      row.settled_at instanceof Date
        ? row.settled_at.toISOString()
        : row.settled_at,
    createdAt:
      row.created_at instanceof Date
        ? row.created_at.toISOString()
        : String(row.created_at)
  };
}

export interface PredictionRepository {
  /** Server-computed immediate upcoming over (frontend source). */
  window(matchId: string): Promise<PredictionWindow | null>;
  create(input: {
    userId: string;
    matchId: string;
    innings: number;
    over: number;
    bucket: PredictionBucket;
  }): Promise<Prediction>;
  listMine(userId: string, matchId: string): Promise<Prediction[]>;
  leaderboard(matchId: string): Promise<LeaderboardEntry[]>;
}

type Queryable = Pick<DbClient, "query">;

/**
 * Compute the window from persisted delivery data. Callers that need
 * race safety run this inside the transaction that holds the
 * simulator_state row lock (see create()).
 */
async function computeWindow(
  db: Queryable,
  matchId: string,
  state: WindowState
): Promise<PredictionWindow> {
  let latestStartedOver: number | null = null;
  if (state.status === "live") {
    const latest = await db.query(
      `SELECT over_no FROM balls
       WHERE match_id = $1 AND game_no = $2 AND innings_no = $3
       ORDER BY seq DESC LIMIT 1`,
      [matchId, state.gameNo, state.inningsNo]
    );
    latestStartedOver = latest.rows[0] ? Number(latest.rows[0].over_no) : null;
  }
  const window = immediatePredictionWindow(state, latestStartedOver);
  // First-delivery lock, checked against persisted balls: ANY row
  // for the target over (legal, wide or no-ball) means it started.
  const started = await db.query(
    `SELECT 1 FROM balls
     WHERE match_id = $1 AND game_no = $2 AND innings_no = $3 AND over_no = $4
     LIMIT 1`,
    [matchId, window.gameNo, window.innings, window.over]
  );
  return { ...window, locked: Boolean(started.rows[0]) };
}

export function createPredictionRepository(pool: DbPool): PredictionRepository {
  return {
    async window(matchId) {
      const stateResult = await pool.query(
        "SELECT * FROM simulator_state WHERE match_id = $1",
        [matchId]
      );
      if (!stateResult.rows[0]) return null;
      return computeWindow(pool, matchId, rowToState(stateResult.rows[0]));
    },

    async create(input) {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        // Same row the simulator tick locks: prediction-vs-over-start
        // races serialize here (in-process mutex in the route adds a
        // second layer for the single-process deployment).
        const stateResult = await client.query(
          "SELECT * FROM simulator_state WHERE match_id = $1 FOR UPDATE",
          [input.matchId]
        );
        if (!stateResult.rows[0]) {
          await client.query("ROLLBACK");
          throw new MatchNotFoundError();
        }
        const state = rowToState(stateResult.rows[0]);
        // Validate against persisted deliveries inside this same
        // locked transaction: the window is the immediate upcoming
        // over only, and it is locked if any delivery row exists
        // for it (wide/no-ball included).
        const window = await computeWindow(client, input.matchId, state);
        if (
          window.locked ||
          input.innings !== window.innings ||
          input.over !== window.over
        ) {
          await client.query("ROLLBACK");
          throw new PredictionConflictError(
            window.locked
              ? "That over has already started and predictions are locked"
              : `Predictions are open only for the immediate upcoming over: innings ${window.innings}, over ${window.over}`
          );
        }

        const existing = await client.query(
          `SELECT id FROM predictions
           WHERE user_id = $1 AND match_id = $2 AND game_no = $3
             AND innings_no = $4 AND over_no = $5`,
          [input.userId, input.matchId, window.gameNo, input.innings, input.over]
        );
        if (existing.rows[0]) {
          await client.query("ROLLBACK");
          throw new PredictionConflictError(
            "You already predicted this over"
          );
        }

        let inserted;
        try {
          inserted = await client.query(
            `INSERT INTO predictions
               (id, user_id, match_id, game_no, innings_no, over_no, bucket)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             RETURNING *`,
            [
              randomUUID(),
              input.userId,
              input.matchId,
              window.gameNo,
              input.innings,
              input.over,
              input.bucket
            ]
          );
        } catch (error: any) {
          // Unique constraint is the final guard under concurrency.
          if (
            error?.code === "23505" ||
            /unique/i.test(String(error?.message ?? ""))
          ) {
            await client.query("ROLLBACK");
            throw new PredictionConflictError(
              "You already predicted this over"
            );
          }
          throw error;
        }
        await client.query("COMMIT");
        return rowToPrediction(inserted.rows[0]);
      } catch (error) {
        if (
          !(error instanceof PredictionConflictError) &&
          !(error instanceof MatchNotFoundError)
        ) {
          try {
            await client.query("ROLLBACK");
          } catch {
            // Transaction may already be finished.
          }
        }
        throw error;
      } finally {
        client.release();
      }
    },

    async listMine(userId, matchId) {
      const result = await pool.query(
        `SELECT * FROM predictions
         WHERE user_id = $1 AND match_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT 100`,
        [userId, matchId]
      );
      return result.rows.map(rowToPrediction);
    },

    async leaderboard(matchId) {
      const result = await pool.query(
        `SELECT p.user_id, u.name,
                SUM(p.points) AS total_points,
                SUM(CASE WHEN p.points = 10 THEN 1 ELSE 0 END) AS correct_count,
                SUM(CASE WHEN p.points = 3 THEN 1 ELSE 0 END) AS adjacent_count,
                COUNT(*) AS settled_count
         FROM predictions p
         JOIN users u ON u.id = p.user_id
         WHERE p.match_id = $1 AND p.points IS NOT NULL
         GROUP BY p.user_id, u.name
         ORDER BY total_points DESC, correct_count DESC, p.user_id ASC
         LIMIT 100`,
        [matchId]
      );
      return result.rows.map((row: any, index: number) => ({
        rank: index + 1,
        userId: row.user_id,
        name: row.name,
        totalPoints: Number(row.total_points),
        correctCount: Number(row.correct_count),
        adjacentCount: Number(row.adjacent_count),
        settledCount: Number(row.settled_count)
      }));
    }
  };
}

/**
 * Settle every pending prediction for one over on its actual runs
 * (extras included). Runs inside the tick transaction. The
 * points IS NULL guard makes re-settlement a no-op (idempotent).
 * Returns how many predictions were settled.
 */
export async function settleOverWithinTx(
  client: DbClient,
  input: { matchId: string; gameNo: number; innings: number; over: number }
): Promise<number> {
  const runsResult = await client.query(
    `SELECT COALESCE(SUM(total_runs), 0) AS runs FROM balls
     WHERE match_id = $1 AND game_no = $2 AND innings_no = $3 AND over_no = $4`,
    [input.matchId, input.gameNo, input.innings, input.over]
  );
  const actualRuns = Number(runsResult.rows[0].runs);

  const pending = await client.query(
    `SELECT id, bucket FROM predictions
     WHERE match_id = $1 AND game_no = $2 AND innings_no = $3
       AND over_no = $4 AND points IS NULL`,
    [input.matchId, input.gameNo, input.innings, input.over]
  );
  let settled = 0;
  for (const row of pending.rows) {
    const updated = await client.query(
      `UPDATE predictions
       SET points = $2, actual_runs = $3, settled_at = now()
       WHERE id = $1 AND points IS NULL`,
      [row.id, pointsFor(row.bucket, actualRuns), actualRuns]
    );
    settled += updated.rowCount ?? 0;
  }
  return settled;
}

/**
 * Innings ended: settle the partial current over on actual runs, any
 * earlier unsettled overs on their actual runs (safety net), and void
 * the predicted immediate over at 0 (actual_runs stays NULL) if the
 * innings ended before it was bowled. Runs inside the tick transaction.
 */
export async function settleInningsEndWithinTx(
  client: DbClient,
  input: {
    matchId: string;
    gameNo: number;
    innings: number;
    lastOverBowled: number;
  }
): Promise<number> {
  let settled = 0;
  for (let over = 1; over <= input.lastOverBowled; over += 1) {
    settled += await settleOverWithinTx(client, { ...input, over });
  }
  const voided = await client.query(
    `UPDATE predictions
     SET points = 0, settled_at = now()
     WHERE match_id = $1 AND game_no = $2 AND innings_no = $3
       AND over_no > $4 AND points IS NULL`,
    [input.matchId, input.gameNo, input.innings, input.lastOverBowled]
  );
  settled += voided.rowCount ?? 0;
  return settled;
}
