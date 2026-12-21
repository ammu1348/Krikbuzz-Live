import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";

export function createAdminRouter(deps: {
  jwtSecret: string;
  allowSimulatorPause: boolean;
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

  return router;
}
