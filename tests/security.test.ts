import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { WebSocket } from "ws";
import jwt from "jsonwebtoken";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import {
  createRealtimeHub,
  resolveClientIp,
  type RealtimeHub,
  type RealtimeHubOptions
} from "../server/src/realtime/hub";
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

// ---------------------------------------------------------------------------
// Connection-slot reservations: the per-IP/total limits must hold under
// CONCURRENT upgrades. Before the fix, counts were read from established
// room members before `await getMatchSummary`, so every simultaneous
// upgrade passed the check while the lookup was in flight; and
// x-forwarded-for was trusted unconditionally, so a direct client could
// spoof a fresh IP per connection. These tests use dedicated hubs with a
// fake matches repo whose summary lookup can be held open (deferred), so
// the race window is deterministic instead of timing-dependent.
// ---------------------------------------------------------------------------

describe("resolveClientIp", () => {
  it("ignores x-forwarded-for unless trustProxy is on", () => {
    const headers = { "x-forwarded-for": "203.0.113.9" };
    expect(resolveClientIp(headers, "127.0.0.1", false)).toBe("127.0.0.1");
    expect(resolveClientIp(headers, "127.0.0.1", true)).toBe("203.0.113.9");
  });

  it("with one trusted hop takes the LAST entry (appended by the proxy), never spoofed left entries", () => {
    // Render appends the real client IP: [spoofed..., realClient].
    expect(
      resolveClientIp(
        { "x-forwarded-for": "1.1.1.1, 2.2.2.2, 203.0.113.9" },
        "10.0.0.1",
        true
      )
    ).toBe("203.0.113.9");
  });

  it("falls back to the peer for missing/invalid/oversized last entries, without using earlier entries", () => {
    const peer = "10.0.0.1";
    expect(resolveClientIp({}, peer, true)).toBe(peer);
    expect(
      resolveClientIp({ "x-forwarded-for": "203.0.113.9, garbage" }, peer, true)
    ).toBe(peer);
    expect(
      resolveClientIp(
        { "x-forwarded-for": `203.0.113.9, ${"9".repeat(200)}` },
        peer,
        true
      )
    ).toBe(peer);
    expect(resolveClientIp({}, undefined, true)).toBe("unknown");
  });

  it("normalises case, brackets and IPv4-mapped IPv6 into one bucket", () => {
    expect(
      resolveClientIp({ "x-forwarded-for": " [2001:DB8::1] " }, "10.0.0.1", true)
    ).toBe("2001:db8::1");
    expect(resolveClientIp({}, "::ffff:127.0.0.1", false)).toBe("127.0.0.1");
  });
});

