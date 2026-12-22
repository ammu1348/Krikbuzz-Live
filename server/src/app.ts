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
import type { SummaryService } from "./ai/summary.js";
import type { ChatMessage } from "../../shared/types.js";
import type { PublishBall, SimulatorService } from "./simulator/tick.js";
import type { DbPool } from "./db/pool.js";
import { createMatchesRouter } from "./routes/matches.js";
import { createHealthRouter } from "./routes/health.js";
import { createAuthRouter } from "./routes/auth.js";
import { createAdminRouter } from "./routes/admin.js";
import { errorHandler } from "./middleware/error.js";

/**
 * Where the built frontend lives. Vite writes to <root>/dist
 * (outDir "dist" with the config at the project root), so that is
 * checked first; client/dist is kept as a fallback. Getting this
 * wrong serves "Not Found" at / while the API still works — that
 * exact bug shipped in the first Render deploy (2026-12-22).
 */
export function resolveClientDist(cwd: string = process.cwd()): string {
  const candidates = [
    path.resolve(cwd, "dist"),
    path.resolve(cwd, "client/dist")
  ];
  return candidates.find((dir) => existsSync(path.join(dir, "index.html"))) ?? candidates[0];
}

export function createApp(deps: {
  env: Env;
  users: UserRepository;
  matches?: MatchRepository;
  simulator?: SimulatorService;
  predictions?: PredictionRepository;
  chat?: ChatService;
  ask?: AskService;
  summary?: SummaryService;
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
  /** Built-frontend directory override (tests). */
  clientDist?: string;
}) {
  const app = express();
  app.disable("x-powered-by");
  if (deps.env.NODE_ENV === "production") {
    // Render terminates TLS at its proxy; trust one hop so req.ip /
    // rate limiting see the real client, not the proxy.
    app.set("trust proxy", 1);
  }
  app.use(
    helmet({
      // Clickjacking: never framed (frame-ancestors 'none' + DENY).
      frameguard: { action: "deny" },
      referrerPolicy: { policy: "same-origin" },
      // HSTS only in production (HTTPS on Render); sending it over
      // local http dev would pin localhost to https in browsers.
      hsts:
        deps.env.NODE_ENV === "production"
          ? { maxAge: 15552000, includeSubDomains: true }
          : false,
      contentSecurityPolicy: {
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'"],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", "data:"],
          connectSrc: ["'self'", "ws:", "wss:"],
          fontSrc: ["'self'", "data:"],
          // Phase 9B PWA: same-origin service worker + manifest only.
          workerSrc: ["'self'"],
          manifestSrc: ["'self'"],
          frameAncestors: ["'none'"],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"]
        }
      }
    })
  );
  // Permissions-Policy: deny powerful features by default.
  // microphone=(self) is required for Phase 9D Voice Ask (browser
  // speech recognition, only after the user taps the mic button).
  app.use((_req, res, next) => {
    res.setHeader(
      "Permissions-Policy",
      "camera=(), microphone=(self), geolocation=(), payment=(), usb=()"
    );
    next();
  });
  // Production serves the frontend same-origin: no CORS allowance
  // unless CLIENT_ORIGIN is explicitly set. Dev defaults to Vite.
  const corsOrigin =
    deps.env.CLIENT_ORIGIN ??
    (deps.env.NODE_ENV === "production" ? false : "http://localhost:5173");
  app.use(cors({ origin: corsOrigin }));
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
        summary: deps.summary,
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
  const clientDist = deps.clientDist ?? resolveClientDist();
  if (existsSync(clientDist)) {
    app.use(
      express.static(clientDist, {
        index: false,
        setHeaders(res, filePath) {
          if (filePath.includes(`${path.sep}assets${path.sep}`)) {
            // Vite content-hashed bundles: safe to cache forever.
            res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          } else if (
            filePath.endsWith("sw.js") ||
            filePath.endsWith("theme-init.js") ||
            filePath.endsWith("manifest.webmanifest") ||
            filePath.endsWith(".html")
          ) {
            // Service worker, theme-init + manifest must revalidate,
            // or a stale worker could pin an old shell after deploy.
            res.setHeader("Cache-Control", "no-cache");
          } else {
            // Stadium images etc.: stable names, cache a day.
            res.setHeader("Cache-Control", "public, max-age=86400");
          }
        }
      })
    );
    // SPA fallback for deep links (/auth, /match/demo, /leaderboard,
    // /admin). /api is already handled above; missing files with an
    // extension 404 honestly instead of returning HTML.
    app.get("*", (req, res, next) => {
      if (path.extname(req.path)) return next();
      res.setHeader("Cache-Control", "no-cache");
      res.sendFile(path.join(clientDist, "index.html"));
    });
  }

  app.use(errorHandler);
  return app;
}
