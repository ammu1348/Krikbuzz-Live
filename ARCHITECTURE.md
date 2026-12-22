# Krikbuzz Live — Architecture

## Overview

One Node.js service hosts everything: REST API, native WebSocket hub,
cricket simulator, AI commentary worker and the built React frontend.
PostgreSQL is the single source of truth; nothing important lives only in
server memory, so a restart recovers from the database.

```mermaid
flowchart LR
    Fan[Fan browser] -->|HTTPS REST| Server[Node server]
    Fan <-->|WSS /ws| Server
    Server --> Sim[Simulator tick every 2.5s]
    Sim -->|transaction: ball + state| DB[(PostgreSQL)]
    Sim -->|broadcast after commit| Hub[WS hub: rooms + replay]
    Hub --> Fan
    Server --> Worker[Commentary worker]
    Worker -->|batch claim| DB
    Worker -->|structured JSON| LLM[Gemini / Groq]
```

## Authentication flow

1. Signup validates input with Zod, hashes the password with bcrypt
   (12 salt rounds) and inserts the user with role `fan`. Any role sent
   by the client is ignored.
2. Login compares the bcrypt hash. Unknown email and wrong password
   return the same 401 message, and a dummy hash comparison keeps timing
   similar.
3. The server signs a JWT (HS256, expiry from `JWT_EXPIRES_IN`) carrying
   user id, email and role.
4. Protected routes verify the Bearer token on the server; admin routes
   additionally check the role from the verified token, never the body.
5. Admin accounts exist only through `npm run seed:admin`, which reads
   `ADMIN_EMAIL` / `ADMIN_PASSWORD` from environment variables.

## Database design

- `users` — unique email enforced by the database; role check constraint.
- `matches`, `match_games`, `innings`, `players` — fictional seeded teams;
  `game_no` identifies each simulated match cycle.
- `balls` — every delivery. `seq` is a `BIGSERIAL`, monotonic across
  games, innings and restarts. Rolled-back transactions can leave gaps,
  so replay always queries `seq > since ORDER BY seq` and never assumes
  increments of exactly 1. Index on `(match_id, seq)` makes replay fast.
- `simulator_state` — one row per match holding current game, innings,
  striker, bowler and score, plus a lease so only one simulator instance
  produces deliveries. The simulator and prediction submission lock this
  same row, which serializes the prediction-vs-over-start race.
- `predictions` — unique `(user_id, match_id, game_no, innings_no, over_no)`;
  settlement updates only unsettled rows, so it is idempotent. A partial
  over (innings ends mid-over) settles on actual runs scored.
- `chat_messages` — approved messages only. Blocked content is never
  stored; `moderation_events` keeps counts for admin stats.
- `commentary_jobs` — pending/failed AI work only; rows are deleted after
  success. The final line lives on the ball with `commentary_source`
  (`ai`, `template` or `pending`) so AI and fallback are distinguishable.

```mermaid
erDiagram
    users ||--o{ predictions : makes
    users ||--o{ chat_messages : sends
    matches ||--o{ match_games : cycles
    match_games ||--o{ innings : has
    matches ||--o{ balls : records
    balls ||--o| commentary_jobs : queued
    matches ||--|| simulator_state : drives
```

## Simulator and scorecard (Phase 2 — verified on laptop, pushed)

Every 2.5 seconds (`SIMULATOR_INTERVAL_MS`) the auto simulator ticks,
whether or not any client is connected, and ticks never overlap. One
tick is one transaction: lock the `simulator_state` row
(`SELECT ... FOR UPDATE`), check the lease (another live instance owns
the simulator -> skip) and the optimistic `version`, run the pure
cricket engine (`server/src/simulator/engine.ts`: weighted outcomes,
legal-ball accounting for wides/no-balls, strike rotation, batting
order, bowler rotation with max 4 overs and no consecutive overs,
innings/target/chase/tie logic, new `game_no` cycle with `seq` still
increasing), insert the ball with immediate template commentary, insert
a pending `commentary_jobs` row, update innings/game/state rows, then
commit; only then do callers broadcast the ball through the Phase 3
WebSocket hub. Bowler workloads and
deliveries-in-over are re-derived from persisted balls each tick, so a
server restart recovers exactly from the database. The admin
`POST /api/matches/:id/simulate` endpoint uses the same tick path for
exactly one ball and cannot pause the demo.