describe("WebSocket connection-slot reservations (concurrent)", () => {
  const summary = { id: "demo" } as any;
  const sleep = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  async function waitFor(predicate: () => boolean, timeoutMs = 3000) {
    const start = Date.now();
    while (!predicate()) {
      if (Date.now() - start > timeoutMs) {
        throw new Error("waitFor timed out");
      }
      await sleep(5);
    }
  }

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  interface TestHub {
    hub: RealtimeHub;
    wsBase: string;
    port: number;
    clients: WebSocket[];
    close(): Promise<void>;
  }

  async function startHub(
    options: RealtimeHubOptions,
    getMatchSummary: (matchId: string) => Promise<any> = async () => summary
  ): Promise<TestHub> {
    const hub = createRealtimeHub({
      matches: { getMatchSummary, listBalls: async () => [] },
      options
    });
    const srv = createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    hub.attach(srv);
    await new Promise<void>((resolve) =>
      srv.listen(0, "127.0.0.1", resolve)
    );
    const port = (srv.address() as { port: number }).port;
    const clients: WebSocket[] = [];
    return {
      hub,
      port,
      clients,
      wsBase: `ws://127.0.0.1:${port}`,
      async close() {
        for (const ws of clients) ws.terminate();
        await hub.close();
        srv.closeAllConnections?.();
        await new Promise<void>((resolve) => srv.close(() => resolve()));
      }
    };
  }

  type Outcome =
    | { opened: true }
    | { opened: false; status?: number; error?: string };

  function attempt(
    t: TestHub,
    headers: Record<string, string> = {},
    query = "matchId=demo&since=0"
  ): { ws: WebSocket; outcome: Promise<Outcome> } {
    const ws = new WebSocket(`${t.wsBase}/ws?${query}`, { headers });
    t.clients.push(ws);
    ws.on("error", () => {}); // outcome below carries the first error
    const outcome = new Promise<Outcome>((resolve) => {
      ws.once("open", () => resolve({ opened: true }));
      ws.once("unexpected-response", (_req, res) => {
        res.resume();
        resolve({ opened: false, status: res.statusCode });
      });
      ws.once("error", (err) =>
        resolve({ opened: false, error: String(err) })
      );
    });
    return { ws, outcome };
  }

  it("per-IP limit holds when many upgrades race a slow match lookup; disconnect frees exactly one slot", async () => {
    const gate = deferred<any>();
    let lookups = 0;
    const t = await startHub({ maxClientsPerIp: 2 }, () => {
      lookups += 1;
      return gate.promise;
    });
    try {
      // Fire 10 upgrades at once while the lookup is held open.
      const attempts = Array.from({ length: 10 }, () => attempt(t));
      const settled: Outcome[] = [];
      for (const a of attempts) {
        void a.outcome.then((o) => settled.push(o));
      }
      // 8 must be rejected 429 BEFORE the lookup resolves; only the
      // 2 slot holders may reach getMatchSummary. Reservations are
      // not established clients, so clientCount stays 0.
      await waitFor(() => settled.length === 8);
      expect(settled.every((o) => !o.opened && o.status === 429)).toBe(true);
      expect(lookups).toBe(2);
      expect(t.hub.clientCount()).toBe(0);

      gate.resolve(summary);
      const outcomes = await Promise.all(attempts.map((a) => a.outcome));
      expect(outcomes.filter((o) => o.opened)).toHaveLength(2);
      expect(
        outcomes.filter((o) => !o.opened && o.status === 429)
      ).toHaveLength(8);
      await waitFor(() => t.hub.clientCount() === 2);

      // Still full: one more is 429.
      expect(await attempt(t).outcome).toMatchObject({
        opened: false,
        status: 429
      });

      // Disconnect one: exactly one slot frees (no double-release
      // from close+error+socket-close all firing).
      const open = attempts.filter((_, i) => outcomes[i].opened);
      open[0].ws.close();
      await waitFor(() => t.hub.clientCount() === 1);
      const refill = [attempt(t), attempt(t)];
      const refillOutcomes = await Promise.all(
        refill.map((a) => a.outcome)
      );
      expect(refillOutcomes.filter((o) => o.opened)).toHaveLength(1);
      expect(
        refillOutcomes.filter((o) => !o.opened && o.status === 429)
      ).toHaveLength(1);
    } finally {
      gate.resolve(summary);
      await t.close();
    }
  });

  it("total limit holds under concurrent upgrades from distinct trusted IPs", async () => {
    const gate = deferred<any>();
    let lookups = 0;
    const t = await startHub(
      { maxClientsPerIp: 1, maxClientsTotal: 2, trustProxy: true },
      () => {
        lookups += 1;
        return gate.promise;
      }
    );
    try {
      // Distinct last-XFF IPs, so per-IP (1 each) cannot explain a
      // rejection: only the total cap of 2 can.
      const attempts = Array.from({ length: 6 }, (_, i) =>
        attempt(t, { "x-forwarded-for": `203.0.113.${10 + i}` })
      );
      const settled: Outcome[] = [];
      for (const a of attempts) {
        void a.outcome.then((o) => settled.push(o));
      }
      await waitFor(() => settled.length === 4);
      expect(settled.every((o) => !o.opened && o.status === 429)).toBe(true);
      expect(lookups).toBe(2);

      gate.resolve(summary);
      const outcomes = await Promise.all(attempts.map((a) => a.outcome));
      expect(outcomes.filter((o) => o.opened)).toHaveLength(2);
      await waitFor(() => t.hub.clientCount() === 2);
    } finally {
      gate.resolve(summary);
      await t.close();
    }
  });

  it("slot is released after match-not-found and after DB error, so a later client can connect", async () => {
    let mode: "missing" | "error" | "ok" = "missing";
    const t = await startHub(
      { maxClientsPerIp: 1, maxClientsTotal: 1 },
      async () => {
        if (mode === "missing") return null;
        if (mode === "error") throw new Error("db down");
        return summary;
      }
    );
    try {
      expect(await attempt(t).outcome).toMatchObject({
        opened: false,
        status: 404
      });
      mode = "error";
      // 500 (not 429) proves the 404 attempt released its slot.
      expect(await attempt(t).outcome).toMatchObject({
        opened: false,
        status: 500
      });
      mode = "ok";
      // Opening proves the DB-error attempt released its slot too.
      expect(await attempt(t).outcome).toMatchObject({ opened: true });
      await waitFor(() => t.hub.clientCount() === 1);
    } finally {
      await t.close();
    }
  });

  it("slot is released when ws aborts the handshake (bad Sec-WebSocket-Key)", async () => {
    const t = await startHub({ maxClientsPerIp: 1, maxClientsTotal: 1 });
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: t.port,
            path: "/ws?matchId=demo&since=0",
            headers: {
              Connection: "Upgrade",
              Upgrade: "websocket",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": "not-a-valid-key"
            }
          },
          (res) => {
            res.resume();
            res.on("end", () => resolve(res.statusCode ?? 0));
          }
        );
        req.on("upgrade", () => reject(new Error("unexpected upgrade")));
        req.on("error", reject);
        req.end();
      });
      expect(status).toBe(400);
      // The aborted upgrade must not hold the only slot.
      expect(await attempt(t).outcome).toMatchObject({ opened: true });
    } finally {
      await t.close();
    }
  });

  it("no leak when the socket dies during the match lookup", async () => {
    const gate = deferred<any>();
    let lookups = 0;
    const t = await startHub(
      { maxClientsPerIp: 1, maxClientsTotal: 1 },
      () => {
        lookups += 1;
        return gate.promise;
      }
    );
    try {
      const vanishing = attempt(t);
      await waitFor(() => lookups === 1);
      vanishing.ws.terminate(); // TCP dies before the lookup settles
      gate.resolve(summary);
      await vanishing.outcome;
      await sleep(50);
      expect(t.hub.clientCount()).toBe(0);
      // The single slot must be usable again (retry briefly: the
      // server may need a tick to observe the dead socket).
      let opened = false;
      for (let i = 0; i < 50 && !opened; i += 1) {
        const retry = attempt(t);
        opened = (await retry.outcome).opened;
        if (!opened) await sleep(20);
      }
      expect(opened).toBe(true);
    } finally {
      gate.resolve(summary);
      await t.close();
    }
  });

  it("x-forwarded-for spoofing is ignored when trustProxy is false (default)", async () => {
    const t = await startHub({ maxClientsPerIp: 2 });
    try {
      // Same TCP peer (127.0.0.1), three different spoofed XFFs:
      // the third must still hit the per-IP cap.
      expect(
        await attempt(t, { "x-forwarded-for": "203.0.113.1" }).outcome
      ).toMatchObject({ opened: true });
      expect(
        await attempt(t, { "x-forwarded-for": "203.0.113.2" }).outcome
      ).toMatchObject({ opened: true });
      expect(
        await attempt(t, { "x-forwarded-for": "203.0.113.3" }).outcome
      ).toMatchObject({ opened: false, status: 429 });
    } finally {
      await t.close();
    }
  });

  it("with trustProxy, only the proxy-appended last XFF entry buckets clients", async () => {
    const t = await startHub({ maxClientsPerIp: 1, trustProxy: true });
    try {
      // Real client (last entry) 203.0.113.10, spoofed prefix 1.1.1.1.
      expect(
        await attempt(t, {
          "x-forwarded-for": "1.1.1.1, 203.0.113.10"
        }).outcome
      ).toMatchObject({ opened: true });
      // Same real client, different spoofed prefix: still capped.
      expect(
        await attempt(t, {
          "x-forwarded-for": "9.9.9.9, 203.0.113.10"
        }).outcome
      ).toMatchObject({ opened: false, status: 429 });
      // Different real client behind the same spoofed prefix: allowed.
      expect(
        await attempt(t, {
          "x-forwarded-for": "1.1.1.1, 203.0.113.11"
        }).outcome
      ).toMatchObject({ opened: true });
      // Invalid last entry falls back to the peer bucket (127.0.0.1),
      // never to the spoofable first entry.
      expect(
        await attempt(t, {
          "x-forwarded-for": "203.0.113.12, garbage"
        }).outcome
      ).toMatchObject({ opened: true });
      expect(await attempt(t).outcome).toMatchObject({
        opened: false,
        status: 429
      });
    } finally {
      await t.close();
    }
  });
});
