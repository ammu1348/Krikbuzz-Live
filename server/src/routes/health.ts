import { Router } from "express";

export function createHealthRouter(): Router {
  const router = Router();
  router.get("/health", (_req, res) => {
    // Exact competition contract: {"status":"ok"}. Deliberately
    // DB-independent: this is Render's health check, and a transient
    // Neon blip must not make Render restart-loop the service (the
    // simulator/pool recover on their own). DB/simulator health is
    // visible in Admin metrics and logs instead.
    res.json({ status: "ok" });
  });
  return router;
}
