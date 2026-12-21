import { loadEnv } from "../config/env.js";
import { createPool, poolQuery } from "./pool.js";
import { createUserRepository } from "./repositories/users.js";
import { hashPassword } from "../auth/password.js";

// Admin accounts are created only here, from environment variables.
// Public signup can never create an admin.
const env = loadEnv();
const { ADMIN_NAME, ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;
if (!env.DATABASE_URL || !ADMIN_EMAIL || !ADMIN_PASSWORD) {
  console.error("Set DATABASE_URL, ADMIN_EMAIL and ADMIN_PASSWORD in .env first.");
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, env.NODE_ENV);
try {
  const users = createUserRepository(poolQuery(pool));
  const admin = await users.upsertAdmin({
    name: ADMIN_NAME || "Admin",
    email: ADMIN_EMAIL.trim().toLowerCase(),
    passwordHash: await hashPassword(ADMIN_PASSWORD)
  });
  console.log(`Admin ready: ${admin.email} (role: ${admin.role})`);
} finally {
  await pool.end();
}
