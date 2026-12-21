import { loadEnv } from "../config/env.js";
import { createPool } from "./pool.js";
import { runMigrations } from "./migrate.js";

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is missing. Add it to .env first.");
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, env.NODE_ENV);
try {
  const applied = await runMigrations(pool);
  console.log(
    applied.length ? `Applied migrations: ${applied.join(", ")}` : "Database already up to date."
  );
} finally {
  await pool.end();
}
