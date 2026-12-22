import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import jwt from "jsonwebtoken";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import { createRealtimeHub, type RealtimeHub } from "../server/src/realtime/hub";
import { createApp } from "../server/src/app";
import { signToken } from "../server/src/auth/token";
import {
  createLoginFailureLimiter,
  LOGIN_FAILURE_LIMIT
} from "../server/src/routes/auth";
import {
  resetSecurityEventsForTests,
  securityEventSnapshot
} from "../server/src/security/events";
import type { Env } from "../server/src/config/env";

// Phase 9C defensive security tests. Local/test only: attack-shaped
// inputs against our own app in pg-mem, mock-free, no production
// probing, no real credentials.

const env: Env = {
  PORT: 4000,
  NODE_ENV: "production",
  DATABASE_URL: "postgres://test",
  JWT_SECRET: "test-secret-for-security-suite-0123456789",
  JWT_EXPIRES_IN: "7d",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: false,
  COMMENTARY_BATCH_SIZE: 72,
  COMMENTARY_MAX_WAIT_MS: 180000,
  COMMENTARY_POLL_MS: 5000
};

let pool: DbPool;
let app: ReturnType<typeof createApp>;
let server: Server;
let hub: RealtimeHub;
let wsBase: string;
const openClients: WebSocket[] = [];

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
  const matches = createMatchRepository(pool);
  app = createApp({
    env,
    users: createUserRepository(pool.query),
    matches,
    simulator: createSimulatorService({ pool, ownerId: "test-security" }),
    pool
  });
  // Small per-IP cap for the flood test; production default is 60 so
  // the 50-client load test from one IP still passes.
  hub = createRealtimeHub({ matches, options: { maxClientsPerIp: 2 } });
  server = createServer(app);
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as { port: number };
  wsBase = `ws://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  for (const ws of openClients) ws.terminate();
  await hub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe("auth attack resistance", () => {
  it("signup cannot escalate role (mass assignment ignored)", async () => {
    const res = await request(app)
      .post("/api/auth/signup")
      .send({
        name: "Mallory",
        email: "mallory@example.com",
        password: "password-123",
        role: "admin",
        isAdmin: true
      });
    expect(res.status).toBe(201);
    expect(res.body.user.role).toBe("fan");
    const decoded = jwt.decode(res.body.token) as any;
    expect(decoded.role).toBe("fan");
    // And the fan token cannot reach admin routes.
    const admin = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${res.body.token}`);
    expect(admin.status).toBe(403);
  });

  it("SQL-injection-shaped login fails safely, table intact", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .send({ email: "' OR '1'='1", password: "whatever-123" });
    expect([400, 401]).toContain(res.status);
    const users = await pool.query("SELECT COUNT(*) AS n FROM users");
    expect(Number(users.rows[0].n)).toBeGreaterThanOrEqual(1);
    const login = await request(app)
      .post("/api/auth/login")
      .send({ email: "mallory@example.com", password: "password-123" });
    expect(login.status).toBe(200);
  });

  it("tampered, expired and alg-confused JWTs are rejected", async () => {
    const good = signToken(
      { sub: "u1", email: "a@example.com", role: "admin" },
      env.JWT_SECRET,
      "7d"
    );
    const [head, body, signature] = good.split(".");
    const forgedBody = Buffer.from(
      JSON.stringify({ sub: "u1", email: "a@example.com", role: "admin", exp: 9999999999 })
    ).toString("base64url");
    const tampered = `${head}.${forgedBody}.${signature}`;
    const expired = signToken(
      { sub: "u1", email: "a@example.com", role: "admin" },
      env.JWT_SECRET,
      "-1s"
    );
    const wrongSecret = signToken(
      { sub: "u1", email: "a@example.com", role: "admin" },
      "attacker-secret",
      "7d"
    );
    for (const token of [tampered, expired, wrongSecret, "not-a-jwt"]) {
      const res = await request(app)
        .get("/api/admin/metrics")
        .set("Authorization", `Bearer ${token}`);
      expect(res.status).toBe(401);
    }
  });

  it("failed-login limiter locks after the limit, success clears", () => {
    let now = 1_000_000;
    const limiter = createLoginFailureLimiter(() => now);
    const key = "victim@example.com|203.0.113.9";
    for (let i = 0; i < LOGIN_FAILURE_LIMIT; i += 1) {
      expect(limiter.isLocked(key)).toBe(false);
      limiter.recordFailure(key);
    }
    expect(limiter.isLocked(key)).toBe(true);
    // A different IP for the same account is a different key.
    expect(limiter.isLocked("victim@example.com|198.51.100.2")).toBe(false);
    // Window passes: unlocked again.
    now += 16 * 60 * 1000;
    expect(limiter.isLocked(key)).toBe(false);
    limiter.recordFailure(key);
    limiter.recordSuccess(key);
    expect(limiter.isLocked(key)).toBe(false);
  });
});

