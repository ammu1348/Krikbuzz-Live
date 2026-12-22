import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import {
  MatchNotFoundError,
  PredictionConflictError,
  type PredictionRepository
} from "../predictions/predictions.js";
import type { MatchRepository } from "../db/repositories/matches.js";
import {
  ChatBlockedError,
  ChatRateLimitError,
  CHAT_HISTORY_DEFAULT_LIMIT,
  CHAT_HISTORY_MAX_LIMIT,
  type ChatService
} from "../chat/chat.js";
import { ModerationUnavailableError } from "../chat/moderation.js";
import type { AskService } from "../ai/ask.js";
import type { SummaryService } from "../ai/summary.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { recordSecurityEvent } from "../security/events.js";
import type { ChatMessage } from "../../../shared/types.js";
import type { PublishBall, SimulatorService } from "../simulator/tick.js";

function parseNonNegativeInt(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

const chatSchema = z.object({
  // Trimmed length 1-500; whitespace-only is empty after trim -> 400.
  text: z.string().trim().min(1).max(500)
});

const askSchema = z.object({
  // Trimmed length 1-300; whitespace-only is empty after trim -> 400.
  question: z.string().trim().min(1).max(300)
});

const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(["0-5", "6-10", "11+"])
});

export function createMatchesRouter(deps: {
  matches: MatchRepository;
  simulator: SimulatorService;
  jwtSecret: string;
  predictions?: PredictionRepository;
  chat?: ChatService;
  ask?: AskService;
  summary?: SummaryService;
  askRateLimit?: { windowMs: number; max: number };
  /** Broadcast an approved, persisted chat message (Phase 5). */
  onChat?: (message: ChatMessage) => void;
  /** Broadcast a committed ball to WebSocket clients (Phase 3). */
  onBall?: PublishBall;
}): Router {
  const router = Router();

  // GET /api/matches — list with live score summary.
  router.get("/", async (_req, res, next) => {
    try {
      res.json({ matches: await deps.matches.listMatches() });
    } catch (error) {
      next(error);
    }
  });

  // GET /api/matches/:id/balls?since=seq[&limit=n]
  // Contract shape: {"balls":[...]} ascending, EVERY ball after `since`.
  // With no explicit limit the full missed history is returned (the
  // repository pages internally; the response is never truncated).
  // An explicit limit is honoured exactly.
  // Generous per-IP cap (Phase 9C audit): contract response shape
  // unchanged, request frequency bounded.
  router.get(
    "/:id/balls",
    rateLimit({ windowMs: 60_000, max: 120 }),
    async (req, res, next) => {
    try {
      const since = parseNonNegativeInt(req.query.since);
      if (since === null) {
        return res.status(400).json({ error: "since must be a non-negative integer" });
      }
      let limit: number | null = null; // null = all missed balls
      if (req.query.limit !== undefined) {
        const parsed = parseNonNegativeInt(req.query.limit);
        if (parsed === null || parsed < 1) {
          return res.status(400).json({ error: "limit must be a positive integer" });
        }
        limit = parsed;
      }
      const match = await deps.matches.getMatchSummary(req.params.id);
      if (!match) return res.status(404).json({ error: "Match not found" });
      const balls = await deps.matches.listBallsAfter(req.params.id, since, limit);
      return res.json({ balls });
    } catch (error) {
      return next(error);
    }
  });

  // GET /api/matches/:id/scorecard — deterministic, derived from balls.
  router.get("/:id/scorecard", async (req, res, next) => {
    try {
      const scorecard = await deps.matches.getScorecard(req.params.id);
      if (!scorecard) return res.status(404).json({ error: "Match not found" });
      return res.json(scorecard);
    } catch (error) {
      return next(error);
    }
  });

  // POST /api/matches/:id/simulate — admin only, exactly one immediate
  // ball through the same tick path as the auto simulator. It can add a
  // delivery but can never pause or stop the always-live demo.
  router.post(
    "/:id/simulate",
    requireAuth(deps.jwtSecret),
    requireRole("admin"),
    async (req, res, next) => {
      try {
        const match = await deps.matches.getMatchSummary(req.params.id);
        if (!match) return res.status(404).json({ error: "Match not found" });
        // tickAndPublish serializes commit+broadcast against the auto
        // simulator loop, so clients receive balls in seq order even
        // when an admin tick overlaps an automatic one.
        const result = await deps.simulator.tickAndPublish(
          req.params.id,
          deps.onBall ?? (() => undefined)
        );
        if (result.status === "skipped") {
          return res.status(409).json({
            error: "Simulator is owned by another instance right now",
            reason: result.reason
          });
        }
        return res.status(201).json({ ball: result.ball });
      } catch (error) {
        return next(error);
      }
    }
  );

  // --- Phase 4: predictions + leaderboard ---
  if (deps.predictions) {
    const predictions = deps.predictions;

    // POST /api/matches/:id/predictions {innings, over, bucket}
    // Any authenticated user may predict. Submission runs inside the
    // simulator tick mutex and locks simulator_state in its
    // transaction, so it can never beat a ball that already started
    // the target over. game_no is taken from server state.
    router.post(
      "/:id/predictions",
      requireAuth(deps.jwtSecret),
      // Phase 9C audit: bound authenticated prediction spam hitting
      // the tick lock (unique constraint already prevents dupes).
      rateLimit({ windowMs: 60_000, max: 30 }),
      async (req, res, next) => {
        try {
          const input = predictionSchema.parse(req.body);
          const prediction = await deps.simulator.withTickLock(() =>
            predictions.create({
              userId: req.user!.sub,
              matchId: req.params.id,
              innings: input.innings,
              over: input.over,
              bucket: input.bucket
            })
          );
          return res.status(201).json({ prediction });
        } catch (error) {
          if (error instanceof MatchNotFoundError) {
            return res.status(404).json({ error: "Match not found" });
          }
          if (error instanceof PredictionConflictError) {
            return res.status(409).json({ error: error.message });
          }
          return next(error);
        }
      }
    );

    // GET /api/matches/:id/predictions/window — the ONE immediate
    // upcoming over, computed by the server from persisted
    // deliveries. The frontend renders exactly this; it never
    // re-derives the window from legalBalls (a first-delivery wide
    // or no-ball would make that derivation wrong).
    router.get("/:id/predictions/window", async (req, res, next) => {
      try {
        const window = await predictions.window(req.params.id);
        if (!window) return res.status(404).json({ error: "Match not found" });
        return res.json({ predictionWindow: window });
      } catch (error) {
        return next(error);
      }
    });

    // GET /api/matches/:id/predictions/me — own history, newest first.
    router.get(
      "/:id/predictions/me",
      requireAuth(deps.jwtSecret),
      async (req, res, next) => {
        try {
          const match = await deps.matches.getMatchSummary(req.params.id);
          if (!match) return res.status(404).json({ error: "Match not found" });
          const mine = await predictions.listMine(req.user!.sub, req.params.id);
          return res.json({ predictions: mine });
        } catch (error) {
          return next(error);
        }
      }
    );

    // GET /api/matches/:id/leaderboard — public, deterministic order.
    router.get("/:id/leaderboard", async (req, res, next) => {
      try {
        const match = await deps.matches.getMatchSummary(req.params.id);
        if (!match) return res.status(404).json({ error: "Match not found" });
        const leaderboard = await predictions.leaderboard(req.params.id);
        return res.json({ leaderboard });
      } catch (error) {
        return next(error);
      }
    });
  }

  // --- Phase 5: fan chat + moderation ---
  if (deps.chat) {
    const chat = deps.chat;

    // GET /api/matches/:id/chat[?limit=n] — public read (guests can
    // follow the chat; sending needs login). Last 100 approved
    // messages by default, oldest first (newest last).
    router.get("/:id/chat", async (req, res, next) => {
      try {
        let limit = CHAT_HISTORY_DEFAULT_LIMIT;
        if (req.query.limit !== undefined) {
          const parsed = parseNonNegativeInt(req.query.limit);
          if (parsed === null || parsed < 1 || parsed > CHAT_HISTORY_MAX_LIMIT) {
            return res.status(400).json({
              error: `limit must be between 1 and ${CHAT_HISTORY_MAX_LIMIT}`
            });
          }
          limit = parsed;
        }
        const match = await deps.matches.getMatchSummary(req.params.id);
        if (!match) return res.status(404).json({ error: "Match not found" });
        const messages = await chat.listRecent(req.params.id, limit);
        return res.json({ messages });
      } catch (error) {
        return next(error);
      }
    });

    // POST /api/matches/:id/chat {text} — contract endpoint, any
    // logged-in user. Order: auth (401) -> validation (400) ->
    // match (404) -> rate limit (429) -> word list -> LLM
    // moderation (422 blocked, 503 unavailable/fail-closed) ->
    // persist -> broadcast. Only approved messages are stored or
    // broadcast; blocked text is never saved anywhere.
    router.post(
      "/:id/chat",
      requireAuth(deps.jwtSecret),
      async (req, res, next) => {
        try {
          const input = chatSchema.parse(req.body);
          const match = await deps.matches.getMatchSummary(req.params.id);
          if (!match) return res.status(404).json({ error: "Match not found" });
          const message = await chat.postMessage({
            matchId: req.params.id,
            userId: req.user!.sub,
            text: input.text
          });
          // After the DB insert: clients never see unstored messages.
          deps.onChat?.(message);
          return res.status(201).json({ message });
        } catch (error) {
          if (error instanceof ChatRateLimitError) {
            res.setHeader("Retry-After", String(error.retryAfterSeconds));
            return res.status(429).json({ error: error.message });
          }
          if (error instanceof ChatBlockedError) {
            recordSecurityEvent("rejectedChat");
            return res.status(422).json({ error: error.message });
          }
          if (error instanceof ModerationUnavailableError) {
            return res.status(503).json({
              error:
                "Chat moderation is unavailable right now, so your message was not sent. Please retry in a moment."
            });
          }
          return next(error);
        }
      }
    );
  }

  // --- Phase 6: Ask the Match ---
  if (deps.ask) {
    const ask = deps.ask;
    // POST /api/matches/:id/ask {question} -> {answer} (contract).
    // Guest-accessible, rate limited per IP. The LLM only classifies
    // intent; the answer's numbers come deterministically from the
    // database. Unsupported/injection questions get an honest
    // refusal as the answer, not an error.
    router.post(
      "/:id/ask",
      rateLimit(deps.askRateLimit ?? { windowMs: 60_000, max: 20 }),
      async (req, res, next) => {
        try {
          const input = askSchema.parse(req.body);
          const answer = await ask.ask(req.params.id, input.question);
          if (answer === null) {
            return res.status(404).json({ error: "Match not found" });
          }
          return res.json({ answer });
        } catch (error) {
          return next(error);
        }
      }
    );
  }

  // --- Phase 9 bonus: AI innings summary ---
  if (deps.summary) {
    const summary = deps.summary;
    // GET /api/matches/:id/summary — public read like the
    // leaderboard. Returns the latest COMPLETED innings summary
    // ({summary: {...}}), or {summary: null} when no innings has
    // completed yet. First view of an innings may trigger one LLM
    // rewording attempt; the result is persisted, so repeat views
    // are plain reads. Rate limited because of that first call.
    router.get(
      "/:id/summary",
      rateLimit({ windowMs: 60_000, max: 30 }),
      async (req, res, next) => {
        try {
          const result = await summary.getLatest(req.params.id);
          if (result === undefined) {
            return res.status(404).json({ error: "Match not found" });
          }
          return res.json({ summary: result });
        } catch (error) {
          return next(error);
        }
      }
    );
  }

  return router;
}
