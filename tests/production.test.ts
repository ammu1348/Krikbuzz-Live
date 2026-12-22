import { describe, expect, it, beforeAll, afterAll } from "vitest";
import request from "supertest";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createApp, resolveClientDist } from "../server/src/app";
import { loadEnv, type Env } from "../server/src/config/env";
import { normalizeDatabaseUrl } from "../server/src/db/pool";
import type { UserRepository } from "../server/src/db/repositories/users";

const fakeUsers = (): UserRepository => ({
  async create(input) {
    return { id: "1", role: "fan", ...input };
  },
  async findByEmail() {
    return null;
  },
  async upsertAdmin(input) {
    return { id: "a", role: "admin", ...input };
  }
});

const prodEnv: Env = {
  PORT: 10000,
  NODE_ENV: "production",
  DATABASE_URL: "postgres://example.invalid/db",
  JWT_SECRET: "test-secret-that-is-at-least-32-characters",
  JWT_EXPIRES_IN: "7d",
  ALLOW_SIMULATOR_PAUSE: false,
  SIMULATOR_INTERVAL_MS: 2500,
  SIMULATOR_ENABLED: true,
  COMMENTARY_BATCH_SIZE: 72,
  COMMENTARY_MAX_WAIT_MS: 180000,
  COMMENTARY_POLL_MS: 5000
};

let clientDist: string;
beforeAll(async () => {
  clientDist = await mkdtemp(path.join(tmpdir(), "krikbuzz-dist-"));
  await mkdir(path.join(clientDist, "assets"));
  await mkdir(path.join(clientDist, "images"));
  await writeFile(path.join(clientDist, "index.html"), '<div id="root"></div>');
  await writeFile(path.join(clientDist, "assets", "index-abc123.js"), "console.log(1)");
  await writeFile(path.join(clientDist, "images", "stadium-wide.webp"), "img");
  await writeFile(path.join(clientDist, "theme-init.js"), "void 0");
});
afterAll(async () => {
  await rm(clientDist, { recursive: true, force: true });
});

describe("production static serving + SPA fallback", () => {
  const app = () => createApp({ env: prodEnv, users: fakeUsers(), clientDist });

  it.each(["/", "/auth", "/match/demo", "/leaderboard", "/admin"])(
    "deep link %s serves index.html with no-cache",
    async (route) => {
      const res = await request(app()).get(route);
      expect(res.status).toBe(200);
      expect(res.text).toContain('<div id="root">');
      expect(res.headers["cache-control"]).toBe("no-cache");
    }
  );

  it("hashed assets are immutable, images cached a day", async () => {
    const js = await request(app()).get("/assets/index-abc123.js");
    expect(js.headers["cache-control"]).toContain("immutable");
    const img = await request(app()).get("/images/stadium-wide.webp");
    expect(img.headers["cache-control"]).toContain("max-age=86400");
    // Unhashed shell script: revalidate like sw.js, never immutable.
    const theme = await request(app()).get("/theme-init.js");
    expect(theme.status).toBe(200);
    expect(theme.headers["cache-control"]).toBe("no-cache");
  });

  it("unknown /api route stays JSON 404, missing file 404s", async () => {
    const api = await request(app()).get("/api/nope");
    expect(api.status).toBe(404);
    expect(api.body).toEqual({ error: "Not found" });
    const file = await request(app()).get("/assets/missing.js");
    expect(file.status).toBe(404);
    expect(file.text).not.toContain('<div id="root">');
  });

  it("health is exact and DB-independent; security headers present", async () => {
    const res = await request(app()).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.text).toBe('{"status":"ok"}');
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
  });

  it("production without CLIENT_ORIGIN allows no CORS origin", async () => {
    const res = await request(app())
      .get("/api/health")
      .set("Origin", "https://evil.example");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("env validation (names only, fail fast)", () => {
  it("production requires DATABASE_URL", () => {
    expect(() =>
      loadEnv({ NODE_ENV: "production", JWT_SECRET: "x".repeat(40) })
    ).toThrow(/DATABASE_URL is required in production/);
  });

  it("short JWT_SECRET fails without echoing the value", () => {
    try {
      loadEnv({ JWT_SECRET: "shortsecret" });
      expect.unreachable();
    } catch (error) {
      expect(String(error)).toContain("JWT_SECRET");
      expect(String(error)).not.toContain("shortsecret");
    }
  });

  it("empty optional vars are treated as unset", () => {
    const env = loadEnv({
      JWT_SECRET: "x".repeat(40),
      CLIENT_ORIGIN: "",
      LLM_API_KEY: ""
    });
    expect(env.CLIENT_ORIGIN).toBeUndefined();
    expect(env.LLM_API_KEY).toBeUndefined();
    expect(env.SIMULATOR_INTERVAL_MS).toBe(2500);
  });
});

describe("database URL sslmode normalisation", () => {
  it("rewrites require/prefer/verify-ca to verify-full", () => {
    for (const mode of ["require", "prefer", "verify-ca"]) {
      expect(
        normalizeDatabaseUrl(`postgres://u:p@host/db?sslmode=${mode}`)
      ).toContain("sslmode=verify-full");
    }
  });
  it("leaves verify-full and local URLs alone", () => {
    expect(
      normalizeDatabaseUrl("postgres://u:p@host/db?sslmode=verify-full")
    ).toContain("sslmode=verify-full");
    expect(normalizeDatabaseUrl("postgres://u:p@localhost/db")).toContain(
      "localhost"
    );
  });
});

describe("resolveClientDist (first Render deploy regression)", () => {
  it("finds the Vite output at <root>/dist", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "krikbuzz-root-"));
    await mkdir(path.join(root, "dist"));
    await writeFile(path.join(root, "dist", "index.html"), "<div></div>");
    expect(resolveClientDist(root)).toBe(path.join(root, "dist"));
    await rm(root, { recursive: true, force: true });
  });

  it("falls back to client/dist when root dist has no index.html", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "krikbuzz-root-"));
    await mkdir(path.join(root, "client", "dist"), { recursive: true });
    await writeFile(path.join(root, "client", "dist", "index.html"), "<div></div>");
    expect(resolveClientDist(root)).toBe(path.join(root, "client", "dist"));
    await rm(root, { recursive: true, force: true });
  });
});
