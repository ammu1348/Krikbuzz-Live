import { readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DbPool } from "./pool.js";

// Migrations run on one dedicated client from pool.connect(). A
// transaction belongs to a single connection: BEGIN, the migration SQL
// and COMMIT must all run on that same client, never through pool.query
// where each statement may land on a different connection.
export async function runMigrations(
  pool: DbPool,
  migrationsDir?: string
): Promise<string[]> {
  // Dev (tsx): server/src/db -> project root is 3 ups. Compiled:
  // server/dist/server/src/db -> project root is 5 ups. cwd is the
  // project root on Render and locally. First existing candidate wins.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const dir =
    migrationsDir ??
    [
      path.resolve(process.cwd(), "migrations"),
      path.resolve(here, "../../../migrations"),
      path.resolve(here, "../../../../../migrations")
    ].find((candidate) => existsSync(candidate)) ??
    path.resolve(process.cwd(), "migrations");

  const client = await pool.connect();
  try {
    const tableCheck = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = 'schema_migrations'`
    );
    if (tableCheck.rows.length === 0) {
      await client.query(
        `CREATE TABLE schema_migrations (
           name TEXT PRIMARY KEY,
           applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
         )`
      );
    }

    const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
    const applied: string[] = [];

    for (const file of files) {
      const existing = await client.query(
        "SELECT name FROM schema_migrations WHERE name = $1",
        [file]
      );
      if (existing.rows.length > 0) continue;
      const sql = await readFile(path.join(dir, file), "utf8");
      // One transaction per migration: a half-applied schema is never
      // left behind, and a failed migration is not recorded as applied.
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
        await client.query("COMMIT");
        applied.push(file);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }
    return applied;
  } finally {
    // Always return the client to the pool, success or failure.
    client.release();
  }
}
