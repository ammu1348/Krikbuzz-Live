import { describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { createServer } from "node:http";
import { WebSocket } from "ws";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import { createRealtimeHub } from "../server/src/realtime/hub";
import { createApp } from "../server/src/app";
import { signToken } from "../server/src/auth/token";
import {
  bucketForRuns,
  createPredictionRepository,
  pointsFor,
  immediatePredictionWindow,
  settleOverWithinTx
} from "../server/src/predictions/predictions";
import type { Env } from "../server/src/config/env";
import type { DeliveryOutcome } from "../server/src/simulator/engine";

// Phase 4 tests: real migration SQL + tick transaction + prediction
// transactions against in-memory Postgres (pg-mem). Note: pg-mem does
// not block on SELECT ... FOR UPDATE, so the lock-race test exercises
// the in-process tick mutex (the single-process guard); the DB row
// lock is the cross-process guard on real PostgreSQL.
const env: Env = {
  PORT: 4000,
  NODE_ENV: "test",
  DATABASE_URL: "postgres://test",
  JWT_SECRET: "test-secret-test-secret-test-secret-1234",
  JWT_EXPIRES_IN: "7d",
  CLIENT_ORIGIN: "http://localhost:5173",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: false,
  COMMENTARY_BATCH_SIZE: 72,
  COMMENTARY_MAX_WAIT_MS: 180000,
  COMMENTARY_POLL_MS: 5000
};

const runs = (n: 0 | 1 | 2 | 3 | 4 | 6): DeliveryOutcome => ({
  kind: "runs",
  runs: n
});

async function makeWorld(options?: {
  onOutcome?: () => void;
  withHub?: boolean;
}) {
  const db = newDb();
  db.public.registerFunction({
    name: "char_length",
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => value.length
  });
  const adapter = db.adapters.createPg();
  const pgPool = new adapter.Pool();
  const pool: DbPool = {
    query: async (text, params = []) => {
      const result = await pgPool.query(text, params);
      return { rows: result.rows, rowCount: result.rowCount };
    },
    async connect() {
      const client = await pgPool.connect();
      return {
        query: async (text, params = []) => {
          const result = await client.query(text, params);
          return { rows: result.rows, rowCount: result.rowCount };
        },
        release: () => client.release()
      };
    },
    end: () => pgPool.end()
  };
  await runMigrations(pool, path.resolve("migrations"));

  const outcomes: DeliveryOutcome[] = [];
  const simulator = createSimulatorService({
    pool,
    ownerId: "test-simulator",
    outcomeProvider: () => {
      options?.onOutcome?.();
      return outcomes.shift() ?? runs(1);
    }
  });
  const matches = createMatchRepository(pool);
  const predictions = createPredictionRepository(pool);

  // Same publish wiring as server/src/index.ts: ball first, then the
  // leaderboard when that ball settled predictions.
  let hub: ReturnType<typeof createRealtimeHub> | null = null;
  const publish = async (
    ball: any,
    _committedAtMs: number,
    meta?: { settledCount: number }
  ) => {
    hub?.broadcastBall(ball);
    if (meta && meta.settledCount > 0) {
      hub?.broadcastLeaderboard(
        ball.matchId,
        await predictions.leaderboard(ball.matchId)
      );
    }
  };

  const app = createApp({
    env,
    users: createUserRepository(pool.query),
    matches,
    simulator,
    predictions,
    onBall: publish
  });

  let server: ReturnType<typeof createServer> | null = null;
  let wsBase = "";
  if (options?.withHub) {
    hub = createRealtimeHub({ matches });
    server = createServer(app);
    hub.attach(server);
    await new Promise<void>((resolve) => server!.listen(0, resolve));
    const address = server.address() as { port: number };
    wsBase = `ws://127.0.0.1:${address.port}`;
  }

  async function addUser(id: string, name: string, role: "fan" | "admin" = "fan") {
    await pool.query(
      "INSERT INTO users (id, name, email, password_hash, role) VALUES ($1,$2,$3,'x',$4)",
      [id, name, `${id}@example.com`, role]
    );
    return signToken(
      { sub: id, email: `${id}@example.com`, role },
      env.JWT_SECRET,
      "7d"
    );
  }

  async function tick(count = 1) {
    let last: any = null;
    for (let i = 0; i < count; i += 1) {
      last = await simulator.tickAndPublish("demo", publish);
      expect(last.status).toBe("ball");
    }
    return last;
  }

  function predict(token: string, body: unknown, matchId = "demo") {
    return request(app)
      .post(`/api/matches/${matchId}/predictions`)
      .set("Authorization", `Bearer ${token}`)
      .send(body as object);
  }

  return { pool, app, simulator, predictions, outcomes, addUser, tick, predict, server, hub, wsBase };
}

describe("prediction scoring + window (pure)", () => {
  it("buckets and points: correct 10, adjacent 3, far 0", () => {
    expect(bucketForRuns(0)).toBe("0-5");
    expect(bucketForRuns(5)).toBe("0-5");
    expect(bucketForRuns(6)).toBe("6-10");
    expect(bucketForRuns(10)).toBe("6-10");
    expect(bucketForRuns(11)).toBe("11+");
    expect(pointsFor("0-5", 4)).toBe(10);
    expect(pointsFor("6-10", 4)).toBe(3);
    expect(pointsFor("11+", 4)).toBe(0);
    expect(pointsFor("11+", 14)).toBe(10);
    expect(pointsFor("0-5", 14)).toBe(0);
  });

  it("immediate window follows persisted deliveries, not legalBalls", () => {
    const base = { gameNo: 3, inningsNo: 1, legalBalls: 0, status: "live" as const };
    // Before first ball: over 1.
    expect(immediatePredictionWindow(base, null)).toEqual({ gameNo: 3, innings: 1, over: 1 });
    // Mid-over 1: immediate upcoming is over 2 (never over 3+).
    expect(immediatePredictionWindow({ ...base, legalBalls: 1 }, 1).over).toBe(2);
    // Between overs (over 1 complete): over 2 is about to start.
    expect(immediatePredictionWindow({ ...base, legalBalls: 6 }, 1).over).toBe(2);
    // First delivery of over 2 was a wide/no-ball: legalBalls is
    // still 6, but persisted balls say over 2 started -> window is 3.
    expect(immediatePredictionWindow({ ...base, legalBalls: 6 }, 2).over).toBe(3);
    // Over 20 started: successor crosses the innings/game boundary.
    expect(immediatePredictionWindow({ ...base, legalBalls: 114 }, 20))
      .toEqual({ gameNo: 3, innings: 2, over: 1 });
    expect(immediatePredictionWindow({ ...base, inningsNo: 2, legalBalls: 114 }, 20))
      .toEqual({ gameNo: 4, innings: 1, over: 1 });
    expect(
      immediatePredictionWindow({ ...base, status: "innings_break", legalBalls: 120 }, null)
    ).toEqual({ gameNo: 3, innings: 2, over: 1 });
    expect(
      immediatePredictionWindow({ ...base, inningsNo: 2, status: "completed", legalBalls: 100 }, null)
    ).toEqual({ gameNo: 4, innings: 1, over: 1 });
  });
});

describe("prediction submission rules", () => {
  it("auth, validation, unknown match, locked over, duplicate", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");

    expect(
      (await request(world.app).post("/api/matches/demo/predictions").send({
        innings: 1, over: 2, bucket: "0-5"
      })).status
    ).toBe(401);
    expect((await world.predict(token, { innings: 1, over: 2, bucket: "7-9" })).status).toBe(400);
    expect((await world.predict(token, { innings: 3, over: 2, bucket: "0-5" })).status).toBe(400);
    expect((await world.predict(token, { innings: 1, over: 21, bucket: "0-5" })).status).toBe(400);
    expect((await world.predict(token, { innings: 1, over: 0, bucket: "0-5" })).status).toBe(400);
    expect(
      (await world.predict(token, { innings: 1, over: 2, bucket: "0-5" }, "nope")).status
    ).toBe(404);

    // Start over 1, then it is locked; innings 2 is not open yet.
    world.outcomes.push(runs(1));
    await world.tick();
    expect((await world.predict(token, { innings: 1, over: 1, bucket: "0-5" })).status).toBe(409);
    expect((await world.predict(token, { innings: 2, over: 1, bucket: "0-5" })).status).toBe(409);

    const created = await world.predict(token, { innings: 1, over: 2, bucket: "6-10" });
    expect(created.status).toBe(201);
    expect(created.body.prediction.gameNo).toBe(1); // server-derived
    expect(created.body.prediction.points).toBeNull();
    expect(created.body.prediction.actualRuns).toBeNull();

    const duplicate = await world.predict(token, { innings: 1, over: 2, bucket: "0-5" });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toContain("already predicted");
  });

  it("admin may also predict; signup user can predict immediately", async () => {
    const world = await makeWorld();
    const adminToken = await world.addUser("admin-1", "Admin", "admin");
    expect(
      (await world.predict(adminToken, { innings: 1, over: 1, bucket: "11+" })).status
    ).toBe(201);

    const signup = await request(world.app).post("/api/auth/signup").send({
      name: "New Fan",
      email: "newfan@example.com",
      password: "password-123"
    });
    expect(signup.status).toBe(201);
    expect(
      (await world.predict(signup.body.token, { innings: 1, over: 1, bucket: "0-5" })).status
    ).toBe(201);
  });

  it("concurrent duplicates: exactly one 201, the rest 409", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");
    const results = await Promise.all([
      world.predict(token, { innings: 1, over: 1, bucket: "0-5" }),
      world.predict(token, { innings: 1, over: 1, bucket: "6-10" }),
      world.predict(token, { innings: 1, over: 1, bucket: "11+" })
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    const rows = await world.pool.query("SELECT id FROM predictions");
    expect(rows.rows).toHaveLength(1);
  });

  it("lock race: first-delivery wide starting the target over beats a prediction fired mid-tick", async () => {
    let racePrediction: Promise<any> | null = null;
    let token = "";
    const world = await makeWorld({
      onOutcome: () => {
        // Fired while the tick holds the mutex and is about to bowl
        // the first ball of over 2. It must wait, then see over 2
        // started and be rejected — never accepted late.
        if (!racePrediction && token) {
          racePrediction = (async () =>
            world.predict(token, { innings: 1, over: 2, bucket: "0-5" }))();
        }
      }
    });
    token = await world.addUser("user-a", "Asha");
    // Complete over 1 without triggering the race hook.
    const saved = token;
    token = "";
    world.outcomes.push(runs(0), runs(0), runs(0), runs(0), runs(0), runs(0));
    await world.tick(6);
    token = saved;

    world.outcomes.push({ kind: "wide" }); // first delivery of over 2 is a wide
    await world.tick();
    expect(racePrediction).not.toBeNull();
    const raced = await racePrediction!;
    expect(raced.status).toBe(409);
    const rows = await world.pool.query("SELECT id FROM predictions");
    expect(rows.rows).toHaveLength(0);
  });
});

describe("immediate-over window + first-delivery lock (Phase 4 v2)", () => {
  async function windowOf(world: any) {
    const res = await request(world.app).get("/api/matches/demo/predictions/window");
    expect(res.status).toBe(200);
    return res.body.predictionWindow;
  }

  it("future overs beyond the immediate one are rejected", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");
    // Before first ball the only open over is 1.
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 1, over: 1, locked: false });
    for (const over of [2, 3, 20]) {
      const res = await world.predict(token, { innings: 1, over, bucket: "0-5" });
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("immediate upcoming over: innings 1, over 1");
    }
    expect((await world.predict(token, { innings: 2, over: 1, bucket: "0-5" })).status).toBe(409);
    expect((await world.predict(token, { innings: 1, over: 1, bucket: "0-5" })).status).toBe(201);

    // Mid-over 1: only over 2 opens; over 3+ still rejected.
    world.outcomes.push(runs(1));
    await world.tick();
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 1, over: 2, locked: false });
    expect((await world.predict(token, { innings: 1, over: 3, bucket: "0-5" })).status).toBe(409);
    expect((await world.predict(token, { innings: 1, over: 1, bucket: "0-5" })).status).toBe(409);
    expect((await world.predict(token, { innings: 1, over: 2, bucket: "6-10" })).status).toBe(201);
  });

  it("first-delivery WIDE locks the over immediately", async () => {
    const world = await makeWorld();
    const tokenA = await world.addUser("user-a", "Asha");
    const tokenB = await world.addUser("user-b", "Bala");
    expect((await world.predict(tokenA, { innings: 1, over: 1, bucket: "0-5" })).status).toBe(201);
    // First delivery of over 1 is a wide: legalBalls stays 0, but the
    // over has started and must lock.
    world.outcomes.push({ kind: "wide" });
    await world.tick();
    const state = await world.pool.query("SELECT legal_balls FROM simulator_state WHERE match_id='demo'");
    expect(Number(state.rows[0].legal_balls)).toBe(0);
    expect((await world.predict(tokenB, { innings: 1, over: 1, bucket: "11+" })).status).toBe(409);
    // Window moved to over 2, which is open.
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 1, over: 2, locked: false });
    expect((await world.predict(tokenB, { innings: 1, over: 2, bucket: "11+" })).status).toBe(201);
  });

  it("first-delivery NO-BALL locks the over immediately", async () => {
    const world = await makeWorld();
    const tokenA = await world.addUser("user-a", "Asha");
    const tokenB = await world.addUser("user-b", "Bala");
    // Complete over 1 so over 2 is the immediate upcoming over.
    world.outcomes.push(runs(0), runs(0), runs(0), runs(0), runs(0), runs(0));
    await world.tick(6);
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 1, over: 2, locked: false });
    expect((await world.predict(tokenA, { innings: 1, over: 2, bucket: "6-10" })).status).toBe(201);
    // First delivery of over 2 is a no-ball: legalBalls stays 6.
    world.outcomes.push({ kind: "no_ball", batRuns: 2 });
    await world.tick();
    const state = await world.pool.query("SELECT legal_balls FROM simulator_state WHERE match_id='demo'");
    expect(Number(state.rows[0].legal_balls)).toBe(6);
    expect((await world.predict(tokenB, { innings: 1, over: 2, bucket: "0-5" })).status).toBe(409);
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 1, over: 3, locked: false });
    expect((await world.predict(tokenB, { innings: 1, over: 3, bucket: "0-5" })).status).toBe(201);
  });

  it("window endpoint across innings break and match completion", async () => {
    const world = await makeWorld();
    expect(
      (await request(world.app).get("/api/matches/nope/predictions/window")).status
    ).toBe(404);
    await world.pool.query(
      "UPDATE simulator_state SET status = 'innings_break' WHERE match_id = 'demo'"
    );
    expect(await windowOf(world)).toEqual({ gameNo: 1, innings: 2, over: 1, locked: false });
    await world.pool.query(
      "UPDATE simulator_state SET status = 'completed', innings_no = 2 WHERE match_id = 'demo'"
    );
    expect(await windowOf(world)).toEqual({ gameNo: 2, innings: 1, over: 1, locked: false });
  });
});

