import type { NextFunction, Request, Response } from "express";

// Small in-memory sliding-window limiter. Enough for one server instance;
// a shared store (Redis) is only needed when scaling to many instances.
export function rateLimit(options: { windowMs: number; max: number }) {
  const hits = new Map<string, number[]>();
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < options.windowMs);
    if (recent.length >= options.max) {
      return res.status(429).json({ error: "Too many requests, please retry later" });
    }
    recent.push(now);
    hits.set(key, recent);
    return next();
  };
}
