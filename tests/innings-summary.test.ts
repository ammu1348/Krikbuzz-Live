import { describe, expect, it } from "vitest";
import request from "supertest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import { createUserRepository } from "../server/src/db/repositories/users";
import { createMatchRepository } from "../server/src/db/repositories/matches";
import { createSimulatorService } from "../server/src/simulator/tick";
import { createApp } from "../server/src/app";
import type { Env } from "../server/src/config/env";
import {
  computeSummaryFacts,
  createSummaryService,
  validateSummaryHighlights,
  type InningsSummaryFacts,
  type SummaryGenerator
} from "../server/src/ai/summary";
import type { InningsScorecard } from "../shared/types";

// Phase 9 bonus tests: deterministic facts, grounded validation,
// template fallback, persistence/idempotency, endpoint empty state.
// LLM is always a mock — no real API calls, no real key.

async function makePool(): Promise<DbPool> {
  const db = newDb();
  db.public.registerFunction({
    name: "char_length",
    args: [DataType.text],
    returns: DataType.integer,
    implementation: (value: string) => value.length
  });
  const adapter = db.adapters.createPg();
  const pgPool = new adapter.Pool();
  const pool: DbPool = {
    query: async (text, params = []) => {
      const result = await pgPool.query(text, params);
      return { rows: result.rows, rowCount: result.rowCount };
    },
    async connect() {
      const client = await pgPool.connect();
      return {
        query: async (text, params = []) => {
          const result = await client.query(text, params);
          return { rows: result.rows, rowCount: result.rowCount };
        },
        release: () => client.release()
      };
    },
    end: () => pgPool.end()
  };
  await runMigrations(pool, path.resolve("migrations"));
  return pool;
}

const PLAYER_NAMES = [
  "Aarav Vale", "Rohan Crest", "Kabir Solace", "Vihaan Storm", "Aditya Fern"
];

/** Complete innings 1 with a known scorecard: EME 29/2 in 2.0 overs. */
async function seedCompletedInnings(pool: DbPool): Promise<void> {
  // [over, delivery, batter, nonStriker, bowler, runs, wicket, dismissed, score, wickets, legalBalls]
  const balls: Array<
    [number, number, string, string, string, number, boolean, string | null, number, number, number]
  > = [
    [1, 1, "eme-1", "eme-2", "har-7", 4, false, null, 4, 0, 1],
    [1, 2, "eme-1", "eme-2", "har-7", 6, false, null, 10, 0, 2],
    [1, 3, "eme-1", "eme-2", "har-7", 1, false, null, 11, 0, 3],
    [1, 4, "eme-2", "eme-1", "har-7", 2, false, null, 13, 0, 4],
    [1, 5, "eme-2", "eme-1", "har-7", 0, true, "eme-2", 13, 1, 5],
    [1, 6, "eme-3", "eme-1", "har-7", 0, false, null, 13, 1, 6],
    [2, 1, "eme-1", "eme-3", "har-8", 4, false, null, 17, 1, 7],
    [2, 2, "eme-1", "eme-3", "har-8", 4, false, null, 21, 1, 8],
    [2, 3, "eme-3", "eme-1", "har-8", 6, false, null, 27, 1, 9],
    [2, 4, "eme-3", "eme-1", "har-8", 1, false, null, 28, 1, 10],
    [2, 5, "eme-1", "eme-3", "har-8", 1, false, null, 29, 1, 11],
    [2, 6, "eme-3", "eme-1", "har-8", 0, true, "eme-3", 29, 2, 12]
  ];
  for (const [over, delivery, batter, nonStriker, bowler, runs, wicket, dismissed, score, wickets, legal] of balls) {
    await pool.query(
      `INSERT INTO balls (
         match_id, game_no, innings_no, over_no, delivery_no_in_over,
         legal_ball_no_in_over, batter_id, non_striker_id, bowler_id,
         runs_bat, extras_type, extras_runs, total_runs, is_legal,
         is_wicket, wicket_type, dismissed_player_id,
         score_after, wickets_after, legal_balls_after,
         commentary_text, commentary_source
       ) VALUES ('demo', 1, 1, $1, $2, $2, $3, $4, $5,
                 $6, NULL, 0, $6, TRUE, $7, NULL, $8, $9, $10, $11,
                 'Template line.', 'template')`,
      [over, delivery, batter, nonStriker, bowler, runs, wicket, dismissed, score, wickets, legal]
    );
  }
  await pool.query(
    "UPDATE innings SET status = 'completed' WHERE id = 'demo-game-1-innings-1'"
  );
}

