import { createServer } from "node:http";
import { loadEnv } from "./config/env.js";
import { createPool, poolQuery } from "./db/pool.js";
import { createUserRepository } from "./db/repositories/users.js";
import { createMatchRepository } from "./db/repositories/matches.js";
import { createPredictionRepository } from "./predictions/predictions.js";
import { createChatRepository, createChatService } from "./chat/chat.js";
import { createGeminiModerator } from "./chat/moderation.js";
import {
  commentaryStartupLog,
  createCommentaryWorker,
  createGeminiCommentaryGenerator
} from "./ai/commentary.js";
import { createAskClassifier, createAskService } from "./ai/ask.js";
import {
  createGeminiSummaryGenerator,
  createSummaryService
} from "./ai/summary.js";
import {
  createSimulatorService,
  releaseLeaseWithTimeout
} from "./simulator/tick.js";
import { createSimulatorLoop } from "./simulator/loop.js";
import { createRealtimeHub } from "./realtime/hub.js";
import { createApp } from "./app.js";
import { runMigrations } from "./db/migrate.js";
import { hashPassword } from "./auth/password.js";

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is missing. Add it to .env first.");
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, env.NODE_ENV);
// Idempotent migrations on every boot (schema_migrations tracks what
// already ran), so a fresh Neon database or a new migration needs no
// manual step on Render. Fail fast: serving against a half-migrated
// schema is worse than not starting.
const appliedMigrations = await runMigrations(pool);
console.log(
  appliedMigrations.length
    ? `Migrations applied: ${appliedMigrations.join(", ")}`
    : "Database schema up to date"
);
// Optional admin seed from env (idempotent upsert). Set ADMIN_EMAIL +
// ADMIN_PASSWORD in the Render dashboard; the password value is only
// ever read from env, hashed, and never logged. Each boot resets the
// admin password to the env value — rotate by changing the env var.
const users = createUserRepository(poolQuery(pool));
if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD) {
  if (process.env.ADMIN_PASSWORD.length < 16) {
    // Name only, never the value. Seeding still proceeds so a
    // deploy is not bricked; rotate to a 16+ char password and
    // remove ADMIN_* from Render after seeding (SECURITY.md).
    console.warn(
      "ADMIN_PASSWORD is shorter than 16 characters — rotate it and remove ADMIN_* env vars after seeding."
    );
  }
  const admin = await users.upsertAdmin({
    name: process.env.ADMIN_NAME || "Admin",
    email: process.env.ADMIN_EMAIL.trim().toLowerCase(),
    passwordHash: await hashPassword(process.env.ADMIN_PASSWORD)
  });
  console.log(`Admin ready: ${admin.email} (role: ${admin.role})`);
}
const matches = createMatchRepository(pool);
const predictions = createPredictionRepository(pool);
// Phase 5 fan chat: word list, then Gemini moderation (LLM_* env).
// Without LLM_API_KEY the server still boots, but chat sends fail
// closed with 503 — messages are never silently approved.
const chat = createChatService({
  repository: createChatRepository(pool),
  moderator: createGeminiModerator({
    provider: env.LLM_PROVIDER,
    model: env.LLM_MODEL,
    apiKey: env.LLM_API_KEY
  })
});
if (!env.LLM_API_KEY) {
  console.log(
    "Chat moderation: LLM_API_KEY not set — chat sends will return 503 (fail closed)"
  );
}
// Phase 6 Ask the Match: LLM classifies intent only; answers are
// built deterministically from the database. Without a key the
// keyword router classifies instead, so Ask still works grounded.
const ask = createAskService({
  pool,
  matches,
  predictions,
  classifier: createAskClassifier({
    provider: env.LLM_PROVIDER,
    model: env.LLM_MODEL,
    apiKey: env.LLM_API_KEY
  })
});
// Phase 9 bonus: AI innings summary. On-demand + persisted once
// per completed innings; without a key the labelled template
// highlights from the same deterministic facts are served. It
// never runs inside the simulator tick.
const summary = createSummaryService({
  pool,
  generator: createGeminiSummaryGenerator({
    provider: env.LLM_PROVIDER,
    model: env.LLM_MODEL,
    apiKey: env.LLM_API_KEY
  })
});
const simulator = createSimulatorService({ pool });

// Phase 3 realtime hub: rooms + replay on /ws?matchId=demo&since=seq.
// Both ball-producing paths (auto simulator loop and admin simulate)
// broadcast through this hub, always after the DB commit.
// trustProxy mirrors Express `trust proxy: 1` in app.ts (production
// only, behind Render's one proxy hop) so the hub's per-IP limit
// uses the real client IP from x-forwarded-for there, and ignores
// that spoofable header everywhere else.
const hub = createRealtimeHub({
  matches,
  options: { trustProxy: env.NODE_ENV === "production" }
});

