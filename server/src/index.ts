import { createServer } from "node:http";
import { loadEnv } from "./config/env.js";
import { createPool, poolQuery } from "./db/pool.js";
import { createUserRepository } from "./db/repositories/users.js";
import { createMatchRepository } from "./db/repositories/matches.js";
import {
  createSimulatorService,
  releaseLeaseWithTimeout
} from "./simulator/tick.js";
import { createSimulatorLoop } from "./simulator/loop.js";
import { createRealtimeHub } from "./realtime/hub.js";
import { createApp } from "./app.js";

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is missing. Add it to .env first.");
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, env.NODE_ENV);
const matches = createMatchRepository(pool);
const simulator = createSimulatorService({ pool });

// Phase 3 realtime hub: rooms + replay on /ws?matchId=demo&since=seq.
// Both ball-producing paths (auto simulator loop and admin simulate)
// broadcast through this hub, always after the DB commit.
const hub = createRealtimeHub({ matches });

const app = createApp({
  env,
  users: createUserRepository(poolQuery(pool)),
  matches,
  simulator,
  onBall: (ball) => hub.broadcastBall(ball)
});

// Always-live demo: the simulator runs whether or not anyone is watching.
// SIMULATOR_ENABLED=false exists only for tests/local debugging.
const simulatorLoop = createSimulatorLoop({
  simulator,
  intervalMs: env.SIMULATOR_INTERVAL_MS,
  onBall: (ball) => hub.broadcastBall(ball)
});
if (env.SIMULATOR_ENABLED) {
  simulatorLoop.start();
  console.log(
    `Simulator live: one delivery every ${env.SIMULATOR_INTERVAL_MS}ms`
  );
}

const server = createServer(app);
hub.attach(server);

server.listen(env.PORT, () => {
  console.log(`Krikbuzz Live server listening on http://localhost:${env.PORT}`);
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await simulatorLoop.stop();
  // Release the simulator lease (owner-checked, bounded timeout) so a
  // restarted process ticks immediately instead of waiting ~30s for
  // lease expiry. Failure only logs; shutdown continues either way.
  await releaseLeaseWithTimeout(simulator);
  await hub.close();
  server.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
