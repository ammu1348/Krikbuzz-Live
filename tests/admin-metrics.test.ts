import { describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createApp } from "../server/src/app";
import { signToken } from "../server/src/auth/token";
import type { Env } from "../server/src/config/env";

// Phase 7 admin metrics: real COUNT(*) values, admin-only.
const env: Env = {
  PORT: 4000,
  NODE_ENV: "test",
  DATABASE_URL: "postgres://test",
  JWT_SECRET: "test-secret",
  JWT_EXPIRES_IN: "7d",
  CLIENT_ORIGIN: "http://localhost:5173",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: false,
  COMMENTARY_BATCH_SIZE: 72,
  COMMENTARY_MAX_WAIT_MS: 180000,
  COMMENTARY_POLL_MS: 5000
};

async function makeWorld(connectedFans?: () => number) {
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
  const app = createApp({
    env,
    users: createUserRepository(pool.query),
    pool,
    connectedFans
  });
  const fanToken = signToken(
    { sub: "fan-1", email: "fan@example.com", role: "fan" },
    env.JWT_SECRET,
    "7d"
  );
  const adminToken = signToken(
    { sub: "admin-1", email: "admin@example.com", role: "admin" },
    env.JWT_SECRET,
    "7d"
  );
  return { app, pool, fanToken, adminToken };
}

describe("admin metrics (Phase 7)", () => {
  it("rejects requests without a token (401)", async () => {
    const { app } = await makeWorld();
    const res = await request(app).get("/api/admin/metrics");
    expect(res.status).toBe(401);
  });

  it("rejects a fan token (403)", async () => {
    const { app, fanToken } = await makeWorld();
    const res = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${fanToken}`);
    expect(res.status).toBe(403);
  });

  it("returns real database counts for an admin (200)", async () => {
    const { app, pool, adminToken } = await makeWorld();
    // Seeded by migrations: 1 game, 0 balls/users/predictions/chat.
    await pool.query(
      `INSERT INTO users (id, email, password_hash, name, role)
       VALUES ('u1', 'a@example.com', 'x', 'A', 'fan')`
    );
    const res = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.metrics).toEqual({
      balls: 0,
      games: 1,
      users: 1,
      predictions: 0,
      settledPredictions: 0,
      chatMessages: 0,
      moderationEvents: 0,
      commentaryJobsPending: 0,
      commentaryJobsProcessing: 0,
      commentaryJobsCompleted: 0,
      commentaryJobsFailed: 0,
      lastCommentaryErrorCategory: null,
      aiCommentary: 0,
      templateCommentary: 0,
      connectedFans: 0,
      simulatorLive: false,
      // Phase 9C aggregated counters (counts only, since process start)
      securityEvents: expect.objectContaining({
        rejectedAuth: expect.any(Number),
        rateLimit: expect.any(Number),
        unauthorized: expect.any(Number),
        invalidRequests: expect.any(Number),
        rejectedChat: expect.any(Number),
        wsRejections: expect.any(Number)
      })
    });
  });
  it("reports the real connected-fans count from the hub callback", async () => {
    const { app, adminToken } = await makeWorld(() => 7);
    const res = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.metrics.connectedFans).toBe(7);
  });
});

// Step 7B: commentary job counts by status + safe error category.
import { commentaryErrorCategory } from "../server/src/routes/admin";

describe("admin commentary job metrics (Step 7B)", () => {
  it("counts pending/processing/completed/failed and categorizes last error", async () => {
    const { app, pool, adminToken } = await makeWorld();
    const insertBall = async (source: string) => {
      const res = await pool.query(
        `INSERT INTO balls (
           match_id, game_no, innings_no, over_no, delivery_no_in_over,
           legal_ball_no_in_over, batter_id, non_striker_id, bowler_id,
           runs_bat, extras_type, extras_runs, total_runs, is_legal,
           is_wicket, wicket_type, dismissed_player_id,
           score_after, wickets_after, legal_balls_after,
           commentary_text, commentary_source
         ) VALUES ('demo',1,1,1,1,1,'eme-1','eme-2','har-7',
           4,NULL,0,4,TRUE,FALSE,NULL,NULL,4,0,1,'line',$1)
         RETURNING seq`,
        [source]
      );
      return Number(res.rows[0].seq);
    };
    const pending = await insertBall("template");
    const processing = await insertBall("template");
    const failed = await insertBall("template");
    await insertBall("ai"); // completed: job row deleted on apply
    await pool.query(
      "INSERT INTO commentary_jobs (seq, status) VALUES ($1,'pending')", [pending]);
    await pool.query(
      "INSERT INTO commentary_jobs (seq, status) VALUES ($1,'processing')", [processing]);
    await pool.query(
      `INSERT INTO commentary_jobs (seq, status, attempts, last_error)
       VALUES ($1,'failed',3,'ai_unavailable:rate_limited: AI provider rate limit (HTTP 429)')`,
      [failed]);

    const res = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(res.status).toBe(200);
    expect(res.body.metrics).toMatchObject({
      commentaryJobsPending: 1,
      commentaryJobsProcessing: 1,
      commentaryJobsCompleted: 1,
      commentaryJobsFailed: 1,
      lastCommentaryErrorCategory: "ai_unavailable:rate_limited"
    });
  });

  it("error category strips values, names and free-form text", () => {
    expect(commentaryErrorCategory(null)).toBeNull();
    expect(commentaryErrorCategory("missing_line")).toBe("missing_line");
    expect(commentaryErrorCategory("validation:invented_number:87"))
      .toBe("validation:invented_number");
    expect(commentaryErrorCategory("validation:wrong_player:Milan Cross"))
      .toBe("validation:wrong_player");
    expect(commentaryErrorCategory("ai_unavailable:timeout: AI request timed out"))
      .toBe("ai_unavailable:timeout");
    expect(commentaryErrorCategory("weird free form <script>")).toBe("unknown");
  });
});
