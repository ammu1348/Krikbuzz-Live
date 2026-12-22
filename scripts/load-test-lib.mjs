/**
 * Pure verification logic for scripts/load-test.mjs.
 *
 * Kept free of sockets/fetch so the pass criteria are unit-testable
 * (tests/load-test-script.test.ts). The CLI owns all I/O; everything
 * that decides PASS/FAIL from observed sequences and latencies lives
 * here.
 *
 * Counting rules (all categories must be zero to pass):
 * - missing: expected seqs absent from the received list.
 * - duplicates: extra occurrences beyond the first of any seq.
 * - unexpected: received occurrences whose seq is not in the expected
 *   set, or is <= baseline when a baseline is given (a pre-window ball
 *   arriving in the live measurement window). Extra deliveries beyond
 *   the expected window are unexpected, never sliced away.
 * - out-of-order: adjacent strict descents (seq < previous seq).
 *   An equal adjacent pair is a duplicate, not out-of-order.
 */

export function arraysEqual(a, b) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * Verify one received sequence against the expected sequence.
 * `baseline` (optional): any received seq <= baseline is unexpected,
 * even if it somehow appears in `expected`.
 */
export function verifySequence(expected, got, baseline = null) {
  const expectedSet = new Set(expected);
  const gotSet = new Set(got);

  const missing = expected.filter((seq) => !gotSet.has(seq));

  const counts = new Map();
  for (const seq of got) counts.set(seq, (counts.get(seq) ?? 0) + 1);
  const duplicates = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([seq]) => seq);
  const duplicateCount = got.length - gotSet.size;

  const unexpectedSeqs = got.filter(
    (seq) => !expectedSet.has(seq) || (baseline !== null && seq <= baseline)
  );
  const unexpected = [...new Set(unexpectedSeqs)];

  let outOfOrderCount = 0;
  for (let i = 1; i < got.length; i += 1) {
    if (got[i] < got[i - 1]) outOfOrderCount += 1;
  }

  const exact = arraysEqual(expected, got);
  return {
    exact,
    // Exact equality is the pass condition; the categories above
    // explain *how* a non-exact sequence deviates.
    ok: exact && unexpectedSeqs.length === 0,
    missing,
    duplicates,
    duplicateCount,
    unexpected,
    unexpectedCount: unexpectedSeqs.length,
    outOfOrderCount,
    disordered: outOfOrderCount > 0
  };
}

/** Aggregate verifySequence over every client's received sequence. */
export function verifyClients(expected, clientSeqs, baseline = null) {
  const perClient = clientSeqs.map((got) =>
    verifySequence(expected, got, baseline)
  );
  return {
    ok: perClient.every((result) => result.ok),
    missed: perClient.reduce((sum, r) => sum + r.missing.length, 0),
    duplicates: perClient.reduce((sum, r) => sum + r.duplicateCount, 0),
    disordered: perClient.filter((r) => r.disordered).length,
    unexpected: perClient.reduce((sum, r) => sum + r.unexpectedCount, 0),
    perClient
  };
}

/**
 * Reconnect replay must be EXACTLY the missed seqs: full-array
 * equality, so an extra, duplicate, missing or reordered replayed
 * ball all fail. The replayed list is never filtered first.
 */
export function verifyReplay(missedSeqs, replayedSeqs) {
  const result = verifySequence(missedSeqs, replayedSeqs);
  return { ...result, ok: result.exact };
}

/**
 * Latency summary over live-window deliveries only.
 * Percentile method matches the original script: sorted values,
 * index floor(p/100 * n) clamped to the last element.
 */
export function latencyStats(latencies) {
  const sorted = [...latencies].sort((a, b) => a - b);
  if (sorted.length === 0) {
    return { count: 0, p50: null, p95: null, maxLatency: null, atOrOver1000: 0 };
  }
  const pct = (p) =>
    sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))];
  return {
    count: sorted.length,
    p50: pct(50),
    p95: pct(95),
    maxLatency: sorted[sorted.length - 1],
    atOrOver1000: sorted.filter((ms) => ms >= 1000).length
  };
}

/**
 * Overall pass criteria. MAX latency must be < 1000ms (not p95 — one
 * slow delivery fails); 999 passes, 1000 fails. `windowOk` carries
 * the independent-truth checks from the CLI (DB returned the full
 * expected window, no protocol errors, exact delivery count).
 */
export function evaluatePass({
  missed,
  duplicates,
  disordered,
  unexpected,
  maxLatency,
  replayOk,
  windowOk = true
}) {
  return (
    missed === 0 && duplicates === 0 && disordered === 0 &&
    unexpected === 0 &&
    maxLatency !== null && maxLatency < 1000 &&
    replayOk === true &&
    windowOk === true
  );
}

function ballSeqs(balls) {
  return (balls ?? []).map((ball) => ball?.seq);
}

function isStrictlyIncreasing(seqs) {
  return seqs.every(
    (seq, i) =>
      Number.isSafeInteger(seq) && (i === 0 || seq > seqs[i - 1])
  );
}

/**
 * Expected live-window seqs from the independent REST truth:
 * GET /api/matches/demo/balls?since=<baseline> returns {balls:[...]}
 * ascending, every ball after baseline. The window is the first
 * `count` of those. Slicing here defines the window from DB truth;
 * client deliveries are never sliced. `malformed` flags a DB
 * response that is not strictly increasing seqs all > baseline, and
 * fewer than `count` balls means the window cannot be verified.
 */
export function expectedSeqsFromBalls(balls, baseline, count) {
  const seqs = ballSeqs(balls);
  const malformed =
    !isStrictlyIncreasing(seqs) || seqs.some((seq) => seq <= baseline);
  return {
    expected: seqs.slice(0, count),
    dbCount: seqs.length,
    malformed
  };
}

/**
 * Missed seqs for the reconnect check, from REST truth bounded by
 * the server's replay cutoff: DB balls with lastSeen < seq <=
 * replayLastSeq. Balls committed after the replay cutoff
 * (seq > replayLastSeq) legitimately arrive live after
 * replay_complete, so they are not part of the missed set — but the
 * replayed list itself is compared unfiltered, so any extra ball
 * inside the replay still fails verifyReplay.
 */
export function missedSeqsFromBalls(balls, lastSeen, replayLastSeq) {
  const seqs = ballSeqs(balls);
  const malformed =
    !isStrictlyIncreasing(seqs) || seqs.some((seq) => seq <= lastSeen);
  return {
    missedSeqs: seqs.filter((seq) => seq <= replayLastSeq),
    dbCount: seqs.length,
    malformed
  };
}