function mockGenerator(
  impl: (facts: InningsSummaryFacts) => unknown,
  configured = true
): SummaryGenerator & { calls: number } {
  const generator = {
    configured,
    unavailableReason: configured ? null : "LLM_API_KEY is not set",
    calls: 0,
    async generate(facts: InningsSummaryFacts) {
      generator.calls += 1;
      return impl(facts);
    }
  };
  return generator;
}

const EXPECTED_TEMPLATE = [
  "Emerald City XI finished on 29/2 in 2.0 overs. Best partnership was 16 runs.",
  "Aarav Vale top-scored with 20 off 6 balls, with 3 fours and 1 six.",
  "Omkar Reef led the bowling with 1 wicket for 13 runs in 1.0 overs."
];

describe("computeSummaryFacts", () => {
  it("derives total, top scorer and best bowler deterministically", () => {
    const card: InningsScorecard = {
      innings: 1,
      battingTeam: "EME",
      bowlingTeam: "HAR",
      score: 29,
      wickets: 2,
      legalBalls: 12,
      overs: "2.0",
      target: null,
      runRate: 14.5,
      requiredRunRate: null,
      extras: { wides: 0, wideRuns: 0, noBalls: 0, noBallRuns: 0, total: 0 },
      batting: [
        { playerId: "eme-1", name: "Aarav Vale", battingOrder: 1, runs: 20, balls: 6, fours: 3, sixes: 1, strikeRate: 333.33, out: false, dismissal: null, isStriker: false, isNonStriker: false },
        { playerId: "eme-3", name: "Kabir Solace", battingOrder: 3, runs: 7, balls: 4, fours: 0, sixes: 1, strikeRate: 175, out: true, dismissal: "b Aditya Fern", isStriker: false, isNonStriker: false }
      ],
      bowling: [
        { playerId: "har-8", name: "Aditya Fern", legalBalls: 6, overs: "1.0", maidens: 0, runs: 16, wickets: 1, economy: 16 },
        { playerId: "har-7", name: "Omkar Reef", legalBalls: 6, overs: "1.0", maidens: 0, runs: 13, wickets: 1, economy: 13 }
      ],
      fallOfWickets: [],
      partnership: { runs: 0, legalBalls: 0 },
      striker: null,
      nonStriker: null,
      bowler: null
    };
    const facts = computeSummaryFacts({
      gameNo: 1,
      battingTeamName: "Emerald City XI",
      card
    });
    expect(facts?.templateHighlights).toEqual([
      "Emerald City XI finished on 29/2 in 2.0 overs.",
      EXPECTED_TEMPLATE[1],
      EXPECTED_TEMPLATE[2]
    ]);
    expect(facts?.topScorer.name).toBe("Aarav Vale");
    // Equal wickets: fewer runs conceded wins the bowling highlight.
    expect(facts?.bestBowler.name).toBe("Omkar Reef");
  });

  it("returns null for an innings with no balls", () => {
    const facts = computeSummaryFacts({
      gameNo: 1,
      battingTeamName: "Emerald City XI",
      card: {
        innings: 1, battingTeam: "EME", bowlingTeam: "HAR", score: 0,
        wickets: 0, legalBalls: 0, overs: "0.0", target: null, runRate: 0,
        requiredRunRate: null,
        extras: { wides: 0, wideRuns: 0, noBalls: 0, noBallRuns: 0, total: 0 },
        batting: [], bowling: [], fallOfWickets: [],
        partnership: { runs: 0, legalBalls: 0 },
        striker: null, nonStriker: null, bowler: null
      }
    });
    expect(facts).toBeNull();
  });
});

