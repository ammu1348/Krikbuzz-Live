import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().min(1).optional(),
  JWT_SECRET: z.string().min(32, "JWT_SECRET must be at least 32 characters"),
  // Bounded format only (e.g. 12h, 7d): a typo must fail fast at
  // boot, never mint near-immortal tokens (Phase 9C audit).
  JWT_EXPIRES_IN: z
    .string()
    .regex(/^\d+[smhd]$/, "must look like 30m, 12h or 7d")
    .default("7d"),
  // Optional. In production the frontend is served same-origin by this
  // service, so no CORS origin is needed; leave unset on Render. Locally
  // the Vite dev server origin is used when unset (see app.ts).
  // Single explicit origin URL; "*" would open CORS fully.
  CLIENT_ORIGIN: z
    .string()
    .url()
    .refine((value) => value !== "*", "must not be *")
    .optional(),
  ALLOW_SIMULATOR_PAUSE: z
    .enum(["true", "false"])
    .default("false")
    .transform((value) => value === "true"),
  // Simulator: one delivery every SIMULATOR_INTERVAL_MS (default 2500,
  // which satisfies "at least one ball every 3 seconds").
  SIMULATOR_INTERVAL_MS: z.coerce.number().int().min(250).default(2500),
  // Set SIMULATOR_ENABLED=false only for tests/local debugging. The live
  // demo keeps it true so the match never stops during evaluation.
  // LLM (Phase 5 chat moderation; Phase 6 commentary/Ask). Optional:
  // the server boots without a key, but chat sends then fail closed
  // with 503 instead of being silently approved. Server-only secret.
  LLM_PROVIDER: z.string().optional(),
  LLM_MODEL: z.string().optional(),
  // Phase 6 AI commentary batching. One ball every 2.5s is 34,560
  // balls/day; batch 72 = ~480 LLM calls/day with up to ~3 minutes
  // delay. Lower the batch (and max wait) for a faster demo at the
  // cost of more quota. COMMENTARY_MODEL overrides LLM_MODEL for
  // commentary only.
  COMMENTARY_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(72),
  COMMENTARY_MAX_WAIT_MS: z.coerce.number().int().min(1000).default(180000),
  COMMENTARY_POLL_MS: z.coerce.number().int().min(250).default(5000),
  COMMENTARY_MODEL: z.string().optional(),
  LLM_API_KEY: z.string().optional(),
  SIMULATOR_ENABLED: z
    .enum(["true", "false"])
    .default("true")
    .transform((value) => value === "true")
});

export type Env = z.infer<typeof envSchema>;

export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Dashboard env editors often leave optional vars present but empty;
  // treat "" as unset so defaults/optionals behave as documented.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(([, value]) => value !== "")
  );
  const parsed = envSchema.safeParse(cleaned);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    // Names and rules only — never echo a provided value (secrets).
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  if (parsed.data.NODE_ENV === "production" && !parsed.data.DATABASE_URL) {
    throw new Error(
      "Invalid environment configuration: DATABASE_URL is required in production"
    );
  }
  return parsed.data;
}
