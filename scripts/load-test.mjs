#!/usr/bin/env node
/**
 * Realtime load/replay verification (read-only, safe against prod).
 *
 * Usage:
 *   node scripts/load-test.mjs [baseUrl] [--clients 50] [--balls 5]
 *   BASE_URL=https://krikbuzz-live.onrender.com npm run load:test
 *
 * How it measures (and why the old version could lie):
 * 1. Connect N clients at the current seq and wait for
 *    replay_complete on EVERY client before measuring anything.
 *    Balls received during replay are history, not live deliveries,
 *    and their latency (now - createdAt) would be inflated.
 * 2. Catch-up barrier: clients finish replay at different lastSeq,
 *    and a ball can reach some clients live while others still
 *    replay. So wait until every client has seen the same maximum
 *    seq; that seq is the common baseline. Only balls received
 *    after the barrier are the measurement window, and any
 *    seq <= baseline arriving after it is unexpected (per-connection
 *    ordering means a genuine pre-baseline ball cannot still be in
 *    flight once the client has seen the baseline).
 * 3. Wait for K window balls (seq > baseline) on every client, then
 *    freeze each client's full window list — never slice(0, K), so
 *    extra deliveries fail instead of being hidden.
 * 4. Expected seqs come from independent REST truth, not from any
 *    client: GET /api/matches/demo/balls?since=<baseline>, first K
 *    seqs. If every client missed the same ball, this still catches
 *    it. Per client, missing / duplicate / out-of-order / unexpected
 *    (extra, or <= baseline) are all counted.
 * 5. Reconnect replay: drop client 0, wait for 2 balls past its
 *    lastSeq on an observer, reconnect with since=lastSeq and
 *    snapshot the replayed balls inside the replay_complete handler
 *    (so a live ball arriving right after cannot pollute the list).
 *    The full, unfiltered replayed list must exactly equal the
 *    missed seqs from REST truth bounded by replay_complete's
 *    lastSeq — extras and duplicates fail.
 *
 * Latency is reported for live-window balls only, as p50 / p95 /
 * max plus the count at or over 1000ms.
 *
 * Clock-skew limitation: latency is client receive time minus the
 * ball's stored createdAt, i.e. your clock vs the server's. Skew
 * between the two inflates or deflates every value (a client clock
 * behind the server can even produce negative latencies), so the
 * numbers are approximate. Run from a machine with an NTP-synced
 * clock and treat a result near the 1000ms threshold with care.
 *
 * PASS = every client got exactly the expected window, zero missed /
 * duplicates / disordered / unexpected, MAX latency < 1000ms (not
 * p95 — one slow delivery fails), replay exact. No auth, no writes,
 * no simulate calls. Any phase that cannot complete within
 * --timeout ms fails with what was missing instead of hanging.
 */
import WebSocket from "ws";
import {
  evaluatePass,
  expectedSeqsFromBalls,
  latencyStats,
  missedSeqsFromBalls,
  verifyClients,
  verifyReplay
} from "./load-test-lib.mjs";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? Number(args[i + 1]) : fallback;
};
const base = (args.find((a) => !a.startsWith("--") && !/^\d+$/.test(a)) ||
  process.env.BASE_URL || "http://localhost:4000").replace(/\/$/, "");
const CLIENTS = opt("clients", 50);
const BALLS = opt("balls", 5);
const TIMEOUT_MS = opt("timeout", 60_000);
const wsBase = base.replace(/^http/, "ws");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until cond(), fail fast on failCheck(), else time out loudly. */
async function waitFor(cond, label, detail = () => "", failCheck = () => null) {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!cond()) {
    const failure = failCheck();
    if (failure) throw new Error(`failed waiting for ${label}: ${failure}`);
    if (Date.now() > deadline) {
      throw new Error(
        `timeout (${TIMEOUT_MS}ms) waiting for ${label}` +
          (detail() ? ` — ${detail()}` : "")
      );
    }
    await sleep(50);
  }
}

