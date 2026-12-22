import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import type { DbPool } from "../db/pool.js";
import type { AdminMetrics } from "../../../shared/types.js";
import { securityEventSnapshot } from "../security/events.js";

/**
 * Admin routes. /status is the original Phase 1 note; /metrics
 * (Phase 7) returns real COUNT(*) values from the database for the
 * admin page. Nothing here is estimated: if a number is not in the
 * database, it is not shown.
 */
/**
 * Reduce a stored last_error to a safe category for display:
 * "ai_unavailable:rate_limited: ..." -> "ai_unavailable:rate_limited",
 * "validation:invented_number:87" -> "validation:invented_number"
 * (the invented value / player name is dropped), anything else ->
 * its first token. Never returns free-form provider text.
 */
export function commentaryErrorCategory(
  lastError: string | null | undefined
): string | null {
  if (!lastError) return null;
  const parts = lastError.split(":");
  const head = parts[0]?.trim() ?? "";
  if (!/^[a-z_]+$/.test(head)) return "unknown";
  const second = parts[1]?.trim() ?? "";
  if (
    (head === "ai_unavailable" || head === "validation") &&
    /^[a-z_]+$/.test(second)
  ) {
    return `${head}:${second}`;
  }
  return head;
}

export function createAdminRouter(deps: {
  jwtSecret: string;
  allowSimulatorPause: boolean;
  pool?: DbPool;
  /** Real current WebSocket client count from the realtime hub. */
  connectedFans?: () => number;
  /** Whether the always-live simulator loop is enabled. */
  simulatorLive?: boolean;
}): Router {
  const router = Router();

  router.get(
    "/status",
    requireAuth(deps.jwtSecret),
    requireRole("admin"),
    (_req, res) => {
      res.json({
        simulator: "live (Phase 2): one delivery every SIMULATOR_INTERVAL_MS",
        pauseAllowed: deps.allowSimulatorPause,
        note: "Admin controls can never stop the always-live demo unless ALLOW_SIMULATOR_PAUSE is deliberately enabled outside evaluation."
      });
    }
  );

  router.get(
    "/metrics",
    requireAuth(deps.jwtSecret),
    requireRole("admin"),
    async (_req, res, next) => {
      if (!deps.pool) {
        res.status(503).json({ error: "Metrics unavailable" });
        return;
      }
      try {
        // One query, plain counts. FILTER keeps it a single round trip.
        const result = await deps.pool.query(
          `SELECT
             (SELECT COUNT(*) FROM balls) AS balls,
             (SELECT COUNT(*) FROM match_games) AS games,
             (SELECT COUNT(*) FROM users) AS users,
             (SELECT COUNT(*) FROM predictions) AS predictions,
             (SELECT COUNT(*) FROM predictions WHERE points IS NOT NULL)
               AS settled_predictions,
             (SELECT COUNT(*) FROM chat_messages) AS chat_messages,
             (SELECT COUNT(*) FROM moderation_events) AS moderation_events,
             (SELECT COUNT(*) FROM commentary_jobs WHERE status = 'pending')
               AS commentary_jobs_pending,
             (SELECT COUNT(*) FROM commentary_jobs WHERE status = 'processing')
               AS commentary_jobs_processing,
             (SELECT COUNT(*) FROM commentary_jobs WHERE status = 'failed')
               AS commentary_jobs_failed,
             (SELECT COUNT(*) FROM balls WHERE commentary_source = 'ai')
               AS ai_commentary,
             (SELECT COUNT(*) FROM balls WHERE commentary_source = 'template')
               AS template_commentary`
        );
        const row = result.rows[0] ?? {};
        // Most recent job error (category only is exposed below).
        const lastErrorResult = await deps.pool.query(
          `SELECT last_error FROM commentary_jobs
           WHERE last_error IS NOT NULL ORDER BY seq DESC LIMIT 1`
        );
        const num = (value: unknown) => Number(value ?? 0);
        const metrics: AdminMetrics = {
          balls: num(row.balls),
          games: num(row.games),
          users: num(row.users),
          predictions: num(row.predictions),
          settledPredictions: num(row.settled_predictions),
          chatMessages: num(row.chat_messages),
          moderationEvents: num(row.moderation_events),
          commentaryJobsPending: num(row.commentary_jobs_pending),
          commentaryJobsProcessing: num(row.commentary_jobs_processing),
          // Completed jobs are deleted on apply; AI-labelled balls
          // are exactly the completed count.
          commentaryJobsCompleted: num(row.ai_commentary),
          commentaryJobsFailed: num(row.commentary_jobs_failed),
          lastCommentaryErrorCategory: commentaryErrorCategory(
            (lastErrorResult.rows[0]?.last_error as string | null) ?? null
          ),
          aiCommentary: num(row.ai_commentary),
          templateCommentary: num(row.template_commentary),
          connectedFans: deps.connectedFans ? deps.connectedFans() : 0,
          simulatorLive: deps.simulatorLive ?? false,
          securityEvents: securityEventSnapshot()
        };
        res.json({ metrics });
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}