Scorecards are always calculated deterministically from persisted balls
(batting card, bowling figures incl. maidens, extras, fall of wickets,
partnership, run rates); an LLM never calculates scores.
Simplifications (wide = 1 run/no strike change, no free-hit, generic
dismissal types, alternating team batting first) are documented in the
README.

## WebSocket replay (Phase 3 v2 — verified on laptop, pushed)

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server
    participant DB as PostgreSQL
    C->>S: connect /ws?matchId=demo&since=120
    S->>S: register connection in replay mode, buffer live events
    S->>DB: SELECT balls WHERE seq > 120 ORDER BY seq
    S->>C: historical balls in order
    S->>C: flush buffered live balls, duplicates removed by seq
    S->>C: live mode
```

The client tracks the last processed `seq` (`client/src/lib/liveFeed.ts`),
ignores duplicates, and if it ever sees a jump it re-fetches
`GET /api/matches/:id/balls?since=lastSeq` with no limit (the contract
returns all missed balls; the repository pages internally in batches of
500 and an explicit `limit` is honoured exactly). Because sequence gaps
are legal, a jump triggers verification, not panic: the REST response is
authoritative. The jump ball is applied only when the recovery page is
complete (contains the triggering seq). On failure or an incomplete
page, `lastSeq` never advances and nothing is applied; after bounded
retries the client reconnects with `since=lastSeq` and server replay
redelivers the gap in order.

Ordered broadcasting: the database row lock serializes commits, but an
admin tick and an auto-loop tick could still broadcast out of order if
one was delayed between commit and broadcast. Both paths therefore use
`tickAndPublish`, a shared promise-chain mutex that makes
commit+broadcast atomic relative to each other, so broadcast order
always equals seq order. A hub-side ordering buffer was rejected:
rolled-back transactions leave legal seq gaps, so waiting for "the next
seq" could stall forever on a seq that will never exist.

Latency: each tick records a monotonic commit timestamp immediately
after `COMMIT`; the 50-client test asserts every delivery arrives
within 1 second of commit (local pg-mem/loopback runs: max 34.7ms,
250 deliveries, missed 0, duplicates 0). Graceful shutdown
stops the loop (waiting for any in-flight tick), releases the simulator
lease if this instance owns it (bounded 3s timeout, failure only logs),
then closes the hub and pool — a restart ticks immediately instead of
waiting for lease expiry.

Implementation notes (`server/src/realtime/hub.ts`): upgrade requests are
validated before acceptance — missing `matchId` or a non-integer/negative
`since` gets HTTP 400, an unknown match gets 404, and other paths are
destroyed. Clients join a per-match room. Replay pages the database in
batches of 500 so a long-absent client catches up without loading every
ball into memory; live balls arriving during replay are buffered (capped)
and flushed deduplicated by `seq`, and broadcasts skip
`seq <= lastSentSeq`, which also covers a ball read during replay whose
broadcast lands after the connection went live. A 30-second ping/pong
heartbeat terminates dead (half-open) clients, and a client whose unsent
buffer exceeds ~1 MB is closed as a slow consumer — safe because
reconnect replay from its last `seq` loses nothing. The client reconnects
with bounded exponential backoff plus jitter and shows Live /
Reconnecting / Disconnected status. Known limitation: rooms live in one
process's memory, so multi-instance fan-out needs the Redis pub/sub
scaling path below; a single instance is the deployment target.

## Predictions (Phase 4 — verified on laptop, pushed)

Any authenticated user (fan or admin) predicts the run bucket
(`0-5`, `6-10`, `11+`) of the immediate upcoming over only — the
successor of the latest over with a persisted delivery (before the
first ball: over 1; mid-over: the next over; between overs: the over
about to start; over 20 of innings 1: innings 2 over 1; over 20 of
innings 2 or after completion: innings 1 over 1 of the next game
cycle; innings break: innings 2 over 1), with `game_no` stamped from
server state, never the client. Arbitrary future overs are rejected
with 409 naming the open over. The window is computed from persisted
balls inside the locked submission transaction, and an over is locked
as soon as any delivery row exists for it — a first-delivery wide or
no-ball locks it even though the legal-ball count does not move, so
"over started" is never derived from legalBalls modulo 6. The
frontend renders `GET /predictions/window` (server-computed) and
refreshes it after ball bursts and on 409; it never re-derives the
window. One prediction per user per
`(match, game, innings, over)`, enforced by the database unique
constraint; duplicates and locked overs return 409.

Locking race: submission runs inside the simulator's in-process tick
mutex (`withTickLock`, the same mutex that serializes commit+broadcast)
and locks the `simulator_state` row (`SELECT ... FOR UPDATE`) in its
transaction — the same row every tick locks. Whichever side goes
second re-reads state and validates against it, so a prediction is
never accepted for an over whose first ball already committed. The
mutex covers the single-process deployment (and is what the race test
exercises, since pg-mem does not block on row locks); the row lock is
the cross-process guard on real PostgreSQL.

Settlement is inside the tick transaction, atomic with the ball that
completes the over (6 legal balls) or ends the innings mid-over
(all out, target reached, overs done): actual runs including extras,
correct bucket 10, adjacent 3, otherwise 0, `actual_runs` recorded
(migration 002). The `points IS NULL` guard makes re-settlement a
no-op. Void rule: a prediction for the immediate over of an innings that ends
before that over starts settles void at 0 with `actual_runs` null, so nothing pends
forever and the leaderboard never hangs. After commit, the publish
path broadcasts the ball first and then `{"type":"leaderboard",...}`
(only when that ball settled something), inside the same mutex, so
ordering is guaranteed. Leaderboard: users with at least one settled
prediction, top 100, total points desc, correct count desc, user id
asc, sequential ranks. `GET /predictions/me` returns the caller's own
history across game cycles.

## Fan chat + moderation (Phase 5 — verified on laptop, pushed)

`POST /api/matches/:id/chat {text}` (any logged-in user) and public
`GET /api/matches/:id/chat` (last 100 approved, oldest first,
`?limit=1..100`). Send order: auth (401) -> Zod validation, trimmed
1-500 chars (400) -> match exists (404) -> per-user rate limit,
5 messages/10 seconds (429 with `Retry-After`) -> word-list check ->
LLM moderation -> persist -> WebSocket broadcast
`{"type":"chat","message":{...}}` to the match room. Only approved
messages are inserted into `chat_messages` (with `game_no` from
server state and the author name joined from `users`) or broadcast;
blocked text is stored nowhere, and `moderation_events` keeps only
the reason (`word_list`, `llm_<category>`, `moderation_unavailable`)
for admin stats. No new migration was needed: the Phase 1 schema
already had both tables.

Word list (`server/src/chat/moderation.ts`): a modest deterministic
list of obvious English/Hinglish abuse, matched on whole normalized
tokens (lowercase, accent-stripped, leetspeak undone, repeated
letters squeezed, spaced-out letters joined) — never substrings, so
"class"/"assassin" style traps pass. A hit returns 422 without
spending LLM quota. LLM step: Gemini `generateContent` (provider,
model and key from `LLM_PROVIDER`/`LLM_MODEL`/`LLM_API_KEY`, default
model `gemini-3.5-flash-lite`, key sent as the `x-goog-api-key`
header, server-only), 6s `AbortController` timeout, temperature 0,
JSON-only verdict `{allowed, category}` validated with Zod. The fan
text travels as a JSON-encoded `{"message": ...}` data value under a
separate system instruction that names it untrusted, so
instruction-like text inside a message cannot approve itself.
Abusive verdict -> 422. No key, unsupported provider, timeout, HTTP
error (including quota), malformed or inconsistent verdict ->
moderation unavailable -> 503 fail-closed: nothing persisted, nothing
broadcast, never silently approved. Other providers (e.g. Groq) can
be added behind the same `ChatModerator` interface; until then they
also fail closed. The Gemini call itself now lives in the shared
structured-JSON client `server/src/ai/gemini.ts` (Phase 6), reused by
moderation, commentary and Ask with identical key handling.

Pool resilience (`server/src/db/pool.ts`): an `error` listener on
the pg pool logs idle-client and checked-out-client connection
drops (e.g. Neon resetting a socket) instead of letting Node crash on the unhandled
'error' event; the pool discards the dead client and reconnects on
the next query. `keepAlive` is enabled and
`connectionTimeoutMillis` is 10s so a stalled database fails fast.

Rate-limit counting: the slot is recorded before moderation runs (so
parallel sends cannot race past it) and counts whether the message
is approved or blocked — otherwise abuse could probe without limit.
A 503 is the one refund: the user did nothing wrong and must be able
to retry after the outage. Validation/auth/match failures happen
before the limiter and never consume budget. The limiter is
in-process memory like the auth limiter: correct for the
single-instance deployment, and a shared store (Redis) is the
documented multi-instance path. Client: history loads over REST,
live messages append over the existing WebSocket, merged and
deduplicated by message id; text renders as React text only (never
HTML); 422/429/503 show honest errors and keep the draft for
edit/retry.

## AI commentary + Ask the Match (Phase 6 — verified on laptop, pushed)

Shared client (`server/src/ai/gemini.ts`): one Gemini
`generateContent` structured-JSON call pattern for moderation,
commentary and Ask — key in the `x-goog-api-key` header (server-only,
never in the URL), untrusted text as JSON data under a separate
system instruction, `AbortController` timeout, Zod validation by the
caller. Every failure (no key, unsupported provider, timeout, HTTP
error incl. quota, malformed JSON) throws `AiUnavailableError`;
callers decide the fallback. The LLM is never trusted for
authoritative numbers anywhere.

Commentary worker (`server/src/ai/commentary.ts`): the tick already
stores a labelled template line and a pending `commentary_jobs` row
per ball, so the feed never waits. The worker polls (default 5s,
`COMMENTARY_POLL_MS`), single-flight, and flushes a batch when it is
full or the oldest ready job has waited long enough. Quota math:
34,560 balls/day at 2.5s/ball; default batch 72 or 180s
(`COMMENTARY_BATCH_SIZE` / `COMMENTARY_MAX_WAIT_MS`) is ~480 LLM
calls/day with up to ~3 minutes Template->AI delay. Lower values
trade quota for speed in a demo. Chat moderation and Ask share the
same provider quota. `COMMENTARY_MODEL` optionally overrides
`LLM_MODEL` for commentary only. Claims run in a transaction with
`FOR UPDATE SKIP LOCKED` on PostgreSQL (two workers never claim the
same seq; pg-mem lacks SKIP LOCKED so tests claim with plain
`FOR UPDATE`, still correct); `processing` jobs stale over 2 minutes
are reclaimable after a crash. Facts per ball come from the
persisted row (names, outcome, runs, score, wickets, overs); the
model returns a JSON array `[{seq, commentary}]` (20s timeout).
Validation per line: seq in batch (duplicates first-wins, foreign
seqs ignored), 10-180 chars, every number in the line must be in
that ball's facts (a decimal only as the exact overs notation), and
no known player outside the delivery may be named. Applied lines
update the ball only where `commentary_source <> 'ai'` (idempotent),
delete the job, and broadcast
`{"type":"commentary","seq":...,"source":"ai"}`; the client updates
in place and badges each ball AI or Template. Rejected/malformed/
unavailable batches keep the template, retry with exponential
backoff (30s doubling, cap 10min), and after 3 attempts mark the
job `failed` with `last_error` — never silently skipped. No key:
jobs stay pending, one log line, template lines keep serving. The
worker catches all errors and stops gracefully on shutdown.

Ask (`server/src/ai/ask.ts`): `POST /api/matches/:id/ask {question}`
-> `{answer}`, guest-accessible, 20/min per IP, Zod 1-300 chars,
404 unknown match. Injection/secret-extraction patterns are refused
deterministically before any model call. Otherwise the LLM
classifies into an allowlisted intent (current_score,
target_and_required_rate, top_scorer, best_bowler, last_over,
partnership, leaderboard_top, recent_wickets, unsupported) plus
Zod-validated params (innings/over); it never sees the score, writes
SQL, or supplies numbers. Answers are built deterministically from
the scorecard (derived from persisted balls), the leaderboard query,
and parameterized SQL for the last over. LLM unavailable/malformed
falls back to a deterministic keyword router; an LLM "unsupported"
verdict is respected. Unsupported answers honestly list what Ask can
answer. No new migration and no new dependencies were needed for
Phase 6: the Phase 1 schema already had `commentary_jobs` and the
commentary columns.

## Premium UI (Phase 7 — built, pending laptop verification)

The client is split into `pages/` (Home, Match, Leaderboard, Auth,
Admin), `components/` (header/nav, score, recent balls, prediction,
leaderboard, Ask and chat panels), `hooks/useLiveMatch` (the single
shared WebSocket connection with the Phase 3 gap-recovery rules,
unchanged) and `lib/` (History-API router, theme, API/session
helpers, live-feed tracker). Routing is hand-rolled on the History
API — five known paths, real `href`s, `popstate` for Back/Forward,
no react-router dependency. Deep links work because the production
Express server serves `index.html` as the SPA fallback (API 404s
still return JSON) and Vite's dev server does the same.

Theme is CSS variables switched by `data-theme` on `<html>`; an
inline script in `index.html` applies the stored or
`prefers-color-scheme` theme before first paint, and the toggle
persists to `localStorage`. Tailwind colour names read the
variables, so components never branch on theme.

`GET /api/admin/metrics` (admin role only) returns plain
`COUNT(*)` values in one query — balls, games, users, predictions
(total and settled), chat messages, moderation events,
commentary jobs pending/processing/completed/failed (completed =
AI lines applied, job row deleted on success) with the last error
category only, and AI vs template commentary counts — plus `connectedFans`, the realtime hub's live WebSocket
client count at request time, and `simulatorLive` from server
configuration. No latency or health numbers are fabricated.
Match-page tabs are hash routes (`#commentary`, `#scorecard`,
`#predictions`, `#chat`, `#ask`) on top of the History-API router,
Stadium backdrops are AI-generated photographs stored locally in
`client/public/images/` (wide + portrait WebP, copied to `dist` by
Vite and served by the same server); crests/logo are original
inline SVG (`components/art.tsx`). The headline score is patched
client-side from each WebSocket ball event the moment it arrives,
so the scoreboard never waits on the coalesced scorecard refetch;
the commentary list keeps 144 deliveries (two 72-ball batches,
~6 min) so batched AI lines remain visible when they replace
template lines — a 60-ball window was smaller than one batch
(Step 7B root cause) — and history is re-merged after reconnect
so replacements applied while disconnected still upgrade labels. The admin
page also exposes the Phase 2 simulate-one-ball endpoint; there is
no pause/stop control anywhere in the UI.

