import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { loadEnv } from "./config/env.js";
import { createPool, poolQuery } from "./db/pool.js";
import { createUserRepository } from "./db/repositories/users.js";
import { createApp } from "./app.js";

const env = loadEnv();
if (!env.DATABASE_URL) {
  console.error("DATABASE_URL is missing. Add it to .env first.");
  process.exit(1);
}

const pool = createPool(env.DATABASE_URL, env.NODE_ENV);
const app = createApp({ env, users: createUserRepository(poolQuery(pool)) });
const server = createServer(app);

// Native WebSocket foundation. Rooms, replay and broadcasting arrive in
// Phase 3; the endpoint path is already the final contract path.
const wss = new WebSocketServer({ noServer: true });
server.on("upgrade", (request, socket, head) => {
  const url = new URL(request.url ?? "/", "http://localhost");
  if (url.pathname !== "/ws") {
    socket.destroy();
    return;
  }
  wss.handleUpgrade(request, socket, head, (ws) => {
    ws.send(JSON.stringify({ type: "connected", matchId: url.searchParams.get("matchId") }));
  });
});

server.listen(env.PORT, () => {
  console.log(`Krikbuzz Live server listening on http://localhost:${env.PORT}`);
});

async function shutdown() {
  wss.close();
  server.close();
  await pool.end();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
