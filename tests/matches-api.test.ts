import { beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import { createApp } from "../server/src/app";
import { signToken } from "../server/src/auth/token";
import type { Env } from "../server/src/config/env";
import type { DeliveryOutcome } from "../server/src/simulator/engine";

// API + simulator tick tests run the real migration SQL and the real tick
// transaction against in-memory Postgres (pg-mem), same as Phase 1.
const env: Env = {
  PORT: 4000,
  NODE_ENV: "test",
  DATABASE_URL: undefined,
  JWT_SECRET: "test-secret-that-is-at-least-32-characters",
  JWT_EXPIRES_IN: "7d",
  CLIENT_ORIGIN: "http://localhost:5173",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: false
};

let pool: DbPool;
let app: ReturnType<typeof createApp>;
let outcomes: DeliveryOutcome[] = [];
let adminToken: string;
let fanToken: string;

beforeAll(async () => {
  const db = newDb();
  db.public.registerFunction({
    name: "char_length",
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => value.length
  });
  const adapter = db.adapters.createPg();
  const pgPool = new adapter.Pool();
  pool = {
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

  const simulator = createSimulatorService({
    pool,
    ownerId: "test-simulator",
    outcomeProvider: () => outcomes.shift() ?? { kind: "runs", runs: 1 }
  });
  app = createApp({
    env,
    users: createUserRepository(pool.query),
    matches: createMatchRepository(pool),
    simulator
  });

  adminToken = signToken(
    { sub: "admin-1", email: "admin@example.com", role: "admin" },
    env.JWT_SECRET,
    "7d"
  );
  fanToken = signToken(
    { sub: "fan-1", email: "fan@example.com", role: "fan" },
    env.JWT_SECRET,
    "7d"
  );
});

describe("matches API", () => {
  it("GET /api/matches lists the simulated demo match with a score summary", async () => {
    const res = await request(app).get("/api/matches");
    expect(res.status).toBe(200);
    expect(res.body.matches).toHaveLength(1);
    const demo = res.body.matches[0];
    expect(demo.id).toBe("demo");
    expect(demo.isSimulated).toBe(true);
    expect(demo.teamA).toBe("Emerald City XI");
    expect(demo.gameNo).toBe(1);
    expect(demo.overs).toBe("0.0");
  });

  it("unknown match id returns 404 on balls and scorecard", async () => {
    expect((await request(app).get("/api/matches/nope/balls")).status).toBe(404);
    expect(
      (await request(app).get("/api/matches/nope/scorecard")).status
    ).toBe(404);
  });

  it("invalid since returns 400", async () => {
    expect(
      (await request(app).get("/api/matches/demo/balls?since=-1")).status
    ).toBe(400);
    expect(
      (await request(app).get("/api/matches/demo/balls?since=abc")).status
    ).toBe(400);
    expect(
      (await request(app).get("/api/matches/demo/balls?since=1.5")).status
    ).toBe(400);
  });
});

describe("simulate endpoint auth", () => {
  it("no token returns 401, fan returns 403", async () => {
    expect((await request(app).post("/api/matches/demo/simulate")).status).toBe(401);
    const fan = await request(app)
      .post("/api/matches/demo/simulate")
      .set("Authorization", `Bearer ${fanToken}`);
    expect(fan.status).toBe(403);
  });

  it("admin generates exactly one ball with template commentary + job row", async () => {
    outcomes = [{ kind: "runs", runs: 4 }];
    const res = await request(app)
      .post("/api/matches/demo/simulate")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(201);
    expect(res.body.ball.type).toBe("ball");
    expect(res.body.ball.totalRuns).toBe(4);
    expect(res.body.ball.commentarySource).toBe("template");
    expect(res.body.ball.commentary).toContain("FOUR");

    const jobs = await pool.query(
      "SELECT status FROM commentary_jobs WHERE seq = $1",
      [res.body.ball.seq]
    );
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].status).toBe("pending");
  });
});

describe("balls replay + scorecard", () => {
  it("balls?since returns ascending balls after since, across gaps", async () => {
    outcomes = [
      { kind: "runs", runs: 1 },
      { kind: "wide" },
      { kind: "wicket" },
      { kind: "runs", runs: 6 }
    ];
    const seqs: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await request(app)
        .post("/api/matches/demo/simulate")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(201);
      seqs.push(res.body.ball.seq);
    }

    // Delete one ball to create a sequence gap, replay must still work.
    await pool.query("DELETE FROM commentary_jobs WHERE seq = $1", [seqs[1]]);
    await pool.query("DELETE FROM balls WHERE seq = $1", [seqs[1]]);

    const res = await request(app).get(
      `/api/matches/demo/balls?since=${seqs[0] - 1}`
    );
    expect(res.status).toBe(200);
    const returned = res.body.balls.map((b: any) => b.seq);
    expect(returned).toEqual([...returned].sort((a, b) => a - b));
    expect(returned).toContain(seqs[0]);
    expect(returned).toContain(seqs[2]);
    expect(returned).toContain(seqs[3]);
    expect(returned).not.toContain(seqs[1]);

    const afterAll = await request(app).get(
      `/api/matches/demo/balls?since=${seqs[3]}`
    );
    expect(afterAll.body.balls).toEqual([]);
  });

  it("scorecard derives batting, bowling, extras and fall of wickets", async () => {
    const res = await request(app).get("/api/matches/demo/scorecard");
    expect(res.status).toBe(200);
    expect(res.body.match.id).toBe("demo");
    const current = res.body.currentInnings;
    expect(current.innings).toBe(1);
    expect(current.score).toBeGreaterThan(0);
    expect(Array.isArray(current.batting)).toBe(true);
    expect(current.batting.length).toBeGreaterThanOrEqual(2);
    expect(current.bowling.length).toBeGreaterThanOrEqual(1);
    expect(current.extras).toHaveProperty("wides");
    expect(current.fallOfWickets.length).toBe(1);
    expect(current.striker).not.toBeNull();
    expect(current.bowler).not.toBeNull();
    expect(Array.isArray(res.body.lastBalls)).toBe(true);
  });

  it("a second simulator instance cannot tick while the lease is held", async () => {
    const other = createSimulatorService({ pool, ownerId: "other-instance" });
    const result = await other.tick("demo");
    expect(result.status).toBe("skipped");
  });
});
