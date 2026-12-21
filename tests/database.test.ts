import { beforeAll, describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import { createUserRepository, DuplicateEmailError } from "../server/src/db/repositories/users";
import type { DbPool, QueryFn } from "../server/src/db/pool";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";

// These tests run the real migration SQL against an in-memory Postgres
// (pg-mem), so schema mistakes fail here before they reach Neon.
let query: QueryFn;
let pool: DbPool;
let releasedClients = 0;

beforeAll(async () => {
  const db = newDb();
  // pg-mem does not implement char_length; real PostgreSQL does.
  db.public.registerFunction({
    name: "char_length",
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => value.length
  });
  const adapter = db.adapters.createPg();
  const pgPool = new adapter.Pool();
  query = async (text, params = []) => {
    const result = await pgPool.query(text, params);
    return { rows: result.rows, rowCount: result.rowCount };
  };
  pool = {
    query,
    async connect() {
      const client = await pgPool.connect();
      return {
        query: async (text, params = []) => {
          const result = await client.query(text, params);
          return { rows: result.rows, rowCount: result.rowCount };
        },
        release: () => {
          releasedClients += 1;
          client.release();
        }
      };
    },
    end: () => pgPool.end()
  };
  await runMigrations(pool, path.resolve("migrations"));
});

describe("database schema", () => {
  it("seeds the simulated demo match and 22 fictional players", async () => {
    const match = await query("SELECT id, is_simulated FROM matches WHERE id = 'demo'");
    expect(match.rows[0].is_simulated).toBe(true);
    const players = await query("SELECT COUNT(*)::int AS count FROM players");
    expect(players.rows[0].count).toBe(22);
  });

  it("database rejects duplicate emails", async () => {
    const users = createUserRepository(query);
    await users.create({ name: "A", email: "dup@example.com", passwordHash: "hash" });
    await expect(
      users.create({ name: "B", email: "dup@example.com", passwordHash: "hash" })
    ).rejects.toBeInstanceOf(DuplicateEmailError);
  });

  it("ball seq is monotonic and replay works across sequence gaps", async () => {
    const insertBall = async () => {
      const result = await query(
        `INSERT INTO balls (
           match_id, game_no, innings_no, over_no, delivery_no_in_over,
           legal_ball_no_in_over, batter_id, non_striker_id, bowler_id,
           total_runs, is_legal, score_after, wickets_after, legal_balls_after
         ) VALUES ('demo', 1, 1, 1, 1, 1, 'eme-1', 'eme-2', 'har-7', 1, TRUE, 1, 0, 1)
         RETURNING seq`
      );
      return Number(result.rows[0].seq);
    };

    const first = await insertBall();
    const second = await insertBall();
    expect(second).toBeGreaterThan(first);

    // Simulate a gap (a rolled-back transaction consumes a sequence value).
    await query("DELETE FROM balls WHERE seq = $1", [second]);
    const third = await insertBall();
    expect(third).toBeGreaterThan(second);

    // Replay contract: everything after `since`, in order, gaps included.
    const replay = await query(
      "SELECT seq FROM balls WHERE match_id = 'demo' AND seq > $1 ORDER BY seq ASC",
      [first]
    );
    expect(replay.rows.map((r: any) => Number(r.seq))).toEqual([third]);
  });

  it("database rejects a duplicate prediction for the same over", async () => {
    const users = createUserRepository(query);
    const user = await users.create({
      name: "P",
      email: "predictor@example.com",
      passwordHash: "hash"
    });
    const insert = () =>
      query(
        `INSERT INTO predictions (id, user_id, match_id, game_no, innings_no, over_no, bucket)
         VALUES ($1, $2, 'demo', 1, 1, 5, '6-10')`,
        [crypto.randomUUID(), user.id]
      );
    await insert();
    await expect(insert()).rejects.toThrow();
  });

  it("migrations are idempotent", async () => {
    const applied = await runMigrations(pool, path.resolve("migrations"));
    expect(applied).toEqual([]);
  });
});

describe("migration transactions", () => {
  it("rolls back a failed migration and releases the client", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "krikbuzz-migrations-"));
    await query("CREATE TABLE rollback_probe (id INT)");
    await writeFile(
      path.join(dir, "999_bad.sql"),
      "INSERT INTO rollback_probe VALUES (1); INSERT INTO missing_table VALUES (1);"
    );
    const before = releasedClients;
    await expect(runMigrations(pool, dir)).rejects.toThrow();
    expect(releasedClients).toBeGreaterThan(before);
    const probe = await query("SELECT id FROM rollback_probe");
    expect(probe.rows).toEqual([]);
    const recorded = await query(
      "SELECT name FROM schema_migrations WHERE name = '999_bad.sql'"
    );
    expect(recorded.rows).toEqual([]);
  });
});
