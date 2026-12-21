import { describe, expect, it } from "vitest";
import {
  hashPassword,
  isPasswordWithinBcryptLimit,
  passwordByteLength,
  verifyPassword
} from "../server/src/auth/password";
import { sslOptionsFor } from "../server/src/db/pool";
import { signToken, verifyToken } from "../server/src/auth/token";

const SECRET = "test-secret-that-is-at-least-32-characters-long";

describe("password hashing", () => {
  it("stores a bcrypt hash, never the plain password", async () => {
    const hash = await hashPassword("password123");
    expect(hash).not.toContain("password123");
    expect(hash.startsWith("$2")).toBe(true);
    expect(await verifyPassword("password123", hash)).toBe(true);
    expect(await verifyPassword("wrong-password", hash)).toBe(false);
  });
});

describe("JWT", () => {
  it("round-trips a valid token", () => {
    const token = signToken({ sub: "1", email: "a@example.com", role: "fan" }, SECRET, "7d");
    expect(verifyToken(token, SECRET)).toEqual({ sub: "1", email: "a@example.com", role: "fan" });
  });

  it("rejects a tampered token", () => {
    const token = signToken({ sub: "1", email: "a@example.com", role: "fan" }, SECRET, "7d");
    const [head, , signature] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ sub: "1", email: "a@example.com", role: "admin" })
    ).toString("base64url");
    expect(() => verifyToken(`${head}.${forgedPayload}.${signature}`, SECRET)).toThrow();
  });

  it("rejects an expired token", () => {
    const token = signToken({ sub: "1", email: "a@example.com", role: "fan" }, SECRET, "-1s");
    expect(() => verifyToken(token, SECRET)).toThrow();
  });

  it("rejects a token signed with another secret", () => {
    const token = signToken(
      { sub: "1", email: "a@example.com", role: "admin" },
      "another-secret-that-is-also-32-characters-long",
      "7d"
    );
    expect(() => verifyToken(token, SECRET)).toThrow();
  });
});

describe("bcrypt 72-byte limit", () => {
  it("counts UTF-8 bytes, not characters", () => {
    expect(passwordByteLength("é".repeat(36))).toBe(72);
    expect(isPasswordWithinBcryptLimit("é".repeat(36))).toBe(true);
    expect(isPasswordWithinBcryptLimit("é".repeat(37))).toBe(false);
    expect(isPasswordWithinBcryptLimit("a".repeat(73))).toBe(false);
  });

  it("hashPassword refuses over-long passwords", async () => {
    await expect(hashPassword("a".repeat(73))).rejects.toThrow();
  });
});

describe("database TLS", () => {
  it("verifies certificates in production", () => {
    expect(
      sslOptionsFor("postgresql://u:p@ep-example.neon.tech/db", "production")
    ).toEqual({ rejectUnauthorized: true });
  });

  it("skips TLS only for a local database", () => {
    expect(sslOptionsFor("postgresql://u:p@localhost:5432/db", "production")).toBeUndefined();
  });
});
