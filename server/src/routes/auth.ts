import { Router } from "express";
import { z } from "zod";
import {
  hashPassword,
  isPasswordWithinBcryptLimit,
  verifyPassword
} from "../auth/password.js";
import { signToken } from "../auth/token.js";
import { DuplicateEmailError, type UserRepository } from "../db/repositories/users.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { recordSecurityEvent } from "../security/events.js";
import type { PublicUser } from "../../../shared/types.js";

const signupSchema = z.object({
  name: z.string().trim().min(1).max(80),
  email: z.string().trim().toLowerCase().email().max(254),
  password: z
    .string()
    .min(8)
    .refine(isPasswordWithinBcryptLimit, {
      message: "Password must be at most 72 bytes (bcrypt limit)"
    })
  // No role field: public signup always creates a fan. Any role sent by
  // the client is ignored because zod strips unknown keys by default.
});

const loginSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(254),
  password: z.string().min(1)
});

// Compared against when the email does not exist, so response timing
// does not reveal whether an account is registered.
// A real bcrypt hash (cost 12, same as user passwords) of a random
// throwaway value. Comparing against it costs the same time as a real
// password check, so unknown-email logins are not faster than
// wrong-password logins.
const DUMMY_HASH = "$2a$12$rbMTyhBl30FK.0FZhHmH7eRgP/IWGzvud9MqMjjW5QHukFTzlMmmy";

/**
 * Failed-login limiter keyed by email+IP (Phase 9C): the shared
 * per-IP limiter alone lets one IP spray many accounts slowly and
 * many IPs spray one account. 10 failures / 15 min for the same
 * email+IP locks further attempts (even correct ones) until the
 * window passes. Success clears the counter. Bounded map: expired
 * entries pruned, hard cap on tracked keys. Keys are never logged
 * or exposed; counters in Admin carry no email/IP.
 */
export const LOGIN_FAILURE_LIMIT = 10;
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;
const MAX_TRACKED_KEYS = 10_000;

export function createLoginFailureLimiter(nowFn: () => number = Date.now) {
  const failures = new Map<string, number[]>();
  function prune(now: number) {
    for (const [key, times] of failures) {
      const recent = times.filter((t) => now - t < LOGIN_FAILURE_WINDOW_MS);
      if (recent.length === 0) failures.delete(key);
      else failures.set(key, recent);
    }
    // Hard bound: drop oldest-inserted keys beyond the cap.
    while (failures.size > MAX_TRACKED_KEYS) {
      const oldest = failures.keys().next().value as string;
      failures.delete(oldest);
    }
  }
  return {
    isLocked(key: string): boolean {
      const now = nowFn();
      const recent = (failures.get(key) ?? []).filter(
        (t) => now - t < LOGIN_FAILURE_WINDOW_MS
      );
      return recent.length >= LOGIN_FAILURE_LIMIT;
    },
    recordFailure(key: string): void {
      const now = nowFn();
      prune(now);
      const recent = (failures.get(key) ?? []).filter(
        (t) => now - t < LOGIN_FAILURE_WINDOW_MS
      );
      recent.push(now);
      failures.set(key, recent);
    },
    recordSuccess(key: string): void {
      failures.delete(key);
    }
  };
}

export function createAuthRouter(deps: {
  users: UserRepository;
  jwtSecret: string;
  jwtExpiresIn: string;
}): Router {
  const router = Router();
  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });
  const loginFailures = createLoginFailureLimiter();

  function respondWithToken(res: any, status: number, user: PublicUser) {
    const token = signToken(
      { sub: user.id, email: user.email, role: user.role },
      deps.jwtSecret,
      deps.jwtExpiresIn
    );
    return res.status(status).json({ token, user });
  }

  router.post("/signup", authLimiter, async (req, res, next) => {
    try {
      const input = signupSchema.parse(req.body);
      const user = await deps.users.create({
        name: input.name,
        email: input.email,
        passwordHash: await hashPassword(input.password)
      });
      return respondWithToken(res, 201, {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role
      });
    } catch (error) {
      if (error instanceof DuplicateEmailError) {
        return res.status(409).json({ error: "Email already registered" });
      }
      return next(error);
    }
  });

  router.post("/login", authLimiter, async (req, res, next) => {
    try {
      const input = loginSchema.parse(req.body);
      const failureKey = `${input.email}|${req.ip ?? "unknown"}`;
      if (loginFailures.isLocked(failureKey)) {
        recordSecurityEvent("rateLimit");
        return res.status(429).json({
          error: "Too many failed login attempts. Please retry later."
        });
      }
      const user = await deps.users.findByEmail(input.email);
      const passwordOk = await verifyPassword(
        input.password,
        user?.passwordHash ?? DUMMY_HASH
      );
      if (!user || !passwordOk) {
        loginFailures.recordFailure(failureKey);
        recordSecurityEvent("rejectedAuth");
        // Same message for unknown email and wrong password.
        return res.status(401).json({ error: "Invalid email or password" });
      }
      loginFailures.recordSuccess(failureKey);
      return respondWithToken(res, 200, {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role
      });
    } catch (error) {
      return next(error);
    }
  });

  return router;
}
