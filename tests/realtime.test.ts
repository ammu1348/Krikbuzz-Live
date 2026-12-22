import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { createServer, type Server } from "node:http";
import { WebSocket } from "ws";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import {
  createRealtimeHub,
  isSlowClient,
  parseSinceParam,
  type RealtimeHub
} from "../server/src/realtime/hub";
import { createApp } from "../server/src/app";
import { signToken } from "../server/src/auth/token";
import type { Env } from "../server/src/config/env";
import type { DeliveryOutcome } from "../server/src/simulator/engine";

// Phase 3 tests: real ws clients against an ephemeral HTTP server, real
// migration SQL + simulator tick against in-memory Postgres (pg-mem).
const env: Env = {
  PORT: 4000,
  NODE_ENV: "test",
  DATABASE_URL: "postgres://test:test@localhost:5432/test",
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

let pool: DbPool;
let server: Server;
let hub: RealtimeHub;
let baseUrl: string;
let wsBase: string;
let adminToken: string;
let simulator: ReturnType<typeof createSimulatorService>;
let matchesRepo: ReturnType<typeof createMatchRepository>;
let outcomes: DeliveryOutcome[] = [];
/** seq -> performance.now() captured right after DB COMMIT. */
const commitTimes = new Map<number, number>();
const openClients: WebSocket[] = [];

class Collector {
  messages: any[] = [];
  /** seq -> performance.now() when this client received the ball. */
  receivedAt = new Map<number, number>();
  constructor(public ws: WebSocket) {
    ws.on("message", (data) => {
      const message = JSON.parse(data.toString());
      if (message.type === "ball" && !this.receivedAt.has(message.seq)) {
        this.receivedAt.set(message.seq, performance.now());
      }
      this.messages.push(message);
    });
  }
  balls(): any[] {
    return this.messages.filter((m) => m.type === "ball");
  }
  ballSeqs(): number[] {
    return this.balls().map((b) => b.seq);
  }
  async waitFor(predicate: (c: Collector) => boolean, timeoutMs = 8000) {
    const start = Date.now();
    while (!predicate(this)) {
      if (Date.now() - start > timeoutMs) {
        throw new Error(
          `Timed out waiting; messages so far: ${JSON.stringify(this.messages.map((m) => [m.type, m.seq]))}`
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function connect(query: string): Promise<Collector> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?${query}`);
    openClients.push(ws);
    const collector = new Collector(ws);
    ws.once("open", () => resolve(collector));
    ws.once("error", reject);
  });
}

async function simulateOne(): Promise<any> {
  const res = await request(server)
    .post("/api/matches/demo/simulate")
    .set("Authorization", `Bearer ${adminToken}`);
  expect(res.status).toBe(201);
  return res.body.ball;
}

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
  matchesRepo = matches;
  simulator = createSimulatorService({
    pool,
    ownerId: "test-simulator",
    outcomeProvider: () => outcomes.shift() ?? { kind: "runs", runs: 1 }
  });
  hub = createRealtimeHub({
    matches,
    options: { heartbeatMs: 100, replayBatchSize: 2 }
  });
  const app = createApp({
    env,
    users: createUserRepository(pool.query),
    matches,
    simulator,
    onBall: (ball, committedAtMs) => {
      commitTimes.set(ball.seq, committedAtMs);
      hub.broadcastBall(ball);
    }
  });
  server = createServer(app);
  hub.attach(server);
  await new Promise<void>((resolve) => server.listen(0, resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}`;
  wsBase = `ws://127.0.0.1:${address.port}`;
  adminToken = signToken(
    { sub: "admin-1", email: "admin@example.com", role: "admin" },
    env.JWT_SECRET,
    "7d"
  );
});

afterAll(async () => {
  for (const ws of openClients) ws.terminate();
  await hub.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe("hub helpers", () => {
  it("parseSinceParam accepts only non-negative integers", () => {
    expect(parseSinceParam(null)).toBe(0);
    expect(parseSinceParam("0")).toBe(0);
    expect(parseSinceParam("123")).toBe(123);
    expect(parseSinceParam("-1")).toBeNull();
    expect(parseSinceParam("1.5")).toBeNull();
    expect(parseSinceParam("abc")).toBeNull();
    expect(parseSinceParam("")).toBeNull();
  });

  it("isSlowClient triggers only past the buffer limit", () => {
    expect(isSlowClient(999, 1000)).toBe(false);
    expect(isSlowClient(1000, 1000)).toBe(false);
    expect(isSlowClient(1001, 1000)).toBe(true);
  });
});

describe("websocket replay + live broadcast", () => {
  it("replays balls after since in order, then live balls, no duplicates", async () => {
    outcomes = [
      { kind: "runs", runs: 1 },
      { kind: "runs", runs: 4 },
      { kind: "runs", runs: 6 }
    ];
    const first = await simulateOne();
    const second = await simulateOne();
    const third = await simulateOne();

    // replayBatchSize is 2 in tests, so this also exercises paging.
    const client = await connect(`matchId=demo&since=${first.seq}`);
    await client.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );

    expect(client.messages[0].type).toBe("connected");
    expect(client.ballSeqs()).toEqual([second.seq, third.seq]);
    const complete = client.messages.find((m) => m.type === "replay_complete");
    expect(complete.lastSeq).toBe(third.seq);

    // Live ball via the admin simulate path is broadcast after commit.
    outcomes = [{ kind: "wicket" }];
    const live = await simulateOne();
    await client.waitFor((c) => c.ballSeqs().includes(live.seq));
    const seqs = client.ballSeqs();
    expect(seqs).toEqual([second.seq, third.seq, live.seq]);
    expect(new Set(seqs).size).toBe(seqs.length); // no duplicates
    const liveMessage = client.balls().find((b) => b.seq === live.seq);
    expect(liveMessage.type).toBe("ball");
    expect(liveMessage.isWicket).toBe(true);
    client.ws.close();
  });

  it("replay is gap-safe when a seq row is missing", async () => {
    outcomes = [
      { kind: "runs", runs: 1 },
      { kind: "runs", runs: 2 },
      { kind: "runs", runs: 3 }
    ];
    const a = await simulateOne();
    const b = await simulateOne();
    const c = await simulateOne();
    await pool.query("DELETE FROM commentary_jobs WHERE seq = $1", [b.seq]);
    await pool.query("DELETE FROM balls WHERE seq = $1", [b.seq]);

    const client = await connect(`matchId=demo&since=${a.seq - 1}`);
    await client.waitFor((col) =>
      col.messages.some((m) => m.type === "replay_complete")
    );
    expect(client.ballSeqs()).toContain(a.seq);
    expect(client.ballSeqs()).toContain(c.seq);
    expect(client.ballSeqs()).not.toContain(b.seq);
    const seqs = client.ballSeqs();
    expect(seqs).toEqual([...seqs].sort((x, y) => x - y));
    client.ws.close();
  });

  it("rejects invalid since and unknown match without crashing", async () => {
    async function expectRejected(query: string, status: number) {
      const result = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${wsBase}/ws?${query}`);
        ws.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.once("open", () => resolve(101));
        ws.once("error", () => resolve(-1));
      });
      expect(result).toBe(status);
    }
    await expectRejected("matchId=demo&since=-1", 400);
    await expectRejected("matchId=demo&since=abc", 400);
    await expectRejected("matchId=demo&since=1.5", 400);
    await expectRejected("since=0", 400);
    await expectRejected("matchId=nope&since=0", 404);

    const health = await request(server).get("/api/health");
    expect(health.status).toBe(200);
    expect(health.body).toEqual({ status: "ok" });
    void baseUrl;
  });

  it("50 clients each receive every ball within 1s of DB commit, exactly once", async () => {
    const latest = await pool.query("SELECT MAX(seq) AS max_seq FROM balls");
    const since = Number(latest.rows[0].max_seq ?? 0);

    const clients = await Promise.all(
      Array.from({ length: 50 }, () => connect(`matchId=demo&since=${since}`))
    );
    await Promise.all(
      clients.map((c) =>
        c.waitFor((col) => col.messages.some((m) => m.type === "replay_complete"))
      )
    );
    expect(hub.clientCount("demo")).toBeGreaterThanOrEqual(50);

    // Five sequential live balls through the admin simulate path.
    outcomes = Array.from({ length: 5 }, () => ({ kind: "runs", runs: 1 }) as DeliveryOutcome);
    const balls: any[] = [];
    for (let i = 0; i < 5; i += 1) balls.push(await simulateOne());
    const expectedSeqs = balls.map((b) => b.seq);

    await Promise.all(
      clients.map((c) =>
        c.waitFor((col) => expectedSeqs.every((seq) => col.ballSeqs().includes(seq)))
      )
    );

    // Latency assertion: EVERY delivery (50 clients x 5 balls) must
    // arrive within 1 second of its database commit — not an average.
    const latencies: number[] = [];
    let missed = 0;
    let duplicates = 0;
    for (const client of clients) {
      const seqs = client.ballSeqs();
      expect(seqs).toEqual(expectedSeqs); // ascending, exactly the 5 balls
      duplicates += seqs.length - new Set(seqs).size;
      for (const seq of expectedSeqs) {
        const received = client.receivedAt.get(seq);
        const committed = commitTimes.get(seq);
        if (received === undefined || committed === undefined) {
          missed += 1;
          continue;
        }
        latencies.push(received - committed);
      }
      client.ws.close();
    }
    latencies.sort((a, b) => a - b);
    const max = latencies[latencies.length - 1];
    const p95 = latencies[Math.floor(0.95 * (latencies.length - 1))];
    console.log(
      `[latency] clients=50 balls=5 deliveries=${latencies.length} ` +
        `p95=${p95.toFixed(1)}ms max=${max.toFixed(1)}ms ` +
        `missed=${missed} duplicates=${duplicates}`
    );
    expect(missed).toBe(0);
    expect(duplicates).toBe(0);
    expect(latencies).toHaveLength(250);
    expect(max).toBeLessThan(1000);
  }, 20000);

  it("reconnect replays exactly the missed balls, then live balls", async () => {
    const latest = await pool.query("SELECT MAX(seq) AS max_seq FROM balls");
    const since = Number(latest.rows[0].max_seq ?? 0);

    const first = await connect(`matchId=demo&since=${since}`);
    await first.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );
    first.ws.close();
    await new Promise((resolve) => setTimeout(resolve, 50));

    outcomes = [
      { kind: "runs", runs: 1 },
      { kind: "runs", runs: 4 },
      { kind: "wicket" }
    ];
    const missedBalls = [await simulateOne(), await simulateOne(), await simulateOne()];

    const second = await connect(`matchId=demo&since=${since}`);
    await second.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );
    expect(second.ballSeqs()).toEqual(missedBalls.map((b) => b.seq));

    outcomes = [{ kind: "runs", runs: 6 }];
    const live = await simulateOne();
    await second.waitFor((c) => c.ballSeqs().includes(live.seq));
    expect(second.ballSeqs()).toEqual([...missedBalls.map((b) => b.seq), live.seq]);
    second.ws.close();
  });

  it("WS replay pages through more history than one batch", async () => {
    outcomes = Array.from({ length: 5 }, () => ({ kind: "runs", runs: 1 }) as DeliveryOutcome);
    const balls: any[] = [];
    for (let i = 0; i < 5; i += 1) balls.push(await simulateOne());

    // replayBatchSize is 2, so 5 balls need 3 pages.
    const client = await connect(`matchId=demo&since=${balls[0].seq - 1}`);
    await client.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );
    expect(client.ballSeqs()).toEqual(balls.map((b) => b.seq));
    client.ws.close();
  });

  it("ball committed during replay is delivered exactly once, in order", async () => {
    outcomes = [
      { kind: "runs", runs: 1 },
      { kind: "runs", runs: 2 },
      { kind: "runs", runs: 3 }
    ];
    const history = [await simulateOne(), await simulateOne(), await simulateOne()];

    // Dedicated hub whose first replay page blocks on a barrier, so a
    // live ball is guaranteed to commit+broadcast mid-replay.
    let releasePage!: () => void;
    const pageBarrier = new Promise<void>((resolve) => {
      releasePage = resolve;
    });
    let listCalls = 0;
    const raceHub = createRealtimeHub({
      matches: {
        getMatchSummary: (id: string) => matchesRepo.getMatchSummary(id),
        listBalls: async (id: string, since: number, limit: number) => {
          listCalls += 1;
          if (listCalls === 1) await pageBarrier;
          return matchesRepo.listBalls(id, since, limit);
        }
      },
      options: { heartbeatMs: 1000, replayBatchSize: 2 }
    });
    const raceServer = createServer((_req, res) => res.end("ok"));
    raceHub.attach(raceServer);
    await new Promise<void>((resolve) => raceServer.listen(0, resolve));
    const port = (raceServer.address() as { port: number }).port;

    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${port}/ws?matchId=demo&since=${history[0].seq - 1}`
      );
      openClients.push(ws);
      const client = new Collector(ws);
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      // Wait until replay is blocked inside the first page read.
      while (listCalls === 0) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      outcomes = [{ kind: "runs", runs: 6 }];
      const liveResult = await simulator.tickAndPublish("demo", (ball) =>
        raceHub.broadcastBall(ball)
      );
      expect(liveResult.status).toBe("ball");
      const liveSeq = liveResult.status === "ball" ? liveResult.ball.seq : -1;

      releasePage();
      await client.waitFor((c) =>
        c.messages.some((m) => m.type === "replay_complete")
      );
      expect(client.ballSeqs()).toEqual([
        ...history.map((b) => b.seq),
        liveSeq
      ]);
      const complete = client.messages.find((m) => m.type === "replay_complete");
      expect(complete.lastSeq).toBe(liveSeq);
      ws.close();
    } finally {
      releasePage();
      await raceHub.close();
      await new Promise<void>((resolve) => raceServer.close(() => resolve()));
    }
  });

  it("concurrent admin + loop ticks broadcast strictly ascending, exactly once", async () => {
    const latest = await pool.query("SELECT MAX(seq) AS max_seq FROM balls");
    const since = Number(latest.rows[0].max_seq ?? 0);
    const client = await connect(`matchId=demo&since=${since}`);
    await client.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );

    outcomes = Array.from({ length: 12 }, () => ({ kind: "runs", runs: 1 }) as DeliveryOutcome);
    // Six admin HTTP simulates racing six direct tickAndPublish calls
    // (the auto-loop path), whose publish step is artificially delayed
    // to force the overlap that used to reorder broadcasts.
    let publishCount = 0;
    const loopTicks = Array.from({ length: 6 }, () =>
      simulator.tickAndPublish("demo", async (ball, committedAtMs) => {
        publishCount += 1;
        if (publishCount === 1) {
          await new Promise((resolve) => setTimeout(resolve, 75));
        }
        commitTimes.set(ball.seq, committedAtMs);
        hub.broadcastBall(ball);
      })
    );
    const adminTicks = Array.from({ length: 6 }, () => simulateOne());
    const [loopResults, adminBalls] = await Promise.all([
      Promise.all(loopTicks),
      Promise.all(adminTicks)
    ]);
    const expectedSeqs = [
      ...loopResults.map((r) => (r.status === "ball" ? r.ball.seq : -1)),
      ...adminBalls.map((b) => b.seq)
    ].sort((a, b) => a - b);
    expect(expectedSeqs).toHaveLength(12);
    expect(expectedSeqs).not.toContain(-1);

    await client.waitFor((c) => c.ballSeqs().length >= 12);
    expect(client.ballSeqs()).toEqual(expectedSeqs);
    expect(new Set(client.ballSeqs()).size).toBe(12);
    client.ws.close();
  }, 20000);

  it("heartbeat terminates a client that stops responding", async () => {
    const latest = await pool.query("SELECT MAX(seq) AS max_seq FROM balls");
    const since = Number(latest.rows[0].max_seq ?? 0);
    // Previous tests' clients may still be finishing their close
    // handshake; wait for the room to drain before counting.
    const drainStart = Date.now();
    while (hub.clientCount("demo") > 0 && Date.now() - drainStart < 5000) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const before = hub.clientCount("demo");
    const client = await connect(`matchId=demo&since=${since}`);
    await client.waitFor((c) =>
      c.messages.some((m) => m.type === "replay_complete")
    );
    expect(hub.clientCount("demo")).toBe(before + 1);

    // Freeze the underlying socket: pings are never answered with pong.
    (client.ws as any)._socket.pause();
    const start = Date.now();
    while (hub.clientCount("demo") !== before) {
      if (Date.now() - start > 5000) throw new Error("dead client not cleaned up");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    client.ws.terminate();
  }, 10000);
});
