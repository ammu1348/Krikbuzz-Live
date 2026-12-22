import { describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import path from "node:path";
import { runMigrations } from "../server/src/db/migrate";
import type { DbPool } from "../server/src/db/pool";
import {
  createCommentaryWorker,
  createGeminiCommentaryGenerator,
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
