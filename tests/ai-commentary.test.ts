import { describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import {
  createCommentaryWorker,
  createGeminiCommentaryGenerator,
  parseCommentaryBatch,
  shouldFlushBatch,
  validateCommentaryLine,
  type BallFacts,
  type CommentaryGenerator
} from "../server/src/ai/commentary";

// Phase 6 AI commentary tests: real migration SQL + worker against
// in-memory Postgres (pg-mem). The LLM is always a mock generator or
// injected fetch — no real API calls, no real key.
// pg-mem does not implement FOR UPDATE SKIP LOCKED, so tests claim
// with plain FOR UPDATE (claimWithSkipLocked: false); production
// PostgreSQL uses SKIP LOCKED. The claim is correct either way.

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

let ballCounter = 0;
async function addBall(
  pool: DbPool,
  overrides: Partial<{
    runsBat: number;
    scoreAfter: number;
    wicketsAfter: number;
    legalBallsAfter: number;
    isWicket: boolean;
    withJob: boolean;
    jobStatus: string;
    jobAttempts: number;
    jobCreatedAt: string;
    jobLockedAt: string | null;
  }> = {}
): Promise<number> {
  ballCounter += 1;
  const runsBat = overrides.runsBat ?? 4;
  const inserted = await pool.query(
    `INSERT INTO balls (
       match_id, game_no, innings_no, over_no, delivery_no_in_over,
       legal_ball_no_in_over, batter_id, non_striker_id, bowler_id,
       runs_bat, extras_type, extras_runs, total_runs, is_legal,
       is_wicket, wicket_type, dismissed_player_id,
       score_after, wickets_after, legal_balls_after,
       commentary_text, commentary_source
     ) VALUES (
       'demo', 1, 1, 1, $1, $1, 'eme-1', 'eme-2', 'har-7',
       $2, NULL, 0, $2, TRUE, $3, NULL, $4, $5, $6, $7,
       'Template line.', 'template'
     ) RETURNING seq`,
    [
      ((ballCounter - 1) % 6) + 1,
      runsBat,
      overrides.isWicket ?? false,
      overrides.isWicket ? "eme-1" : null,
      overrides.scoreAfter ?? runsBat,
      overrides.wicketsAfter ?? (overrides.isWicket ? 1 : 0),
      overrides.legalBallsAfter ?? 1
    ]
  );
  const seq = Number(inserted.rows[0].seq);
  if (overrides.withJob !== false) {
    await pool.query(
      `INSERT INTO commentary_jobs (seq, status, attempts, created_at, locked_at)
       VALUES ($1, $2, $3, $4, $5)`,
      [
        seq,
        overrides.jobStatus ?? "pending",
        overrides.jobAttempts ?? 0,
        overrides.jobCreatedAt ?? new Date().toISOString(),
        overrides.jobLockedAt ?? null
      ]
    );
  }
  return seq;
}

function mockGenerator(
  impl: (facts: BallFacts[]) => unknown
): CommentaryGenerator & { calls: BallFacts[][] } {
  const calls: BallFacts[][] = [];
  return {
    configured: true,
    unavailableReason: null,
    calls,
    async generate(facts) {
      calls.push(facts);
      return impl(facts);
    }
  };
}

const goodLine = (facts: BallFacts) =>
  `${facts.bowlerName} to ${facts.batterName}, worked away for ` +
  `${facts.totalRuns} runs. Score ${facts.scoreAfter}/${facts.wicketsAfter}.`;

function makeWorker(
  pool: DbPool,
  generator: CommentaryGenerator,
  options: Parameters<typeof createCommentaryWorker>[0]["options"] = {}
) {
  const broadcasts: Array<{ seq: number; commentary: string }> = [];
  const worker = createCommentaryWorker({
    pool,
    generator,
    options: {
      batchSize: 72,
      maxWaitMs: 0, // flush immediately in tests unless overridden
      backoffBaseMs: 1000,
      claimWithSkipLocked: false, // pg-mem limitation, see header
      log: () => undefined,
      onCommentary: (update) => broadcasts.push(update),
      ...options
    }
  });
  return { worker, broadcasts };
}

async function ballRow(pool: DbPool, seq: number) {
  const result = await pool.query(
    "SELECT commentary_text, commentary_source FROM balls WHERE seq = $1",
    [seq]
  );
  return result.rows[0];
}

async function jobRow(pool: DbPool, seq: number) {
  const result = await pool.query(
    "SELECT status, attempts, last_error FROM commentary_jobs WHERE seq = $1",
    [seq]
  );
  return result.rows[0] ?? null;
}

describe("batch flush logic (pure)", () => {
  it("flushes on full batch or max wait, not before", () => {
    expect(shouldFlushBatch({ readyCount: 0, oldestAgeMs: 999_999, batchSize: 72, maxWaitMs: 180_000 })).toBe(false);
    expect(shouldFlushBatch({ readyCount: 71, oldestAgeMs: 1000, batchSize: 72, maxWaitMs: 180_000 })).toBe(false);
    expect(shouldFlushBatch({ readyCount: 72, oldestAgeMs: 0, batchSize: 72, maxWaitMs: 180_000 })).toBe(true);
    expect(shouldFlushBatch({ readyCount: 3, oldestAgeMs: 180_000, batchSize: 72, maxWaitMs: 180_000 })).toBe(true);
    expect(shouldFlushBatch({ readyCount: 3, oldestAgeMs: 179_999, batchSize: 72, maxWaitMs: 180_000 })).toBe(false);
  });
});

describe("grounded line validation (pure)", () => {
  const facts: BallFacts = {
    seq: 10, matchId: "demo", innings: 1, over: 3, deliveryNoInOver: 2,
    batterName: "Aarav Vale", nonStrikerName: "Rohan Crest",
    bowlerName: "Omkar Reef", dismissedName: null,
    runsBat: 4, extrasType: null, extrasRuns: 0, totalRuns: 4,
    isLegal: true, isWicket: false, scoreAfter: 42, wicketsAfter: 1,
    oversAfter: "2.2", outcome: "four"
  };
  const allNames = ["Aarav Vale", "Rohan Crest", "Omkar Reef", "Milan Cross"];

  it("accepts a grounded line with factual numbers and overs notation", () => {
    const result = validateCommentaryLine(
      facts,
      "Omkar Reef to Aarav Vale, FOUR runs. Score 42/1 after 2.2 overs.",
      allNames
    );
    expect(result.ok).toBe(true);
  });

  it("rejects invented numbers, wrong players, bad length, urls", () => {
    expect(validateCommentaryLine(facts, "Omkar Reef to Aarav Vale, his 50th run of the match, glorious stuff here.", allNames))
      .toMatchObject({ ok: false, reason: "invented_number:50" });
    expect(validateCommentaryLine(facts, "Omkar Reef to Aarav Vale, run rate now 9.75 and climbing fast here.", allNames).ok)
      .toBe(false);
    expect(validateCommentaryLine(facts, "Omkar Reef to Aarav Vale, Milan Cross would have loved that shot.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_player:Milan Cross" });
    expect(validateCommentaryLine(facts, "Four!", allNames).ok).toBe(false);
    expect(validateCommentaryLine(facts, `Omkar Reef to Aarav Vale, ${"great ".repeat(40)}shot.`, allNames).ok)
      .toBe(false);
    expect(validateCommentaryLine(facts, "Omkar Reef to Aarav Vale, see https://example.com for more.", allNames).ok)
      .toBe(false);
  });
});

// Fix 1 regression tests: validation is field-specific. A number
// that merely exists somewhere in the facts must not pass in the
// wrong context (score as wickets, over as runs, ...), roles must
// be right, invented players and unsupported claims are rejected,
// and genuinely grounded lines still pass. Base facts: score 42/1,
// over 3 (1-based), oversAfter 2.2, 4 runs off the bat.
describe("field-specific grounded validation (fix 1)", () => {
  const facts: BallFacts = {
    seq: 10, matchId: "demo", innings: 1, over: 3, deliveryNoInOver: 2,
    batterName: "Aarav Vale", nonStrikerName: "Rohan Crest",
    bowlerName: "Omkar Reef", dismissedName: null,
    runsBat: 4, extrasType: null, extrasRuns: 0, totalRuns: 4,
    isLegal: true, isWicket: false, scoreAfter: 42, wicketsAfter: 1,
    oversAfter: "2.2", outcome: "four"
  };
  const allNames = ["Aarav Vale", "Rohan Crest", "Omkar Reef", "Milan Cross"];
  const wicketFacts: BallFacts = {
    ...facts, runsBat: 0, totalRuns: 0, isWicket: true,
    wicketsAfter: 2, dismissedName: "Aarav Vale", outcome: "wicket"
  };

  it("positive controls: grounded lines in each recognised context pass", () => {
    const lines = [
      "Omkar Reef to Aarav Vale in over 3, FOUR runs. Score 42/1 after 2.2 overs.",
      "Omkar Reef to Aarav Vale, worked away for 4 runs. Score 42 for 1, one wicket down.",
      "First innings, third over: Omkar Reef to Aarav Vale, FOUR runs. Score 42/1.",
      "Omkar Reef concedes 4 runs as Aarav Vale finds the boundary. Score 42/1.",
      "Omkar Reef to Aarav Vale, FOUR runs, no wicket falls. Score 42/1."
    ];
    for (const line of lines) {
      expect(validateCommentaryLine(facts, line, allNames).ok, line).toBe(true);
    }
    // Wicket / wide / dot / no-ball / six outcomes in their own facts.
    expect(validateCommentaryLine(wicketFacts,
      "Omkar Reef dismisses Aarav Vale, second wicket falls. Score 42/2 after 2.2 overs.",
      allNames).ok).toBe(true);
    expect(validateCommentaryLine(
      { ...facts, runsBat: 0, totalRuns: 1, extrasType: "wide", extrasRuns: 1, scoreAfter: 43, outcome: "wide" },
      "Omkar Reef to Aarav Vale, wide ball, 1 run. Score 43/1 after 2.2 overs.",
      allNames).ok).toBe(true);
    expect(validateCommentaryLine(
      { ...facts, runsBat: 0, totalRuns: 0, outcome: "dot ball" },
      "Omkar Reef to Aarav Vale, dot ball, no run. Score 42/1 after 2.2 overs.",
      allNames).ok).toBe(true);
    expect(validateCommentaryLine(
      { ...facts, totalRuns: 5, extrasType: "no_ball", extrasRuns: 1, scoreAfter: 47, outcome: "no-ball" },
      "Omkar Reef to Aarav Vale, no-ball, FOUR off the bat. Score 47/1 after 2.2 overs.",
      allNames).ok).toBe(true);
    expect(validateCommentaryLine(
      { ...facts, runsBat: 6, totalRuns: 6, scoreAfter: 48, outcome: "six" },
      "Omkar Reef to Aarav Vale, SIX runs over the rope. Score 48/1.",
      allNames).ok).toBe(true);
  });

  it("rejects numbers used as the wrong field", () => {
    const cases: Array<[string, string]> = [
      // Score (42) claimed as wickets; wickets/score reversed.
      ["Omkar Reef to Aarav Vale, FOUR runs, 42 wickets down. Score 42/1.", "wrong_field:wickets"],
      ["Omkar Reef to Aarav Vale, FOUR runs. Score 1/42 after 2.2 overs.", "wrong_field:score"],
      // Overs whole part (2) and over number (3) claimed as runs.
      ["Omkar Reef to Aarav Vale, worked away for 2 runs. Score 42/1 after 2.2 overs.", "wrong_field:runs"],
      ["Omkar Reef to Aarav Vale, worked away for 3 runs. Score 42/1 after 2.2 overs.", "wrong_field:runs"],
      // Runs (4) claimed as wickets; score (42) claimed as runs.
      ["Omkar Reef to Aarav Vale, FOUR runs, 4 wickets down. Score 42/1.", "wrong_field:wickets"],
      ["Omkar Reef to Aarav Vale, that is 42 runs. Score 42/1 after 2.2 overs.", "wrong_field:runs"],
      // Overs whole part claimed as the current over; wrong overs.
      ["Omkar Reef to Aarav Vale in over 2, FOUR runs. Score 42/1 after 2.2 overs.", "wrong_field:over"],
      ["Omkar Reef to Aarav Vale, FOUR runs. Score 42/1 after 3.3 overs.", "wrong_field:overs"],
      ["Omkar Reef to Aarav Vale, FOUR runs. Score 42/1 after 2 overs.", "wrong_field:overs"],
      // Bare numbers: even a real field value needs its context.
      ["Omkar Reef to Aarav Vale, number 4, glorious shot here today.", "bare_number:4"],
      ["Omkar Reef to Aarav Vale, number 87, glorious shot here today.", "invented_number:87"]
    ];
    for (const [line, reason] of cases) {
      expect(validateCommentaryLine(facts, line, allNames), line)
        .toMatchObject({ ok: false, reason });
    }
  });

  it("rejects outcome words that do not match the delivery", () => {
    const cases: Array<[string, string]> = [
      ["Omkar Reef to Aarav Vale, SIX runs. Score 42/1 after 2.2 overs.", "wrong_field:runs"],
      ["Omkar Reef to Aarav Vale, dot ball and FOUR runs. Score 42/1.", "wrong_outcome:dot"],
      ["Omkar Reef to Aarav Vale, wide ball, FOUR runs. Score 42/1.", "wrong_outcome:wide"],
      ["Omkar Reef to Aarav Vale, no-ball, FOUR runs. Score 42/1.", "wrong_outcome:no_ball"],
      ["Omkar Reef to Aarav Vale, wicket falls, FOUR runs. Score 42/1.", "wrong_outcome:wicket"],
      ["Aarav Vale is out, FOUR runs. Score 42/1 after 2.2 overs.", "wrong_outcome:dismissed_player"]
    ];
    for (const [line, reason] of cases) {
      expect(validateCommentaryLine(facts, line, allNames), line)
        .toMatchObject({ ok: false, reason });
    }
  });

  it("rejects wrong roles and wrong dismissed player", () => {
    // Bowler credited with batting runs (numbers themselves correct).
    expect(validateCommentaryLine(facts,
      "Omkar Reef smashes it for 4 runs. Score 42/1 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_role:batting" });
    // Non-striker did not face the ball either.
    expect(validateCommentaryLine(facts,
      "Rohan Crest smashes it for 4 runs. Score 42/1 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_role:batting" });
    // Batter credited with taking the wicket, on a real wicket ball.
    expect(validateCommentaryLine(wicketFacts,
      "Aarav Vale takes the wicket. Score 42/2 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_role:bowling" });
    // Reversed delivery direction.
    expect(validateCommentaryLine(facts,
      "Aarav Vale to Omkar Reef, FOUR runs. Score 42/1 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_role:delivery" });
    // Someone other than the dismissed player claimed out.
    expect(validateCommentaryLine(wicketFacts,
      "Rohan Crest is out. Score 42/2 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_outcome:dismissed_player" });
  });

  it("rejects invented players not in the known-player list", () => {
    expect(validateCommentaryLine(facts,
      "Zaid Khan smashes it for 4 runs. Score 42/1 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "invented_player:Zaid Khan" });
  });

  it("rejects unsupported claims the per-ball facts cannot support", () => {
    const cases: Array<[string, string]> = [
      ["Omkar Reef to Aarav Vale, FOUR runs, the partnership grows. Score 42/1.", "unsupported_claim:partnership"],
      ["Omkar Reef to Aarav Vale, FOUR runs, required rate climbs. Score 42/1.", "unsupported_claim:run_rate"],
      ["Omkar Reef to Aarav Vale, FOUR runs, strike rate soaring. Score 42/1.", "unsupported_claim:strike_rate"],
      ["Omkar Reef to Aarav Vale, that was 142 kmph, FOUR runs. Score 42/1.", "unsupported_claim:speed"],
      ["Aarav Vale brings up his fifty with FOUR runs. Score 42/1.", "unsupported_claim:milestone"],
      ["Omkar Reef to Aarav Vale, chasing a target now, FOUR runs. Score 42/1.", "unsupported_claim:target_chase"],
      ["Omkar Reef to Aarav Vale, better than the last over, FOUR runs. Score 42/1.", "unsupported_claim:previous_over"],
      ["Omkar Reef to Aarav Vale, FOUR runs to deep square leg. Score 42/1.", "unsupported_claim:fielding_position"],
      ["Omkar Reef to Aarav Vale, check the wagon wheel, FOUR runs. Score 42/1.", "unsupported_claim:wagon_wheel"],
      ["Omkar Reef to Aarav Vale, lovely cover drive, FOUR runs. Score 42/1.", "unsupported_claim:shot_or_delivery_type"],
      ["Omkar Reef to Aarav Vale, his third four of the innings. Score 42/1.", "unsupported_claim:ordinal_count"],
      ["Omkar Reef to Aarav Vale, his fiftieth run, FOUR runs. Score 42/1.", "unsupported_claim:ordinal_count"]
    ];
    for (const [line, reason] of cases) {
      expect(validateCommentaryLine(facts, line, allNames), line)
        .toMatchObject({ ok: false, reason });
    }
    // Dismissal type is not in the facts even on a wicket ball.
    expect(validateCommentaryLine(wicketFacts,
      "Omkar Reef to Aarav Vale, bowled him. Score 42/2 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "unsupported_claim:dismissal_type" });
  });

  it("ordinal wicket must match wicketsAfter on a wicket ball", () => {
    // wicketsAfter is 2 on the wicket ball, so "third" is wrong...
    expect(validateCommentaryLine(wicketFacts,
      "Omkar Reef to Aarav Vale, third wicket falls. Score 42/2 after 2.2 overs.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_ordinal_wicket" });
    // ...and on a non-wicket ball no ordinal wicket fell at all,
    // even though wicketsAfter happens to be 1.
    expect(validateCommentaryLine(facts,
      "Omkar Reef to Aarav Vale, first wicket falls, FOUR runs. Score 42/1.", allNames))
      .toMatchObject({ ok: false, reason: "wrong_ordinal_wicket" });
  });
});

describe("commentary worker", () => {
  it("applies validated AI lines, broadcasts, deletes jobs, idempotent", async () => {
    const pool = await makePool();
    const seq1 = await addBall(pool, { runsBat: 4, scoreAfter: 4, legalBallsAfter: 1 });
    const seq2 = await addBall(pool, { runsBat: 1, scoreAfter: 5, legalBallsAfter: 2 });
    const generator = mockGenerator((facts) => [
      ...facts.map((f) => ({ seq: f.seq, commentary: goodLine(f) })),
      // Duplicate seq (ignored, first wins) + foreign seq (ignored).
      { seq: seq1, commentary: "Omkar Reef to Aarav Vale, duplicate line here." },
      { seq: 999999, commentary: "Omkar Reef to Aarav Vale, foreign line here." }
    ]);
    const { worker, broadcasts } = makeWorker(pool, generator);

    const summary = await worker.runOnce();
    expect(summary).toMatchObject({ claimed: 2, applied: 2, rejected: 0 });
    expect((await ballRow(pool, seq1)).commentary_source).toBe("ai");
    expect((await ballRow(pool, seq1)).commentary_text).toContain("4 runs");
    expect((await ballRow(pool, seq2)).commentary_source).toBe("ai");
    expect(await jobRow(pool, seq1)).toBeNull();
    expect(await jobRow(pool, seq2)).toBeNull();
    expect(broadcasts.map((b) => b.seq).sort()).toEqual([seq1, seq2].sort());

    // Second run: nothing pending, no extra LLM call.
    const again = await worker.runOnce();
    expect(again.skippedReason).toBe("no_ready_jobs");
    expect(generator.calls).toHaveLength(1);
  });

  it("waits for a full batch when max wait has not elapsed", async () => {
    const pool = await makePool();
    await addBall(pool);
    const generator = mockGenerator((facts) =>
      facts.map((f) => ({ seq: f.seq, commentary: goodLine(f) }))
    );
    const { worker } = makeWorker(pool, generator, {
      batchSize: 2,
      maxWaitMs: 180_000
    });
    expect((await worker.runOnce()).skippedReason).toBe("waiting_for_batch");
    expect(generator.calls).toHaveLength(0);
    await addBall(pool, { scoreAfter: 8, legalBallsAfter: 2 });
    expect((await worker.runOnce()).applied).toBe(2);
  });

  it("invented-number line is rejected, template kept, retry can succeed", async () => {
    const pool = await makePool();
    const seq = await addBall(pool, { runsBat: 4, scoreAfter: 4 });
    let attempt = 0;
    const generator = mockGenerator((facts) => {
      attempt += 1;
      return facts.map((f) => ({
        seq: f.seq,
        commentary:
          attempt === 1
            ? "Omkar Reef to Aarav Vale, that is his 87th run, incredible scenes."
            : goodLine(f)
      }));
    });
    let nowMs = Date.now();
    const { worker, broadcasts } = makeWorker(pool, generator, {
      nowFn: () => nowMs
    });

    const first = await worker.runOnce();
    expect(first).toMatchObject({ claimed: 1, applied: 0, rejected: 1 });
    expect((await ballRow(pool, seq)).commentary_source).toBe("template");
    expect(await jobRow(pool, seq)).toMatchObject({
      status: "pending",
      attempts: 1
    });
    expect((await jobRow(pool, seq)).last_error).toContain("invented_number:87");
    expect(broadcasts).toHaveLength(0);

    // Backoff not elapsed yet: no claim. After it, retry applies.
    expect((await worker.runOnce()).skippedReason).toBe("no_ready_jobs");
    nowMs += 60_000;
    const second = await worker.runOnce();
    expect(second.applied).toBe(1);
    expect((await ballRow(pool, seq)).commentary_source).toBe("ai");
    expect(await jobRow(pool, seq)).toBeNull();
  });

  it("malformed batch retries with backoff then marks failed, template kept", async () => {
    const pool = await makePool();
    const seq = await addBall(pool);
    const generator = mockGenerator(() => ({ not: "an array" }));
    let nowMs = Date.now();
    const { worker } = makeWorker(pool, generator, {
      maxAttempts: 2,
      nowFn: () => nowMs
    });
    expect((await worker.runOnce()).rejected).toBe(1);
    expect(await jobRow(pool, seq)).toMatchObject({ status: "pending", attempts: 1 });
    nowMs += 60_000;
    const second = await worker.runOnce();
    expect(second.failed).toBe(1);
    expect(await jobRow(pool, seq)).toMatchObject({ status: "failed", attempts: 2 });
    expect((await jobRow(pool, seq)).last_error).toContain("malformed");
    expect((await ballRow(pool, seq)).commentary_source).toBe("template");
    // Failed jobs are not retried silently.
    nowMs += 600_000;
    expect((await worker.runOnce()).skippedReason).toBe("no_ready_jobs");
  });

  it("no key: jobs stay pending untouched, template keeps serving", async () => {
    const pool = await makePool();
    const seq = await addBall(pool);
    const generator: CommentaryGenerator = {
      configured: false,
      unavailableReason: "LLM_API_KEY is not set",
      generate: async () => {
        throw new Error("must not be called");
      }
    };
    const logs: string[] = [];
    const { worker } = makeWorker(pool, generator, {
      log: (m) => logs.push(m)
    });
    expect((await worker.runOnce()).skippedReason).toBe("not_configured");
    expect((await worker.runOnce()).skippedReason).toBe("not_configured");
    expect(await jobRow(pool, seq)).toMatchObject({ status: "pending", attempts: 0 });
    expect((await ballRow(pool, seq)).commentary_source).toBe("template");
    expect(logs).toHaveLength(1); // logged once, not every poll
  });

  it("reclaims a stale processing job from a crashed worker", async () => {
    const pool = await makePool();
    const seq = await addBall(pool, {
      jobStatus: "processing",
      jobLockedAt: new Date(Date.now() - 10 * 60_000).toISOString()
    });
    const generator = mockGenerator((facts) =>
      facts.map((f) => ({ seq: f.seq, commentary: goodLine(f) }))
    );
    const { worker } = makeWorker(pool, generator);
    expect((await worker.runOnce()).applied).toBe(1);
    expect((await ballRow(pool, seq)).commentary_source).toBe("ai");
  });

  it("wrapped batch with one malformed item still applies the good lines", async () => {
    const pool = await makePool();
    const seqA = await addBall(pool);
    const seqB = await addBall(pool);
    // Model wrapped the array and garbled one item: previously the
    // strict schema rejected the whole batch; now only the garbled
    // job retries (missing_line) and the good line applies.
    const generator = mockGenerator((facts) => ({
      balls: [
        { seq: String(facts[0].seq), commentary: goodLine(facts[0]) },
        { seq: "not-a-number", commentary: "garbled item" },
        null
      ]
    }));
    const { worker } = makeWorker(pool, generator);
    const summary = await worker.runOnce();
    expect(summary.applied).toBe(1);
    expect(summary.rejected).toBe(1);
    expect((await ballRow(pool, seqA)).commentary_source).toBe("ai");
    expect((await ballRow(pool, seqB)).commentary_source).toBe("template");
    expect((await jobRow(pool, seqB)).last_error).toBe("missing_line");
  });

  it("parseCommentaryBatch unwraps, coerces and skips bad items", () => {
    expect(parseCommentaryBatch({ not: "an array" })).toBeNull();
    const parsed = parseCommentaryBatch({
      lines: [
        { seq: "12", commentary: "good" },
        { seq: 12, commentary: "duplicate loses" },
        { seq: -1, commentary: "bad seq" },
        { seq: 13, commentary: 42 },
        "junk"
      ]
    });
    expect(parsed?.get(12)).toBe("good");
    expect(parsed?.size).toBe(1);
  });

  it("missing line for a claimed seq is a retryable rejection", async () => {
    const pool = await makePool();
    const seq = await addBall(pool);
    const generator = mockGenerator(() => []);
    const { worker } = makeWorker(pool, generator);
    expect((await worker.runOnce()).rejected).toBe(1);
    expect((await jobRow(pool, seq)).last_error).toBe("missing_line");
    expect((await ballRow(pool, seq)).commentary_source).toBe("template");
  });
});

describe("Gemini commentary generator (mock fetch)", () => {
  it("sends facts as JSON data, key in header never URL, parses array", async () => {
    let seenUrl = "";
    let seenInit: any = null;
    const fetchFn = (async (url: string, init: any) => {
      seenUrl = url;
      seenInit = init;
      return {
        ok: true,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify([
                      { seq: 5, commentary: "Omkar Reef to Aarav Vale, four runs." }
                    ])
                  }
                ]
              }
            }
          ]
        })
      };
    }) as unknown as typeof fetch;
    const generator = createGeminiCommentaryGenerator({
      apiKey: "test-key",
      fetchFn
    });
    const facts: BallFacts = {
      seq: 5, matchId: "demo", innings: 1, over: 1, deliveryNoInOver: 1,
      batterName: "Aarav Vale", nonStrikerName: "Rohan Crest",
      bowlerName: "Omkar Reef", dismissedName: null,
      runsBat: 4, extrasType: null, extrasRuns: 0, totalRuns: 4,
      isLegal: true, isWicket: false, scoreAfter: 4, wicketsAfter: 0,
      oversAfter: "0.1", outcome: "four"
    };
    const raw = await generator.generate([facts]);
    expect(raw).toEqual([
      { seq: 5, commentary: "Omkar Reef to Aarav Vale, four runs." }
    ]);
    expect(seenUrl).not.toContain("test-key");
    expect(seenInit.headers["x-goog-api-key"]).toBe("test-key");
    const body = JSON.parse(seenInit.body);
    expect(body.systemInstruction.parts[0].text).toContain("ONLY the given facts");
    expect(JSON.parse(body.contents[0].parts[0].text).balls[0].seq).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// Step 7B reliability tests. ALL mock LLM (injected generator/fetch) —
// no real API call, no real key. Live verification happens on the
// operator's laptop with her own key; these tests prove the pipeline
// behaviour around the model, not the model itself.
// ---------------------------------------------------------------------------
import { AiUnavailableError } from "../server/src/ai/gemini";
import { commentaryStartupLog } from "../server/src/ai/commentary";
import { createSimulatorService } from "../server/src/simulator/tick";

describe("Step 7B: provider failure categories (mock fetch)", () => {
  const facts: BallFacts = {
    seq: 5, matchId: "demo", innings: 1, over: 1, deliveryNoInOver: 1,
    batterName: "Aarav Vale", nonStrikerName: "Rohan Crest",
    bowlerName: "Omkar Reef", dismissedName: null,
    runsBat: 4, extrasType: null, extrasRuns: 0, totalRuns: 4,
    isLegal: true, isWicket: false, scoreAfter: 4, wicketsAfter: 0,
    oversAfter: "0.1", outcome: "four"
  };

  it("429 becomes rate_limited, template kept, retry later succeeds", async () => {
    const pool = await makePool();
    const seq = await addBall(pool);
    let calls = 0;
    const fetchFn = (async () => {
      calls += 1;
      if (calls === 1) return { ok: false, status: 429, json: async () => ({}) };
      return {
        ok: true,
        json: async () => ({
          candidates: [{ content: { parts: [{ text: JSON.stringify([{ seq, commentary: "Omkar Reef to Aarav Vale, FOUR runs. Score 4/0." }]) }] } }]
        })
      };
    }) as unknown as typeof fetch;
    const generator = createGeminiCommentaryGenerator({ apiKey: "test-key", fetchFn });
    let nowMs = Date.now();
    const { worker } = makeWorker(pool, generator, { nowFn: () => nowMs });

    const first = await worker.runOnce();
    expect(first).toMatchObject({ claimed: 1, applied: 0, rejected: 1 });
    expect((await ballRow(pool, seq)).commentary_source).toBe("template");
    expect((await jobRow(pool, seq)).last_error).toContain("ai_unavailable:rate_limited");
    expect((await jobRow(pool, seq)).last_error).not.toContain("test-key");

    nowMs += 60_000;
    expect((await worker.runOnce()).applied).toBe(1);
    expect((await ballRow(pool, seq)).commentary_source).toBe("ai");
  });

  it("timeout abort and non-JSON output get distinct categories", async () => {
    const timeoutFetch = (async (_url: string, init: any) => {
      await new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
      throw new Error("unreachable");
    }) as unknown as typeof fetch;
    const slow = createGeminiCommentaryGenerator({
      apiKey: "test-key", fetchFn: timeoutFetch, timeoutMs: 10
    });
    await expect(slow.generate([facts])).rejects.toMatchObject({
      name: "AiUnavailableError", kind: "timeout"
    });

    const garbageFetch = (async () => ({
      ok: true,
      json: async () => ({
        candidates: [{ content: { parts: [{ text: "not json at all" }] } }]
      })
    })) as unknown as typeof fetch;
    const garbage = createGeminiCommentaryGenerator({
      apiKey: "test-key", fetchFn: garbageFetch
    });
    await expect(garbage.generate([facts])).rejects.toMatchObject({
      name: "AiUnavailableError", kind: "malformed_response"
    });
  });

  it("partial batch: good line applies, hallucinated + wrong-player + missing retry", async () => {
    const pool = await makePool();
    const good = await addBall(pool, { runsBat: 4, scoreAfter: 4, legalBallsAfter: 1 });
    const hallucinated = await addBall(pool, { runsBat: 1, scoreAfter: 5, legalBallsAfter: 2 });
    const wrongPlayer = await addBall(pool, { runsBat: 2, scoreAfter: 7, legalBallsAfter: 3 });
    const missing = await addBall(pool, { runsBat: 0, scoreAfter: 7, legalBallsAfter: 4 });
    const generator = mockGenerator((batch) => [
      { seq: batch[0].seq, commentary: goodLine(batch[0]) },
      { seq: batch[1].seq, commentary: "Omkar Reef to Aarav Vale, his 99th run, scenes." },
      // Milan Cross is a seeded player not in this delivery.
      { seq: batch[2].seq, commentary: "Omkar Reef to Aarav Vale, Milan Cross applauds that." }
      // batch[3] deliberately omitted -> missing_line
    ]);
    const { worker, broadcasts } = makeWorker(pool, generator);
    const summary = await worker.runOnce();
    expect(summary).toMatchObject({ claimed: 4, applied: 1, rejected: 3 });
    expect((await ballRow(pool, good)).commentary_source).toBe("ai");
    for (const seq of [hallucinated, wrongPlayer, missing]) {
      expect((await ballRow(pool, seq)).commentary_source).toBe("template");
      expect((await jobRow(pool, seq)).status).toBe("pending");
    }
    expect((await jobRow(pool, hallucinated)).last_error).toContain("invented_number");
    expect((await jobRow(pool, wrongPlayer)).last_error).toContain("wrong_player");
    expect((await jobRow(pool, missing)).last_error).toBe("missing_line");
    expect(broadcasts.map((b) => b.seq)).toEqual([good]);
  });

  it("non-blocking: a hanging LLM never delays the next delivery", async () => {
    const pool = await makePool();
    await addBall(pool);
    let release: (value: unknown) => void = () => undefined;
    const hanging: CommentaryGenerator = {
      configured: true,
      unavailableReason: null,
      generate: () => new Promise((resolve) => { release = resolve; })
    };
    const { worker } = makeWorker(pool, hanging);
    const workerRun = worker.runOnce(); // deliberately not awaited
    // Give the worker a tick to claim + reach the hanging LLM call.
    await new Promise((resolve) => setTimeout(resolve, 50));

    const simulator = createSimulatorService({ pool });
    const published: number[] = [];
    const started = Date.now();
    const result = await simulator.tickAndPublish("demo", (ball) => {
      published.push(ball.seq);
    });
    expect(Date.now() - started).toBeLessThan(1000);
    expect(result.status).toBe("ball");
    expect(published).toHaveLength(1); // broadcast before LLM returned

    release([]);
    await workerRun;
  });

  it("startup log shows config with key yes/no only, never a value", () => {
    const line = commentaryStartupLog({
      provider: "gemini",
      model: "gemini-3.5-flash-lite",
      apiKeyConfigured: true,
      batchSize: 72,
      maxWaitMs: 180_000
    });
    expect(line).toContain("provider=gemini");
    expect(line).toContain("model=gemini-3.5-flash-lite");
    expect(line).toContain("apiKeyConfigured=yes");
    expect(line).toContain("batch=72");
    expect(commentaryStartupLog({
      apiKeyConfigured: false, batchSize: 12, maxWaitMs: 30_000
    })).toContain("apiKeyConfigured=no");
  });

  it("AiUnavailableError carries kind/status without provider payload", () => {
    const error = new AiUnavailableError("AI provider rate limit (HTTP 429)", "rate_limited", 429);
    expect(error.kind).toBe("rate_limited");
    expect(error.status).toBe(429);
  });
});
