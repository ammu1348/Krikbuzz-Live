import express from "express";
import cors from "cors";
import helmet from "helmet";
import { existsSync } from "node:fs";
import path from "node:path";
import type { Env } from "./config/env.js";
import type { UserRepository } from "./db/repositories/users.js";
import type { MatchRepository } from "./db/repositories/matches.js";
import type { PredictionRepository } from "./predictions/predictions.js";
import type { ChatService } from "./chat/chat.js";
import type { AskService } from "./ai/ask.js";
import type { ChatMessage } from "../../shared/types.js";
import type { PublishBall, SimulatorService } from "./simulator/tick.js";
import type { DbPool } from "./db/pool.js";
import { createMatchesRouter } from "./routes/matches.js";
import { createHealthRouter } from "./routes/health.js";
import { createAuthRouter } from "./routes/auth.js";
import { createAdminRouter } from "./routes/admin.js";
import { errorHandler } from "./middleware/error.js";

export function createApp(deps: {
  env: Env;
  users: UserRepository;
  matches?: MatchRepository;
  simulator?: SimulatorService;
  predictions?: PredictionRepository;
  chat?: ChatService;
  ask?: AskService;
  /** Ask rate limit override (tests); default 20/min per IP. */
  askRateLimit?: { windowMs: number; max: number };
  /** Broadcast an approved, persisted chat message (Phase 5). */
  onChat?: (message: ChatMessage) => void;
  /** Broadcast a committed ball to WebSocket clients (Phase 3). */
  onBall?: PublishBall;
  /** Database pool for admin metrics counts (Phase 7). */
  pool?: DbPool;
  /** Real current WebSocket client count (admin metrics). */
  connectedFans?: () => number;
}) {
  const app = express();
  app.disable("x-powered-by");
  app.use(helmet());
  app.use(cors({ origin: deps.env.CLIENT_ORIGIN }));
  app.use(express.json({ limit: "100kb" }));

  app.use("/api", createHealthRouter());
  app.use(
    "/api/auth",
    createAuthRouter({
      users: deps.users,
      jwtSecret: deps.env.JWT_SECRET,
      jwtExpiresIn: deps.env.JWT_EXPIRES_IN
    })
  );
  app.use(
    "/api/admin",
    createAdminRouter({
      jwtSecret: deps.env.JWT_SECRET,
      allowSimulatorPause: deps.env.ALLOW_SIMULATOR_PAUSE,
      pool: deps.pool,
      connectedFans: deps.connectedFans,
      simulatorLive: deps.env.SIMULATOR_ENABLED
    })
  );

  if (deps.matches && deps.simulator) {
    app.use(
      "/api/matches",
      createMatchesRouter({
        matches: deps.matches,
        simulator: deps.simulator,
        jwtSecret: deps.env.JWT_SECRET,
        predictions: deps.predictions,
        chat: deps.chat,
        ask: deps.ask,
        askRateLimit: deps.askRateLimit,
        onChat: deps.onChat,
        onBall: deps.onBall
      })
    );
  }

  app.use("/api", (_req, res) => res.status(404).json({ error: "Not found" }));

  // In production one Node service serves the built React app too.
  // Resolved from the project root (the working directory in production),
  // so it works both under tsx in development and compiled in production.
  const clientDist = path.resolve(process.cwd(), "client/dist");
  if (existsSync(clientDist)) {
    app.use(express.static(clientDist));
    app.get("*", (_req, res) => res.sendFile(path.join(clientDist, "index.html")));
  }

  app.use(errorHandler);
  return app;
}
