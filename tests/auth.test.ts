import { describe, expect, it } from "vitest";
import request from "supertest";
import { createApp } from "../server/src/app";
import type { Env } from "../server/src/config/env";
import {
  DuplicateEmailError,
  type UserRecord,
  type UserRepository
} from "../server/src/db/repositories/users";

const env: Env = {
  PORT: 4000,
  NODE_ENV: "test",
  DATABASE_URL: undefined,
  JWT_SECRET: "test-secret-that-is-at-least-32-characters-long",
  JWT_EXPIRES_IN: "7d",
  CLIENT_ORIGIN: "http://localhost:5173",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: false,
  COMMENTARY_BATCH_SIZE: 72,
  COMMENTARY_MAX_WAIT_MS: 180000,
  COMMENTARY_POLL_MS: 5000
};

function fakeUsers(): UserRepository {
  const byEmail = new Map<string, UserRecord>();
  return {
    async create(input) {
      if (byEmail.has(input.email)) throw new DuplicateEmailError();
      const user: UserRecord = { id: `id-${byEmail.size + 1}`, role: "fan", ...input };
      byEmail.set(input.email, user);
      return user;
    },
    async findByEmail(email) {
      return byEmail.get(email) ?? null;
    },
    async upsertAdmin(input) {
      const user: UserRecord = { id: "admin-id", role: "admin", ...input };
      byEmail.set(input.email, user);
      return user;
    }
  };
}

describe("health contract", () => {
  it("GET /api/health returns exactly {status: ok}", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok" });
  });
});

describe("auth API", () => {
  it("signup creates a fan even if the client sends role admin", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ name: "Ammu", email: "Ammu@Example.com", password: "password123", role: "admin" });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe("fan");
    expect(res.body.user.email).toBe("ammu@example.com");
    expect(typeof res.body.token).toBe("string");
  });

  it("duplicate email returns 409", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const body = { name: "A", email: "a@example.com", password: "password123" };
    await request(app).post("/api/auth/signup").send(body);
    const res = await request(app).post("/api/auth/signup").send(body);
    expect(res.status).toBe(409);
  });

  it("short password returns 400", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const res = await request(app)
      .post("/api/auth/signup")
      .send({ name: "A", email: "a@example.com", password: "short" });
    expect(res.status).toBe(400);
  });

  it("rejects passwords over bcrypt's 72-byte limit, counting Unicode bytes", async () => {
    const app = createApp({ env, users: fakeUsers() });
    // 37 x 'é' = 74 UTF-8 bytes, even though it is only 37 characters.
    const tooLong = await request(app)
      .post("/api/auth/signup")
      .send({ name: "A", email: "long@example.com", password: "é".repeat(37) });
    expect(tooLong.status).toBe(400);
    // 36 x 'é' = exactly 72 bytes: accepted.
    const exact = await request(app)
      .post("/api/auth/signup")
      .send({ name: "A", email: "exact@example.com", password: "é".repeat(36) });
    expect(exact.status).toBe(201);
  });

  it("login works, wrong password and unknown email both return 401", async () => {
    const app = createApp({ env, users: fakeUsers() });
    await request(app)
      .post("/api/auth/signup")
      .send({ name: "A", email: "a@example.com", password: "password123" });

    const ok = await request(app)
      .post("/api/auth/login")
      .send({ email: "a@example.com", password: "password123" });
    expect(ok.status).toBe(200);
    expect(ok.body.user.email).toBe("a@example.com");

    const wrong = await request(app)
      .post("/api/auth/login")
      .send({ email: "a@example.com", password: "wrong-password" });
    expect(wrong.status).toBe(401);

    const unknown = await request(app)
      .post("/api/auth/login")
      .send({ email: "nobody@example.com", password: "password123" });
    expect(unknown.status).toBe(401);
    expect(unknown.body.error).toBe(wrong.body.error);
  });
});

describe("role enforcement", () => {
  it("admin endpoint rejects missing token with 401", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const res = await request(app).get("/api/admin/status");
    expect(res.status).toBe(401);
  });

  it("admin endpoint rejects a fan token with 403", async () => {
    const app = createApp({ env, users: fakeUsers() });
    const signup = await request(app)
      .post("/api/auth/signup")
      .send({ name: "Fan", email: "fan@example.com", password: "password123" });
    const res = await request(app)
      .get("/api/admin/status")
      .set("Authorization", `Bearer ${signup.body.token}`);
    expect(res.status).toBe(403);
  });
});
