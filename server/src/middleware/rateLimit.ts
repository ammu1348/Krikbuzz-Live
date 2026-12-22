import type { NextFunction, Request, Response } from "express";
import { recordSecurityEvent } from "../security/events.js";

// Small in-memory sliding-window limiter. Enough for one server instance;
// a shared store (Redis) is only needed when scaling to many instances.
export function rateLimit(options: { windowMs: number; max: number }) {
  const hits = new Map<string, number[]>();
  let callsSinceSweep = 0;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip ?? "unknown";
    const now = Date.now();
    // Phase 9C audit fix: evict expired keys so the map cannot grow
    // one entry per distinct IP forever (bounded memory).
    callsSinceSweep += 1;
    if (callsSinceSweep >= 1000 || hits.size > 10_000) {
      callsSinceSweep = 0;
      for (const [k, times] of hits) {
        if (times.every((t) => now - t >= options.windowMs)) hits.delete(k);
      }
    }
    const recent = (hits.get(key) ?? []).filter((t) => now - t < options.windowMs);
    if (recent.length >= options.max) {
      recordSecurityEvent("rateLimit");
      return res.status(429).json({ error: "Too many requests, please retry later" });
    }
    recent.push(now);
    hits.set(key, recent);
    return next();
  };
}
