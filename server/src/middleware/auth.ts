import type { NextFunction, Request, Response } from "express";
import { verifyToken, type TokenPayload } from "../auth/token.js";
import type { Role } from "../../../shared/types.js";
import { recordSecurityEvent } from "../security/events.js";

declare global {
  namespace Express {
    interface Request {
      user?: TokenPayload;
    }
  }
}

export function requireAuth(secret: string) {
  return (req: Request, res: Response, next: NextFunction) => {
    const header = req.header("authorization") ?? "";
    const [scheme, token] = header.split(" ");
    if (scheme !== "Bearer" || !token) {
      recordSecurityEvent("rejectedAuth");
      return res.status(401).json({ error: "Missing bearer token" });
    }
    try {
      req.user = verifyToken(token, secret);
      return next();
    } catch {
      recordSecurityEvent("rejectedAuth");
      return res.status(401).json({ error: "Invalid or expired token" });
    }
  };
}

export function requireRole(role: Role) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      recordSecurityEvent("rejectedAuth");
      return res.status(401).json({ error: "Missing bearer token" });
    }
    // Role comes from the verified JWT, never from the request body.
    if (req.user.role !== role) {
      recordSecurityEvent("unauthorized");
      return res.status(403).json({ error: "Forbidden" });
    }
    return next();
  };
}
