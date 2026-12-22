import type { NextFunction, Request, Response } from "express";
import { ZodError } from "zod";
import { recordSecurityEvent } from "../security/events.js";

export function errorHandler(
  error: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction
) {
  if (error instanceof ZodError) {
    recordSecurityEvent("invalidRequests");
    return res.status(400).json({
      error: "Validation failed",
      details: error.issues.map((i) => ({ field: i.path.join("."), message: i.message }))
    });
  }
  // Malformed JSON / oversized body from express.json(): a client
  // error (400/413), never a 500, and the payload is never echoed.
  const type = (error as { type?: string })?.type;
  if (type === "entity.parse.failed" || error instanceof SyntaxError) {
    recordSecurityEvent("invalidRequests");
    return res.status(400).json({ error: "Malformed JSON body" });
  }
  if (type === "entity.too.large") {
    recordSecurityEvent("invalidRequests");
    return res.status(413).json({ error: "Request body too large" });
  }
  console.error(error);
  return res.status(500).json({ error: "Internal server error" });
}
