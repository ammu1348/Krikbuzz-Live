import { Router } from "express";

export function createHealthRouter(): Router {
  const router = Router();
  router.get("/health", (_req, res) => {
    // Exact competition contract: {"status":"ok"}
    res.json({ status: "ok" });
  });
  return router;
}