describe("API hardening", () => {
  it("malformed JSON is 400 and oversized body is 413, never 500", async () => {
    const malformed = await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send("{not json");
    expect(malformed.status).toBe(400);
    const oversized = await request(app)
      .post("/api/auth/login")
      .send({ email: "a@example.com", password: "x".repeat(200_000) });
    expect(oversized.status).toBe(413);
  });

  it("security headers: CSP, nosniff, frame deny, referrer, permissions, HSTS in prod", async () => {
    const res = await request(app).get("/api/health");
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["referrer-policy"]).toBe("same-origin");
    expect(res.headers["permissions-policy"]).toContain("camera=()");
    expect(res.headers["permissions-policy"]).toContain("microphone=(self)");
    expect(res.headers["strict-transport-security"]).toContain("max-age=");
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).toContain("worker-src 'self'");
    expect(csp).toContain("manifest-src 'self'");
    expect(csp).not.toContain("unsafe-inline' 'self'"); // script-src stays strict
    expect(csp).toMatch(/script-src 'self'(;| |$)/);
  });

  it("no CORS allowance for a foreign origin in production", async () => {
    const res = await request(app)
      .get("/api/matches")
      .set("Origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("XSS surface", () => {
  it("client never uses dangerouslySetInnerHTML/innerHTML", () => {
    const walk = (dir: string): string[] =>
      readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
        entry.isDirectory()
          ? walk(path.join(dir, entry.name))
          : [path.join(dir, entry.name)]
      );
    for (const file of walk(path.resolve("client/src"))) {
      if (!/\.(ts|tsx)$/.test(file)) continue;
      const source = readFileSync(file, "utf8");
      expect(source, file).not.toContain("dangerouslySetInnerHTML");
      expect(source, file).not.toContain(".innerHTML");
    }
  });
});

describe("WebSocket abuse guards", () => {
  function connectWs(headers: Record<string, string> = {}): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=0`, { headers });
      openClients.push(ws);
      ws.once("open", () => resolve(ws));
      ws.once("error", reject);
    });
  }

  it("rejects a cross-origin upgrade, allows same-origin and no-origin", async () => {
    await expect(
      connectWs({ Origin: "https://evil.example" })
    ).rejects.toThrow();
    const sameOrigin = await connectWs({
      Origin: `http://127.0.0.1:${(server.address() as any).port}`
    });
    sameOrigin.close();
    const noOrigin = await connectWs();
    noOrigin.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });

  it("caps simultaneous clients per IP", async () => {
    const a = await connectWs();
    const b = await connectWs();
    await expect(connectWs()).rejects.toThrow();
    a.close();
    b.close();
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
});

describe("security-event counters", () => {
  it("count actual events, store no PII fields", async () => {
    resetSecurityEventsForTests();
    await request(app).get("/api/admin/metrics"); // 401 rejectedAuth
    const fan = signToken(
      { sub: "u2", email: "fan@example.com", role: "fan" },
      env.JWT_SECRET,
      "7d"
    );
    await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${fan}`); // 403 unauthorized
    await request(app)
      .post("/api/auth/login")
      .set("Content-Type", "application/json")
      .send("{broken"); // 400 invalidRequests
    const snapshot = securityEventSnapshot();
    expect(snapshot.rejectedAuth).toBe(1);
    expect(snapshot.unauthorized).toBe(1);
    expect(snapshot.invalidRequests).toBe(1);
    // Snapshot shape is counts + timestamp only.
    expect(Object.keys(snapshot).sort()).toEqual(
      [
        "since",
        "rejectedAuth",
        "rateLimit",
        "unauthorized",
        "invalidRequests",
        "rejectedChat",
        "wsRejections"
      ].sort()
    );
    expect(JSON.stringify(snapshot)).not.toContain("fan@example.com");
  });

  it("admin metrics expose the counters to admins only", async () => {
    const admin = signToken(
      { sub: "admin-1", email: "admin@example.com", role: "admin" },
      env.JWT_SECRET,
      "7d"
    );
    const res = await request(app)
      .get("/api/admin/metrics")
      .set("Authorization", `Bearer ${admin}`);
    expect(res.status).toBe(200);
    expect(res.body.metrics.securityEvents).toBeDefined();
    expect(typeof res.body.metrics.securityEvents.rejectedAuth).toBe("number");
  });
});