describe("validateSummaryHighlights", () => {
  const facts: InningsSummaryFacts = {
    gameNo: 1, innings: 1, battingTeam: "EME",
    battingTeamName: "Emerald City XI", bowlingTeam: "HAR",
    score: 29, wickets: 2, legalBalls: 12, overs: "2.0",
    topScorer: { name: "Aarav Vale", runs: 20, balls: 6, fours: 3, sixes: 1 },
    bestBowler: { name: "Omkar Reef", wickets: 1, runs: 13, legalBalls: 6, overs: "1.0" },
    bestPartnership: { runs: 16, batters: ["Kabir Solace", "Aarav Vale"] },
    target: null,
    templateHighlights: EXPECTED_TEMPLATE as [string, string, string]
  };

  it("accepts a faithful rewording with the same numbers and names", () => {
    const result = validateSummaryHighlights(facts, {
      highlights: [
        "Emerald City XI closed at 29/2 after 2.0 overs, best partnership 16 runs.",
        "Aarav Vale led the scoring, striking 20 from 6 balls with 3 fours and 1 six.",
        "Omkar Reef was the pick of the bowlers: 1 wicket, 13 runs, 1.0 overs."
      ]
    }, PLAYER_NAMES);
    expect(result.ok).toBe(true);
  });

  it("rejects an invented number", () => {
    const result = validateSummaryHighlights(facts, {
      highlights: [
        "Emerald City XI finished on 29/2 in 2.0 overs. Best partnership was 16 runs.",
        "Aarav Vale smashed 50 off 6 balls, with 3 fours and 1 six.",
        "Omkar Reef led the bowling with 1 wicket for 13 runs in 1.0 overs."
      ]
    }, PLAYER_NAMES);
    expect(result).toEqual({ ok: false, reason: "invented_number:50" });
  });

  it("rejects a player who is not in that highlight", () => {
    const result = validateSummaryHighlights(facts, {
      highlights: [
        "Emerald City XI finished on 29/2 in 2.0 overs. Best partnership was 16 runs.",
        "Kabir Solace top-scored with 20 off 6 balls, with 3 fours and 1 six.",
        "Omkar Reef led the bowling with 1 wicket for 13 runs in 1.0 overs."
      ]
    }, PLAYER_NAMES);
    expect(result.ok).toBe(false);
  });

  it("rejects anything that is not exactly three highlights", () => {
    expect(validateSummaryHighlights(facts, { highlights: ["only one"] }, PLAYER_NAMES).ok).toBe(false);
    expect(validateSummaryHighlights(facts, "nonsense", PLAYER_NAMES).ok).toBe(false);
  });
});

describe("summary service", () => {
  it("returns null (empty state) before any innings completes, undefined for unknown match", async () => {
    const pool = await makePool();
    const service = createSummaryService({
      pool,
      generator: mockGenerator(() => ({})),
      log: () => undefined
    });
    expect(await service.getLatest("demo")).toBeNull();
    expect(await service.getLatest("nope")).toBeUndefined();
  });

  it("serves labelled template highlights when no LLM is configured", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(() => ({}), false);
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const summary = await service.getLatest("demo");
    expect(summary?.source).toBe("template");
    expect(summary?.highlights).toEqual(EXPECTED_TEMPLATE);
    expect(summary?.score).toBe(29);
    expect(generator.calls).toBe(0);
  });

  it("persists a validated AI summary and never re-calls the LLM", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(() => ({
      highlights: [
        "Emerald City XI closed at 29/2 after 2.0 overs, best partnership 16 runs.",
        "Aarav Vale led the scoring, striking 20 from 6 balls with 3 fours and 1 six.",
        "Omkar Reef was the pick of the bowlers: 1 wicket, 13 runs, 1.0 overs."
      ]
    }));
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const first = await service.getLatest("demo");
    expect(first?.source).toBe("ai");
    const second = await service.getLatest("demo");
    expect(second).toEqual(first);
    expect(generator.calls).toBe(1);
    const rows = await pool.query("SELECT COUNT(*) AS n FROM innings_summaries");
    expect(Number(rows.rows[0].n)).toBe(1);
  });

  it("falls back to template when the LLM invents a number", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(() => ({
      highlights: [
        "Emerald City XI finished on 199/2 in 2.0 overs. Best partnership was 16 runs.",
        "Aarav Vale top-scored with 20 off 6 balls, with 3 fours and 1 six.",
        "Omkar Reef led the bowling with 1 wicket for 13 runs in 1.0 overs."
      ]
    }));
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const summary = await service.getLatest("demo");
    expect(summary?.source).toBe("template");
    expect(summary?.highlights).toEqual(EXPECTED_TEMPLATE);
  });

  it("falls back to template when the LLM throws (quota/timeout)", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(() => {
      throw new Error("rate limited");
    });
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const summary = await service.getLatest("demo");
    expect(summary?.source).toBe("template");
    expect(summary?.highlights).toEqual(EXPECTED_TEMPLATE);
  });

  it("concurrent first views share one generation and one row", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return {
        highlights: [
          "Emerald City XI closed at 29/2 after 2.0 overs, best partnership 16 runs.",
          "Aarav Vale led the scoring, striking 20 from 6 balls with 3 fours and 1 six.",
          "Omkar Reef was the pick of the bowlers: 1 wicket, 13 runs, 1.0 overs."
        ]
      };
    });
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const [a, b, c] = await Promise.all([
      service.getLatest("demo"),
      service.getLatest("demo"),
      service.getLatest("demo")
    ]);
    expect(a).toEqual(b);
    expect(b).toEqual(c);
    expect(generator.calls).toBe(1);
    const rows = await pool.query("SELECT COUNT(*) AS n FROM innings_summaries");
    expect(Number(rows.rows[0].n)).toBe(1);
  });
});

