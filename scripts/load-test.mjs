#!/usr/bin/env node
/**
 * Realtime load/replay verification (read-only, safe against prod).
 *
 * Usage:
 *   node scripts/load-test.mjs [baseUrl] [--clients 50] [--balls 5]
 *   BASE_URL=https://krikbuzz-live.onrender.com npm run load:test
 *
 * Connects N WebSocket clients at the current seq, waits for K live
 * balls on every client, and reports delivery latency as p50 / p95 /
 * max plus the count of deliveries at or over 1000ms, missed /
 * duplicate / out-of-order counts, then verifies reconnect replay:
 * one client disconnects, misses balls, reconnects with
 * since=lastSeq and must receive exactly the missed seqs in order.
 *
 * Clock-skew limitation: latency is client receive time minus the
 * ball's stored createdAt, i.e. your clock vs the server's. Skew
 * between the two inflates or deflates every value (a client clock
 * behind the server can even produce negative latencies), so the
 * numbers are approximate. Run from a machine with an NTP-synced
 * clock and treat a result near the 1000ms threshold with care.
 *
 * PASS = every client got every ball, zero missed / duplicates /
 * disordered, MAX latency < 1000ms (not p95 — one slow delivery
 * fails), replay exact. No auth, no writes, no simulate calls.
 */
import WebSocket from "ws";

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

const card = await (await fetch(`${base}/api/matches/demo/scorecard`)).json();
const startSeq = Math.max(0, ...(card.lastBalls ?? []).map((b) => b.seq));
console.log(`base=${base} clients=${CLIENTS} balls=${BALLS} startSeq=${startSeq}`);

function connect(since) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${wsBase}/ws?matchId=demo&since=${since}`);
    const state = { ws, balls: [], latencies: [], replayDone: false };
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "ball") {
        state.balls.push(msg.seq);
        state.latencies.push(Date.now() - new Date(msg.createdAt).getTime());
      }
      if (msg.type === "replay_complete") state.replayDone = true;
    });
    ws.on("open", () => resolve(state));
    ws.on("error", reject);
  });
}
const waitFor = async (cond, label) => {
  const deadline = Date.now() + TIMEOUT_MS;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 100));
  }
};

const clients = await Promise.all(Array.from({ length: CLIENTS }, () => connect(startSeq)));
await waitFor(() => clients.every((c) => c.balls.length >= BALLS), `${BALLS} balls on ${CLIENTS} clients`);

const expected = clients[0].balls.slice(0, BALLS);
let missed = 0, duplicates = 0, disordered = 0;
for (const c of clients) {
  const got = c.balls.slice(0, BALLS);
  missed += expected.filter((s) => !got.includes(s)).length;
  duplicates += got.length - new Set(got).size;
  if (got.some((s, i) => i > 0 && s <= got[i - 1])) disordered += 1;
}
const lat = clients.flatMap((c) => c.latencies.slice(0, BALLS)).sort((a, b) => a - b);
const pct = (p) => lat[Math.min(lat.length - 1, Math.floor((p / 100) * lat.length))];
const maxLatency = lat[lat.length - 1];
const atOrOver1000 = lat.filter((ms) => ms >= 1000).length;
console.log(`deliveries=${lat.length} expected=${CLIENTS * BALLS} missed=${missed} duplicates=${duplicates} disorderedClients=${disordered}`);
console.log(`latency ms: p50=${pct(50)} p95=${pct(95)} max=${maxLatency} atOrOver1000=${atOrOver1000} (pass requires max < 1000)`);
console.log("note: latency = client receive time minus server stored createdAt; client/server clock skew can inflate or deflate it (even negative), so values are approximate — use an NTP-synced client clock");

// Reconnect replay: drop client 0, let 2 more balls pass on client 1,
// reconnect since=its last seq, expect exactly the missed seqs.
const dropped = clients[0];
const lastSeen = dropped.balls[dropped.balls.length - 1];
const observerMark = clients[1].balls.length;
dropped.ws.close();
await waitFor(() => clients[1].balls.length >= observerMark + 2, "2 balls while disconnected");
const missedSeqs = clients[1].balls.filter((s) => s > lastSeen);
const back = await connect(lastSeen);
await waitFor(() => back.replayDone, "replay_complete");
const replayed = back.balls.filter((s) => missedSeqs.includes(s));
const replayOk = JSON.stringify(replayed) === JSON.stringify(missedSeqs);
console.log(`reconnect replay: missed=${missedSeqs.join(",")} replayed=${replayed.join(",")} exact=${replayOk}`);

for (const c of clients) c.ws.close();
back.ws.close();
const pass = missed === 0 && duplicates === 0 && disordered === 0 && maxLatency < 1000 && replayOk;
console.log(pass ? "LOAD TEST PASS" : "LOAD TEST FAIL");
process.exit(pass ? 0 : 1);
