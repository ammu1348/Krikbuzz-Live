import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import type { MatchRepository } from "../db/repositories/matches.js";
import type { PublishBall, SimulatorService } from "../simulator/tick.js";

function parseNonNegativeInt(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function createMatchesRouter(deps: {
  matches: MatchRepository;
  simulator: SimulatorService;
  jwtSecret: string;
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
  router.get("/:id/balls", async (req, res, next) => {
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

  return router;
}