## Safety: always-live demo

Admin simulation controls can add a delivery but cannot pause the demo
unless `ALLOW_SIMULATOR_PAUSE=true` is deliberately set outside
evaluation. The default is `false`.

## Deployment and scaling

One Render web service (Singapore, `render.yaml` blueprint) plus Neon
PostgreSQL (Singapore). The single Node process serves the REST API,
the native WebSocket feed and the built React frontend same-origin
(no CORS in production), binds `0.0.0.0:$PORT`, trusts one proxy hop,
and shuts down gracefully on SIGTERM (simulator stop, owner-checked
lease release, WebSocket close, bounded HTTP drain) so Render
deploys hand over cleanly. Hashed frontend assets are cached
immutable for a year; `index.html` is `no-cache`; SPA deep links
(`/auth`, `/match/demo`, `/leaderboard`, `/admin`) fall back to the
app shell while unknown `/api` routes stay JSON 404.

Migrations run idempotently on every boot (`schema_migrations`
tracking, one transaction per file), so deploys need no manual
database step; the admin account is upserted from `ADMIN_*` env vars
when present. Secrets exist only as dashboard env vars
(`sync: false` in the blueprint), never in the repo, and env
validation fails fast naming the variable without echoing values.
`GET /api/health` is deliberately DB-independent — it is Render's
health check, and a transient database blip must not restart-loop
the service; database/simulator health shows in Admin metrics.
The pool is capped at 5 connections for the single instance on Neon
free tier, and `sslmode=require` connection strings are normalised
to explicit `verify-full`.

