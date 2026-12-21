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
  return {
    sub: String(decoded.sub),
    email: String((decoded as any).email),
    role: (decoded as any).role === "admin" ? "admin" : "fan"
  };
}