describe("settlement + leaderboard", () => {
  it("scores overs incl. extras, orders leaderboard, re-settlement is a no-op", async () => {
    const world = await makeWorld();
    const tokenA = await world.addUser("user-a", "Asha");
    const tokenB = await world.addUser("user-b", "Bala");
    const tokenC = await world.addUser("user-c", "Chet");

    // Over 1: wide + 4+1+0+2+0+0 = 8 runs (extras count).
    await world.predict(tokenA, { innings: 1, over: 1, bucket: "0-5" });
    await world.predict(tokenB, { innings: 1, over: 1, bucket: "6-10" });
    await world.predict(tokenC, { innings: 1, over: 1, bucket: "11+" });
    world.outcomes.push(
      { kind: "wide" }, runs(4), runs(1), runs(0), runs(2), runs(0), runs(0)
    );
    const settledTick = await world.tick(7);
    expect(settledTick.settledCount).toBe(3);

    let mine = await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${tokenB}`);
    expect(mine.body.predictions[0].points).toBe(10);
    expect(mine.body.predictions[0].actualRuns).toBe(8);

    let board = (await request(world.app).get("/api/matches/demo/leaderboard")).body.leaderboard;
    // B 10; A and C both 3 with 0 correct -> user id asc breaks the tie.
    expect(board.map((e: any) => [e.userId, e.totalPoints])).toEqual([
      ["user-b", 10],
      ["user-a", 3],
      ["user-c", 3]
    ]);

    // Over 2: 6+4+4+0+0+0 = 14. A correct, C adjacent, B far.
    await world.predict(tokenA, { innings: 1, over: 2, bucket: "11+" });
    await world.predict(tokenB, { innings: 1, over: 2, bucket: "0-5" });
    await world.predict(tokenC, { innings: 1, over: 2, bucket: "6-10" });
    world.outcomes.push(runs(6), runs(4), runs(4), runs(0), runs(0), runs(0));
    await world.tick(6);

    // Over 3: 1+1+1+1+0+0 = 4. A correct, B adjacent, C far.
    await world.predict(tokenA, { innings: 1, over: 3, bucket: "0-5" });
    await world.predict(tokenB, { innings: 1, over: 3, bucket: "6-10" });
    await world.predict(tokenC, { innings: 1, over: 3, bucket: "11+" });
    world.outcomes.push(runs(1), runs(1), runs(1), runs(1), runs(0), runs(0));
    await world.tick(6);

    board = (await request(world.app).get("/api/matches/demo/leaderboard")).body.leaderboard;
    expect(board.map((e: any) => [e.rank, e.userId, e.totalPoints, e.correctCount, e.settledCount])).toEqual([
      [1, "user-a", 23, 2, 3],
      [2, "user-b", 13, 1, 3],
      [3, "user-c", 6, 0, 3]
    ]);

    // Idempotent: settling over 1 again changes nothing.
    const client = await world.pool.connect();
    try {
      await client.query("BEGIN");
      const again = await settleOverWithinTx(client, {
        matchId: "demo", gameNo: 1, innings: 1, over: 1
      });
      await client.query("COMMIT");
      expect(again).toBe(0);
    } finally {
      client.release();
    }
    const boardAfter = (await request(world.app).get("/api/matches/demo/leaderboard")).body.leaderboard;
    expect(boardAfter).toEqual(board);
  });

  it("partial over settles on all-out", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");
    // Nine down, over 1 complete: immediate upcoming over is 2, and
    // the next wicket ends the innings mid-over-2.
    await world.pool.query(
      "UPDATE simulator_state SET legal_balls = 6, wickets = 9, score = 40 WHERE match_id = 'demo'"
    );
    expect((await world.predict(token, { innings: 1, over: 2, bucket: "0-5" })).status).toBe(201);
    world.outcomes.push({ kind: "wicket" });
    const result = await world.tick();
    expect(result.settledCount).toBe(1);

    const mine = (await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${token}`)).body.predictions;
    expect(mine[0].actualRuns).toBe(0); // partial over, actual runs
    expect(mine[0].points).toBe(10);
  });

  it("immediate over voids at 0 when the innings ends before it starts", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");
    // Mid-over 1 with nine down: immediate upcoming over is 2.
    world.outcomes.push(runs(1));
    await world.tick();
    await world.pool.query(
      "UPDATE simulator_state SET wickets = 9 WHERE match_id = 'demo'"
    );
    expect((await world.predict(token, { innings: 1, over: 2, bucket: "11+" })).status).toBe(201);
    // All out in over 1: over 2 is never bowled -> void, not pending.
    world.outcomes.push({ kind: "wicket" });
    const result = await world.tick();
    expect(result.settledCount).toBe(1);
    const mine = (await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${token}`)).body.predictions;
    expect(mine[0].over).toBe(2);
    expect(mine[0].actualRuns).toBeNull(); // void: never bowled
    expect(mine[0].points).toBe(0);
    expect(mine[0].settledAt).not.toBeNull();
  });

  it("partial over settles when the target is reached", async () => {
    const world = await makeWorld();
    const token = await world.addUser("user-a", "Asha");
    await world.pool.query(
      `UPDATE simulator_state SET innings_no = 2, batting_team = 'HAR',
         bowling_team = 'EME', striker_id = 'har-1', non_striker_id = 'har-2',
         bowler_id = 'eme-7', legal_balls = 6, score = 99, wickets = 2,
         target = 100 WHERE match_id = 'demo'`
    );
    const created = await world.predict(token, { innings: 2, over: 2, bucket: "0-5" });
    expect(created.status).toBe(201);
    world.outcomes.push(runs(1)); // chase complete mid-over
    await world.tick();
    const mine = (await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${token}`)).body.predictions;
    expect(mine[0].actualRuns).toBe(1);
    expect(mine[0].points).toBe(10);
  });

  it("leaderboard tie-break: points, then correct count, then user id; pending-only users excluded", async () => {
    const world = await makeWorld();
    await world.addUser("user-x", "Xena");
    await world.addUser("user-y", "Yash");
    await world.addUser("user-z", "Zoya");
    const pendingToken = await world.addUser("user-p", "Pending");
    // Equal points (40) for all three: Z has 4 correct, X and Y have
    // 1 correct each, so order is Z, then X before Y by user id.
    async function seed(userId: string, pointsList: number[]) {
      for (let i = 0; i < pointsList.length; i += 1) {
        await world.pool.query(
          `INSERT INTO predictions (id, user_id, match_id, game_no, innings_no, over_no, bucket, points, actual_runs, settled_at)
           VALUES ($1,$2,'demo',1,1,$3,'0-5',$4,4,now())`,
          [`${userId}-${i}`, userId, i + 1, pointsList[i]]
        );
      }
    }
    await seed("user-x", [10, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
    await seed("user-y", [10, 3, 3, 3, 3, 3, 3, 3, 3, 3, 3]);
    await seed("user-z", [10, 10, 10, 10]);
    await world.predict(pendingToken, { innings: 1, over: 1, bucket: "0-5" });

    const board = (await request(world.app).get("/api/matches/demo/leaderboard")).body.leaderboard;
    expect(board.map((e: any) => e.userId)).toEqual(["user-z", "user-x", "user-y"]);
    expect(board[0].correctCount).toBe(4);
    expect(board[1].totalPoints).toBe(40);
  });

  it("predictions/me isolation and history across game cycles", async () => {
    const world = await makeWorld();
    const tokenA = await world.addUser("user-a", "Asha");
    const tokenB = await world.addUser("user-b", "Bala");
    await world.predict(tokenA, { innings: 1, over: 1, bucket: "0-5" });
    await world.predict(tokenB, { innings: 1, over: 1, bucket: "11+" });

    const mineA = (await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${tokenA}`)).body.predictions;
    expect(mineA).toHaveLength(1);
    expect(mineA[0].over).toBe(1);
    expect(
      (await request(world.app).get("/api/matches/demo/predictions/me")).status
    ).toBe(401);

    // Match completed: next game cycle opens for prediction, server
    // stamps game_no = 2, and old history is still there.
    await world.pool.query(
      "UPDATE simulator_state SET status = 'completed', innings_no = 2 WHERE match_id = 'demo'"
    );
    const nextGame = await world.predict(tokenA, { innings: 1, over: 1, bucket: "6-10" });
    expect(nextGame.status).toBe(201);
    expect(nextGame.body.prediction.gameNo).toBe(2);
    const mineAfter = (await request(world.app)
      .get("/api/matches/demo/predictions/me")
      .set("Authorization", `Bearer ${tokenA}`)).body.predictions;
    expect(mineAfter).toHaveLength(2);
    expect(mineAfter.map((p: any) => p.gameNo).sort()).toEqual([1, 2]);
  });

  it("leaderboard WS broadcast arrives after the settling ball", async () => {
    const world = await makeWorld({ withHub: true });
    const token = await world.addUser("user-a", "Asha");
    await world.predict(token, { innings: 1, over: 1, bucket: "0-5" });

    const messages: any[] = [];
    const ws = new WebSocket(`${world.wsBase}/ws?matchId=demo&since=0`);
    ws.on("message", (data) => messages.push(JSON.parse(data.toString())));
    await new Promise<void>((resolve) => ws.once("open", resolve));
    // Wait for replay_complete so we are live before ticking.
    const deadline = Date.now() + 5000;
    while (!messages.some((m) => m.type === "replay_complete")) {
      if (Date.now() > deadline) throw new Error("no replay_complete");
      await new Promise((r) => setTimeout(r, 10));
    }

    world.outcomes.push(runs(1), runs(1), runs(1), runs(1), runs(0), runs(0));
    await world.tick(6); // over 1 total 4 -> correct bucket, settles

    while (!messages.some((m) => m.type === "leaderboard")) {
      if (Date.now() > deadline) throw new Error("no leaderboard message");
      await new Promise((r) => setTimeout(r, 10));
    }
    const ballIndexes = messages
      .map((m, i) => (m.type === "ball" ? i : -1))
      .filter((i) => i >= 0);
    const leaderboardIndex = messages.findIndex((m) => m.type === "leaderboard");
    expect(Math.max(...ballIndexes)).toBeLessThan(leaderboardIndex);
    const boardMessage = messages[leaderboardIndex];
    expect(boardMessage.leaderboard[0].userId).toBe("user-a");
    expect(boardMessage.leaderboard[0].totalPoints).toBe(10);

    ws.close();
    await world.hub?.close();
    await new Promise<void>((resolve) => world.server?.close(() => resolve()));
  });
});