describe("GET /api/matches/:id/summary", () => {
  const env: Env = {
    PORT: 4000,
    NODE_ENV: "test",
    DATABASE_URL: "postgres://test",
    JWT_SECRET: "test-secret",
    JWT_EXPIRES_IN: "7d",
    CLIENT_ORIGIN: "http://localhost:5173",
    ALLOW_SIMULATOR_PAUSE: false,
    SIMULATOR_INTERVAL_MS: 2500,
    SIMULATOR_ENABLED: false,
    COMMENTARY_BATCH_SIZE: 72,
    COMMENTARY_MAX_WAIT_MS: 180000,
    COMMENTARY_POLL_MS: 5000
  };

  it("is public, honest-empty first, then serves the persisted summary", async () => {
    const pool = await makePool();
    const app = createApp({
      env,
      users: createUserRepository(pool.query),
      matches: createMatchRepository(pool),
      simulator: createSimulatorService({ pool, ownerId: "test-summary" }),
      summary: createSummaryService({
        pool,
        generator: mockGenerator(() => ({}), false),
        log: () => undefined
      })
    });

    const empty = await request(app).get("/api/matches/demo/summary");
    expect(empty.status).toBe(200);
    expect(empty.body).toEqual({ summary: null });

    const unknown = await request(app).get("/api/matches/nope/summary");
    expect(unknown.status).toBe(404);

    await seedCompletedInnings(pool);
    // No Authorization header: public read like the leaderboard.
    const res = await request(app).get("/api/matches/demo/summary");
    expect(res.status).toBe(200);
    expect(res.body.summary.source).toBe("template");
    expect(res.body.summary.highlights).toEqual(EXPECTED_TEMPLATE);
    expect(res.body.summary.gameNo).toBe(1);
    expect(res.body.summary.innings).toBe(1);
  });
});

describe("generateFor (async innings-finish trigger)", () => {
  it("generates for a specific completed innings and dedupes repeats", async () => {
    const pool = await makePool();
    await seedCompletedInnings(pool);
    const generator = mockGenerator(() => ({}), false);
    const service = createSummaryService({ pool, generator, log: () => undefined });
    const first = await service.generateFor("demo", 1, 1);
    expect(first?.highlights).toEqual(EXPECTED_TEMPLATE);
    const second = await service.generateFor("demo", 1, 1);
    expect(second).toEqual(first);
    // Not completed / unknown innings: honest null, no generation.
    expect(await service.generateFor("demo", 1, 2)).toBeNull();
    expect(await service.generateFor("nope", 1, 1)).toBeNull();
  });
});