async function fetchJson(path) {
  let res;
  try {
    res = await fetch(`${base}${path}`, {
      signal: AbortSignal.timeout(TIMEOUT_MS)
    });
  } catch (error) {
    throw new Error(`GET ${path} failed: ${error.message}`);
  }
  if (!res.ok) throw new Error(`GET ${path} returned HTTP ${res.status}`);
  return res.json();
}

async function fetchBallsSince(since) {
  const body = await fetchJson(`/api/matches/demo/balls?since=${since}`);
  if (!Array.isArray(body?.balls)) {
    throw new Error(
      `GET /api/matches/demo/balls?since=${since} did not return {balls:[...]}`
    );
  }
  return body.balls;
}

/**
 * One client, tracking replay and live phases separately. The phase
 * flips inside the replay_complete message handler, and the replayed
 * list is snapshotted in that same handler: messages are handled in
 * order, so the snapshot is exactly what the server replayed, with
 * no live ball able to slip in before a later poll copies it.
 */
function connect(since) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=${since}`);
    const state = {
      ws,
      phase: "replaying",
      replayBalls: [],
      replaySnapshot: null,
      replayLastSeq: null,
      liveBalls: [], // {seq, latencyMs}, only after replay_complete
      protocolErrors: [],
      closed: false
    };
    const connectTimer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`timeout (${TIMEOUT_MS}ms) connecting since=${since}`));
    }, TIMEOUT_MS);
    ws.on("message", (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        state.protocolErrors.push("non-JSON message");
        return;
      }
      if (msg.type === "ball") {
        if (!Number.isSafeInteger(msg.seq)) {
          state.protocolErrors.push(`ball with non-integer seq ${msg.seq}`);
          return;
        }
        if (state.phase === "replaying") {
          state.replayBalls.push(msg.seq);
        } else {
          state.liveBalls.push({
            seq: msg.seq,
            latencyMs: Date.now() - new Date(msg.createdAt).getTime()
          });
        }
      } else if (msg.type === "replay_complete") {
        if (state.phase !== "replaying") {
          state.protocolErrors.push("duplicate replay_complete");
          return;
        }
        state.replayLastSeq = msg.lastSeq;
        state.replaySnapshot = [...state.replayBalls];
        state.phase = "live";
      }
      // connected / leaderboard / chat / commentary / summary carry
      // no ball seq and are not part of this verification.
    });
    ws.on("open", () => {
      clearTimeout(connectTimer);
      resolve(state);
    });
    ws.on("error", (error) => {
      clearTimeout(connectTimer);
      if (state.phase === "replaying" && state.replaySnapshot === null) {
        reject(error);
      } else {
        state.protocolErrors.push(`socket error: ${error.message}`);
      }
    });
    ws.on("close", () => {
      state.closed = true;
    });
  });
}

const maxSeenSeq = (client, floor) =>
  Math.max(
    floor,
    client.replayLastSeq ?? floor,
    ...client.replayBalls,
    ...client.liveBalls.map((b) => b.seq)
  );

let clients = [];
let reconnected = null;

async function main() {
  if (!Number.isSafeInteger(CLIENTS) || CLIENTS < 2) {
    throw new Error(`--clients must be an integer >= 2, got ${CLIENTS}`);
  }
  if (!Number.isSafeInteger(BALLS) || BALLS < 1) {
    throw new Error(`--balls must be an integer >= 1, got ${BALLS}`);
  }
  if (!Number.isSafeInteger(TIMEOUT_MS) || TIMEOUT_MS < 1) {
    throw new Error(`--timeout must be a positive integer, got ${TIMEOUT_MS}`);
  }

  const card = await fetchJson("/api/matches/demo/scorecard");
  const startSeq = Math.max(0, ...(card.lastBalls ?? []).map((b) => b.seq));
  console.log(`base=${base} clients=${CLIENTS} balls=${BALLS} startSeq=${startSeq}`);

  // Phase 1: connect and complete initial replay on every client.
  clients = await Promise.all(
    Array.from({ length: CLIENTS }, () => connect(startSeq))
  );
  await waitFor(
    () => clients.every((c) => c.replaySnapshot !== null),
    `replay_complete on ${CLIENTS} clients`,
    () =>
      `still replaying: ${clients
        .map((c, i) => (c.replaySnapshot === null ? i : null))
        .filter((i) => i !== null)
        .join(",")}`,
    () => {
      const closed = clients.findIndex(
        (c) => c.closed && c.replaySnapshot === null
      );
      return closed >= 0 ? `client ${closed} closed during replay` : null;
    }
  );
  const replayLastSeqs = clients.map((c) => c.replayLastSeq);
  console.log(
    `initial replay complete: replayLastSeq min=${Math.min(...replayLastSeqs)} ` +
      `max=${Math.max(...replayLastSeqs)}`
  );

  // Phase 2: catch-up barrier to a common baseline. Each round takes
  // the maximum seq any client has seen; clients behind it are still
  // receiving pre-window balls. A new ball during the wait raises
  // the baseline and becomes pre-window too — it reached some
  // clients before the common start, so it cannot be measured
  // fairly. The loop ends between balls, with everyone level.
  let baseline;
  const barrierDeadline = Date.now() + TIMEOUT_MS;
  for (;;) {
    const seen = clients.map((c) => maxSeenSeq(c, startSeq));
    baseline = Math.max(...seen);
    if (seen.every((seq) => seq === baseline)) break;
    const closed = clients.findIndex((c) => c.closed);
    if (closed >= 0) {
      throw new Error(
        `client ${closed} closed during catch-up barrier ` +
          `(baseline=${baseline}, seen=${seen.join(",")})`
      );
    }
    if (Date.now() > barrierDeadline) {
      throw new Error(
        `timeout (${TIMEOUT_MS}ms) waiting for catch-up barrier: ` +
          `baseline=${baseline}, per-client max seq=${seen.join(",")}`
      );
    }
    await sleep(50);
  }
  // Synchronous from the final barrier check: no message can be
  // handled between it and recording where each window starts.
  const windowStart = clients.map((c) => c.liveBalls.length);
  console.log(`baseline=${baseline} (all clients level, measurement starts)`);

  // Phase 3: live window. Count only seq > baseline toward BALLS; a
  // seq <= baseline here stays in the frozen list and is reported
  // unexpected. Freeze the FULL window list before the REST fetch so
  // balls arriving during the fetch cannot become false extras.
  const windowBalls = (client, i) => client.liveBalls.slice(windowStart[i]);
  await waitFor(
    () =>
      clients.every(
        (c, i) =>
          windowBalls(c, i).filter((b) => b.seq > baseline).length >= BALLS
      ),
    `${BALLS} live balls (seq>${baseline}) on ${CLIENTS} clients`,
    () =>
      `per-client window counts=${clients
        .map(
          (c, i) =>
            windowBalls(c, i).filter((b) => b.seq > baseline).length
        )
        .join(",")}`,
    () => {
      const closed = clients.findIndex((c) => c.closed);
      return closed >= 0 ? `client ${closed} closed during live window` : null;
    }
  );
  const frozen = clients.map((c, i) => windowBalls(c, i).map((b) => ({ ...b })));

  // Independent truth for the expected window.
  const dbBalls = await fetchBallsSince(baseline);
  const { expected, dbCount, malformed } = expectedSeqsFromBalls(
    dbBalls,
    baseline,
    BALLS
  );
  console.log(
    `expected (REST since=${baseline}): ${expected.join(",")} ` +
      `(db balls after baseline=${dbCount})`
  );

  const { missed, duplicates, disordered, unexpected, perClient } =
    verifyClients(
      expected,
      frozen.map((balls) => balls.map((b) => b.seq)),
      baseline
    );
  perClient.forEach((result, i) => {
    if (!result.ok) {
      console.log(
        `client ${i} got=${frozen[i].map((b) => b.seq).join(",")} ` +
          `missing=${result.missing.join(",") || "-"} ` +
          `duplicates=${result.duplicates.join(",") || "-"} ` +
          `unexpected=${result.unexpected.join(",") || "-"} ` +
          `outOfOrder=${result.outOfOrderCount}`
      );
    }
  });

  const { count, p50, p95, maxLatency, atOrOver1000 } = latencyStats(
    frozen.flatMap((balls) => balls.map((b) => b.latencyMs))
  );
  const protocolErrors = clients.flatMap((c) => c.protocolErrors);
  const windowOk =
    expected.length === BALLS &&
    !malformed &&
    count === CLIENTS * BALLS &&
    protocolErrors.length === 0;
  if (!windowOk) {
    console.log(
      `window check failed: expectedLength=${expected.length}/${BALLS} ` +
        `dbMalformed=${malformed} deliveries=${count}/${CLIENTS * BALLS} ` +
        `protocolErrors=${protocolErrors.join("; ") || "-"}`
    );
  }
  console.log(`deliveries=${count} expected=${CLIENTS * BALLS} missed=${missed} duplicates=${duplicates} disorderedClients=${disordered} unexpected=${unexpected}`);
  console.log(`latency ms: p50=${p50} p95=${p95} max=${maxLatency} atOrOver1000=${atOrOver1000} (pass requires max < 1000)`);
  console.log("note: latency = client receive time minus server stored createdAt; client/server clock skew can inflate or deflate it (even negative), so values are approximate — use an NTP-synced client clock");

  // Phase 4: reconnect replay. Drop client 0, let at least 2 balls
  // past its lastSeq pass on the observer, reconnect since=lastSeq.
  const dropped = clients[0];
  const observer = clients[1];
  const lastSeen = maxSeenSeq(dropped, startSeq);
  const observerMark = observer.liveBalls.length;
  dropped.ws.close();
  await waitFor(
    () =>
      observer.liveBalls
        .slice(observerMark)
        .filter((b) => b.seq > lastSeen).length >= 2,
    `2 balls past lastSeq=${lastSeen} while client 0 disconnected`,
    () =>
      `observer seqs since disconnect=${observer.liveBalls
        .slice(observerMark)
        .map((b) => b.seq)
        .join(",") || "-"}`,
    () => (observer.closed ? "observer client closed" : null)
  );

  reconnected = await connect(lastSeen);
  await waitFor(
    () => reconnected.replaySnapshot !== null,
    "replay_complete after reconnect",
    () => `replayed so far=${reconnected.replayBalls.join(",") || "-"}`,
    () =>
      reconnected.closed && reconnected.replaySnapshot === null
        ? "reconnected client closed during replay"
        : null
  );
  // Full replayed list, exactly as snapshotted at replay_complete.
  // No filtering: extras and duplicates must fail, not disappear.
  const replayed = reconnected.replaySnapshot;
  const missedInfo = missedSeqsFromBalls(
    await fetchBallsSince(lastSeen),
    lastSeen,
    reconnected.replayLastSeq
  );
  const replayCheck = verifyReplay(missedInfo.missedSeqs, replayed);
  const replayOk =
    replayCheck.ok &&
    missedInfo.missedSeqs.length >= 2 &&
    !missedInfo.malformed &&
    reconnected.protocolErrors.length === 0;
  console.log(
    `reconnect replay: missed=${missedInfo.missedSeqs.join(",")} ` +
      `replayed=${replayed.join(",")} exact=${replayCheck.exact} ` +
      `replayLastSeq=${reconnected.replayLastSeq} ` +
      `missing=${replayCheck.missing.join(",") || "-"} ` +
      `duplicates=${replayCheck.duplicates.join(",") || "-"} ` +
      `unexpected=${replayCheck.unexpected.join(",") || "-"} ` +
      `outOfOrder=${replayCheck.outOfOrderCount}`
  );

  const pass = evaluatePass({
    missed,
    duplicates,
    disordered,
    unexpected,
    maxLatency,
    replayOk,
    windowOk
  });
  console.log(pass ? "LOAD TEST PASS" : "LOAD TEST FAIL");
  return pass ? 0 : 1;
}

let exitCode;
try {
  exitCode = await main();
} catch (error) {
  console.error(`LOAD TEST FAIL: ${error.message}`);
  exitCode = 1;
} finally {
  for (const client of clients) client.ws.close();
  reconnected?.ws.close();
}
process.exit(exitCode);
