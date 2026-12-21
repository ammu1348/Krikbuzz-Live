import { beforeAll, describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import {
  createSimulatorService,
  releaseLeaseWithTimeout
} from "../server/src/simulator/tick";

// Lease release on graceful shutdown (Phase 3 v2): a restarted process
// must be able to tick immediately, and releasing someone else's lease
// must be a no-op.
let pool: DbPool;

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
});

describe("simulator lease release", () => {
  it("owner release lets another instance tick immediately", async () => {
    const first = createSimulatorService({ pool, ownerId: "instance-a" });
    const second = createSimulatorService({ pool, ownerId: "instance-b" });

    expect((await first.tick("demo")).status).toBe("ball");
    // Lease held by A: B cannot tick.
    expect((await second.tick("demo")).status).toBe("skipped");

    // Graceful shutdown of A releases the lease...
    expect(await first.releaseLease("demo")).toBe(true);
    const row = await pool.query(
      "SELECT lease_owner, lease_expires_at FROM simulator_state WHERE match_id = 'demo'"
    );
    expect(row.rows[0].lease_owner).toBeNull();
    expect(row.rows[0].lease_expires_at).toBeNull();

    // ...so the restarted instance ticks without waiting for expiry.
    expect((await second.tick("demo")).status).toBe("ball");
  });

  it("releasing someone else's lease is a no-op", async () => {
    const owner = createSimulatorService({ pool, ownerId: "instance-b" });
    const stranger = createSimulatorService({ pool, ownerId: "instance-c" });
    // instance-b holds the lease from the previous test.
    expect(await stranger.releaseLease("demo")).toBe(false);
    expect((await stranger.tick("demo")).status).toBe("skipped");
    expect(await owner.releaseLease("demo")).toBe(true);
  });

  it("releaseLeaseWithTimeout bounds a stuck release and logs", async () => {
    const logs: string[] = [];
    const stuck = {
      releaseLease: () => new Promise<boolean>(() => undefined)
    };
    const result = await releaseLeaseWithTimeout(stuck, 20, (m) => logs.push(m));
    expect(result).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("lease release");

    const failing = {
      releaseLease: async () => {
        throw new Error("db gone");
      }
    };
    expect(await releaseLeaseWithTimeout(failing, 1000, (m) => logs.push(m))).toBe(
      false
    );
    expect(logs[1]).toContain("db gone");
  });
});