// Ball first, then (only when that ball settled predictions) the
// updated leaderboard. Both run inside the tick mutex, so clients
// always see the ball before the leaderboard it produced.
async function publishBall(
  ball: Parameters<typeof hub.broadcastBall>[0],
  _committedAtMs: number,
  meta?: { settledCount: number; endedInnings?: { gameNo: number; innings: number } | null }
) {
  hub.broadcastBall(ball);
  if (meta && meta.settledCount > 0) {
    const leaderboard = await predictions.leaderboard(ball.matchId);
    hub.broadcastLeaderboard(ball.matchId, leaderboard);
  }
  if (meta?.endedInnings) {
    // Phase 9: generate the innings summary asynchronously AFTER the
    // ball broadcast. Fire-and-forget with dedupe inside the summary
    // service; it must never delay the simulator tick or the feed.
    const { gameNo, innings } = meta.endedInnings;
    void summary
      .generateFor(ball.matchId, gameNo, innings)
      .then((generated) => {
        if (generated) hub.broadcastSummary(generated);
      })
      .catch(() => {
        console.log("Innings summary generation failed; panel will retry on view");
      });
  }
}

// Phase 6 AI commentary worker: batches pending commentary jobs
// (default 72 balls or 3 minutes, ~480 LLM calls/day at one ball
// per 2.5s) and replaces template lines with validated AI lines,
// broadcast as {type:"commentary"}. It never blocks the simulator
// and never crashes the process; without LLM_API_KEY jobs stay
// pending and labelled template lines keep serving.
const commentaryWorker = createCommentaryWorker({
  pool,
  generator: createGeminiCommentaryGenerator({
    provider: env.LLM_PROVIDER,
    model: env.COMMENTARY_MODEL ?? env.LLM_MODEL,
    apiKey: env.LLM_API_KEY
  }),
  options: {
    batchSize: env.COMMENTARY_BATCH_SIZE,
    maxWaitMs: env.COMMENTARY_MAX_WAIT_MS,
    pollMs: env.COMMENTARY_POLL_MS,
    onCommentary: (update) => hub.broadcastCommentary(update)
  }
});
commentaryWorker.start();
// Safe config line (key yes/no only, never the value) so .env
// wiring can be verified from the log — Step 7B diagnosis.
console.log(
  commentaryStartupLog({
    provider: env.LLM_PROVIDER,
    model: env.COMMENTARY_MODEL ?? env.LLM_MODEL,
    apiKeyConfigured: Boolean(env.LLM_API_KEY),
    batchSize: env.COMMENTARY_BATCH_SIZE,
    maxWaitMs: env.COMMENTARY_MAX_WAIT_MS
  })
);

const app = createApp({
  env,
  users,
  matches,
  simulator,
  predictions,
  chat,
  ask,
  summary,
  onChat: (message) => hub.broadcastChat(message),
  onBall: publishBall,
  pool,
  connectedFans: () => hub.clientCount()
});

// Always-live demo: the simulator runs whether or not anyone is watching.
// SIMULATOR_ENABLED=false exists only for tests/local debugging.
const simulatorLoop = createSimulatorLoop({
  simulator,
  intervalMs: env.SIMULATOR_INTERVAL_MS,
  onBall: publishBall
});
if (env.SIMULATOR_ENABLED) {
  simulatorLoop.start();
  console.log(
    `Simulator live: one delivery every ${env.SIMULATOR_INTERVAL_MS}ms`
  );
}

const server = createServer(app);
hub.attach(server);

// 0.0.0.0: Render routes external traffic to PORT on all interfaces.
server.listen(env.PORT, "0.0.0.0", () => {
  console.log(
    `Krikbuzz Live server listening on port ${env.PORT} (${env.NODE_ENV})`
  );
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await simulatorLoop.stop();
  await commentaryWorker.stop();
  // Release the simulator lease (owner-checked, bounded timeout) so a
  // restarted process ticks immediately instead of waiting ~30s for
  // lease expiry. Failure only logs; shutdown continues either way.
  await releaseLeaseWithTimeout(simulator);
  await hub.close();
  // Stop accepting, let in-flight requests finish, but never hang a
  // Render deploy: force-exit after 10s.
  await Promise.race([
    new Promise<void>((resolve) => server.close(() => resolve())),
    new Promise<void>((resolve) => setTimeout(resolve, 10_000))
  ]);
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