Single-instance safety: the simulator holds a DB lease (only the
lease owner ticks; owner-checked release on shutdown) and the
commentary worker claims jobs with `FOR UPDATE SKIP LOCKED`, so an
accidental second instance cannot double-generate balls or
commentary. `autoDeploy` is off during evaluation — deploys are
manual so a push never restarts the live demo unexpectedly.

Free tiers are a known risk: Render Free sleeps after 15 minutes
idle (match pauses in time, resumes from persisted state on wake;
seq never gaps) and shares 750 instance-hours per workspace per
month; Neon Free allows 100 CU-hours while continuous 2.5-second
writes at minimum compute need roughly 186 CU-hours per month, so
the database can suspend around day 16-17. `DEPLOYMENT.md` documents
the options honestly; no paid service is purchased without explicit
approval, and upgrading needs no code change. Deployment
verification is scripted and read-only: `npm run smoke` and
`npm run load:test` (50 WebSocket clients, delivery latency,
missed/duplicate/order checks, reconnect replay).

Scaling path: stateless API instances behind a load balancer, Redis
pub/sub for cross-instance WebSocket fan-out, a single leased simulator
writer, shared rate limiting, and read replicas for replay queries. The
first bottleneck at very large fan counts is WebSocket fan-out bandwidth,
not the database.
