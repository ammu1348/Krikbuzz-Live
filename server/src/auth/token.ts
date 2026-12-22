import jwt from "jsonwebtoken";
import type { Role } from "../../../shared/types.js";

export interface TokenPayload {
  sub: string;
  email: string;
  role: Role;
}

export function signToken(
  payload: TokenPayload,
  secret: string,
  expiresIn: string
): string {
  return jwt.sign(payload, secret, {
    expiresIn: expiresIn as jwt.SignOptions["expiresIn"],
    algorithm: "HS256"
  });
}

export function verifyToken(token: string, secret: string): TokenPayload {
  // Throws on expired, tampered or wrongly-signed tokens.
  const decoded = jwt.verify(token, secret, { algorithms: ["HS256"] });
  if (typeof decoded === "string") throw new Error("Invalid token payload");
  // Claim shape validated (Phase 9C audit): missing/typed-wrong
  // claims reject instead of becoming the string "undefined".
  if (
    typeof decoded.sub !== "string" ||
    decoded.sub.length === 0 ||
    typeof (decoded as any).email !== "string" ||
    ((decoded as any).role !== "admin" && (decoded as any).role !== "fan")
  ) {
    throw new Error("Invalid token payload");
  }
  return {
    sub: decoded.sub,
    email: (decoded as any).email,
    role: (decoded as any).role
  };
}
