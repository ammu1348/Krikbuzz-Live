# Krikbuzz Live — Architecture

## Overview

One Node.js service hosts everything: REST API, native WebSocket hub,
cricket simulator, AI commentary worker and (in production) the built
React frontend. Live: https://krikbuzz-live-30t5.onrender.com ·
Repo: https://github.com/ammu1348/Krikbuzz-Live
PostgreSQL is the single source of truth for durable state (match,
balls, users, predictions, chat, commentary jobs), so a restart
recovers from the database. Only ephemeral state is process-local:
WebSocket rooms/buffers, the tick mutex and the in-memory rate
limiters — all safe to lose because clients replay from their last
`seq` and durable records are already committed.

```mermaid
flowchart LR
    Fan["Fan / guest browser<br/>React SPA (client/src)"]
    Admin["Admin browser<br/>same SPA, admin role"]
    subgraph Node["One Node.js process (Render, Singapore)"]
        Static["Express static + SPA fallback<br/>built frontend, same origin"]
        REST["Express REST API<br/>auth · matches · predictions<br/>chat · Ask · admin metrics"]
        Hub["Native ws hub<br/>per-match rooms in memory<br/>replay + live broadcast"]
        Sim["Simulator loop (scheduled 2.5s while awake) + tick<br/>tickAndPublish mutex"]
        Worker["AI commentary worker<br/>poll 5s, batch 72 / 180s"]
        AISvc["Chat moderation + Ask<br/>shared Gemini JSON client"]
    end
    DB[("Neon PostgreSQL (Singapore)<br/>balls.seq BIGSERIAL · simulator_state<br/>users · predictions · chat · jobs")]
    Gemini["Google Gemini<br/>generateContent, server-only key"]
    Fan -->|"HTTPS: pages + REST"| Static
    Fan -->|"HTTPS REST"| REST
    Admin -->|"HTTPS REST + Bearer JWT"| REST
    Fan <-->|"WSS /ws?matchId=demo&since=lastSeq<br/>ball · chat · leaderboard · commentary"| Hub
    Sim -->|"one transaction per delivery<br/>ball + template + job + settlement"| DB
    Sim -->|"broadcast only after COMMIT"| Hub
    REST <-->|"parameterized SQL"| DB
    Hub -->|"replay: seq greater than since, pages of 500"| DB
    Worker -->|"claim jobs, apply validated AI lines"| DB
    Worker -->|"ball facts as JSON data"| Gemini
    AISvc -->|"moderation verdict / Ask intent only"| Gemini
    Worker -->|"type=commentary, source=ai"| Hub
    REST -->|"approved chat only"| Hub
```

## Authentication flow

1. Signup validates input with Zod, hashes the password with bcryptjs
   (cost 12; passwords over 72 UTF-8 bytes are rejected, never truncated) and inserts the user with role `fan`. Any role sent
   by the client is ignored.
2. Login compares the bcrypt hash. Unknown email and wrong password
   return the same 401 message, and a dummy hash comparison keeps timing
   similar.
3. The server signs a JWT (HS256, expiry from `JWT_EXPIRES_IN`) carrying
   user id, email and role.
4. Protected routes verify the Bearer token on the server; admin routes
   additionally check the role from the verified token, never the body.
5. Admin accounts are never created by public signup. They are created
   only out-of-band from environment variables: `npm run seed:admin`,
   or the idempotent boot-time upsert in `server/src/index.ts` when
   `ADMIN_EMAIL` / `ADMIN_PASSWORD` are set (each boot resets the admin
   password to the env value). The WebSocket feed itself is public
   (guest-readable, like scorecard/chat history/Ask); only writes and
   admin routes require a token.

```mermaid
flowchart TD
    Signup["POST /api/auth/signup<br/>auth limiter 30 / 15 min / IP, shared with login"]
    Signup --> ZodS{"Zod valid?<br/>name, email, password 8+ chars<br/>and at most 72 UTF-8 bytes"}
    ZodS -->|no| E400["400 validation error"]
    ZodS -->|"yes, any client-sent role is stripped"| Hash["bcryptjs hash, cost 12"]
    Hash --> InsertFan["INSERT user with role=fan<br/>unique email in DB"]
    InsertFan -->|duplicate email| E409["409 Email already registered"]
    InsertFan -->|created| JWT["Sign JWT HS256<br/>sub + email + role<br/>expiry JWT_EXPIRES_IN, default 7d"]
    Login["POST /api/auth/login<br/>same shared auth limiter"] --> Find["Find user by email"]
    Find --> Compare["bcrypt compare<br/>dummy cost-12 hash if email unknown"]
    Compare -->|unknown email or wrong password| E401a["401, same message either way"]
    Compare -->|match| JWT
    JWT --> Client["Client sends Authorization: Bearer token"]
    Client --> RequireAuth{"requireAuth:<br/>Bearer present and JWT verifies<br/>HS256 only, not expired?"}
    RequireAuth -->|no| E401["401"]
    RequireAuth -->|"yes, role from verified token<br/>admin stays admin, anything else fan"| RBAC{"Route needs admin?<br/>simulate · admin status · admin metrics"}
    RBAC -->|"no: predictions + chat<br/>fan and admin both allowed"| OK["Handler runs"]
    RBAC -->|yes| RoleCheck{"token role = admin?"}
    RoleCheck -->|no| E403["403 Forbidden"]
    RoleCheck -->|yes| OK
    Seed["ADMIN_EMAIL / ADMIN_PASSWORD env<br/>seed:admin or boot upsert"] --> AdminRow["Upsert user with role=admin<br/>never via public signup"]
```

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
  stored; `moderation_events` keeps only the reason
  (`word_list`, `llm_<category>`, `moderation_unavailable`), never text.
- `commentary_jobs` — `pending` / `processing` / `failed` AI work only;
  rows are deleted after success. The line lives on the ball with
  `commentary_source`: the tick always inserts `template`, the worker
  later flips it to `ai` (`pending` is only the schema default and is
  not produced by the tick), so AI and fallback are distinguishable.

```mermaid
erDiagram
    users ||--o{ predictions : makes
    users ||--o{ chat_messages : sends
    users |o--o{ moderation_events : "reason only, no text"
    matches ||--o{ match_games : "game_no cycles"
    match_games ||--o{ innings : has
    matches ||--o{ balls : records
    matches ||--o{ predictions : "for over of game/innings"
    matches ||--o{ chat_messages : has
    matches ||--o{ moderation_events : has
    matches ||--|| simulator_state : "one locked row, lease + version"
    balls ||--o| commentary_jobs : "pending/processing/failed, deleted on success"
    players ||--o{ balls : "batter / non-striker / bowler / dismissed"
```

## Simulator and scorecard (Phase 2 — verified on laptop, pushed)

While the server process is awake, the auto simulator ticks on a
scheduled 2.5-second interval (`SIMULATOR_INTERVAL_MS`) — a target
cadence, not an exact guarantee: tick work, database latency and
free-tier sleep (which pauses the match entirely) can delay or
pause deliveries,
whether or not any client is connected, and ticks never overlap. One
tick is one transaction: lock the `simulator_state` row
(`SELECT ... FOR UPDATE`), check the lease (another live instance owns
the simulator -> skip), run the pure
cricket engine (`server/src/simulator/engine.ts`: weighted outcomes,
legal-ball accounting for wides/no-balls, strike rotation, batting
order, bowler rotation with max 4 overs and no consecutive overs,
innings/target/chase/tie logic, new `game_no` cycle with `seq` still
increasing), insert the ball with immediate template commentary, insert
a pending `commentary_jobs` row, settle predictions if the ball
completed an over or ended the innings, update innings/game/state rows
(the state update carries the optimistic `version` check), then
commit; only then do callers broadcast the ball through the Phase 3
WebSocket hub. Bowler workloads and
deliveries-in-over are re-derived from persisted balls each tick, so a
server restart recovers exactly from the database. The admin
`POST /api/matches/:id/simulate` endpoint uses the same tick path for
exactly one ball and cannot pause the demo.

```mermaid
sequenceDiagram
    participant Loop as Simulator loop (scheduled 2.5s) / admin simulate
    participant Mutex as tickAndPublish mutex
    participant Tick as Simulator tick
    participant DB as PostgreSQL
    participant Hub as WS hub
    participant Fans as Fan browsers
    Loop->>Mutex: tickAndPublish(demo, publishBall)
    Note over Loop,Mutex: Loop never overlaps itself - a beat during an in-flight tick is skipped. Admin simulate uses the same path for exactly one ball.
    Mutex->>Tick: tick() serialized with predictions and other ticks
    Tick->>DB: BEGIN, SELECT simulator_state FOR UPDATE
    alt another live instance holds the 30s lease
        Tick->>DB: ROLLBACK, skipped lease_held_by_other
    else lease free, expired, or owned here
        Tick->>DB: read players, derive bowler workloads and deliveries-in-over from persisted balls
        Tick->>Tick: pure engine applyDelivery - weighted outcome, extras, strike, wickets, innings/game transitions
        Tick->>DB: insert game/innings rows if a transition started them
        Tick->>DB: INSERT ball with template commentary, seq from BIGSERIAL
        Tick->>DB: INSERT commentary_jobs pending for that seq
        opt over complete or innings ended
            Tick->>DB: settle predictions in this same transaction
        end
        Tick->>DB: UPDATE simulator_state, version = version + 1 WHERE version = read version, renew lease
        alt version conflict, 0 rows updated
            Tick->>DB: ROLLBACK, skipped version_conflict
        else committed
            Tick->>DB: COMMIT
            Tick-->>Mutex: ball + settledCount, committedAtMs after COMMIT
            Mutex->>Hub: publishBall - only now, never before commit
            Hub->>Fans: type=ball in ascending seq order
            opt settledCount greater than 0
                Mutex->>DB: leaderboard query
                Mutex->>Hub: broadcastLeaderboard after the ball
                Hub->>Fans: type=leaderboard
            end
        end
    end
```

Scorecards are always calculated deterministically from persisted balls
(batting card, bowling figures incl. maidens, extras, fall of wickets,
partnership, run rates); an LLM never calculates scores.
Simplifications (wide = 1 run/no strike change, no free-hit, generic
dismissal types, alternating team batting first) are documented in the
README.

## WebSocket replay (Phase 3 v2 — verified on laptop, pushed)

```mermaid
sequenceDiagram
    participant C as Client tracker, lastSeq
    participant S as Server, WS hub and REST
    participant DB as PostgreSQL
    C->>S: upgrade /ws?matchId=demo&since=lastSeq
    alt missing matchId or since not a non-negative integer
        S-->>C: HTTP 400, no socket
    else unknown match
        S-->>C: HTTP 404, no socket
    else accepted, no auth required
        S->>S: register in match room FIRST, mode=replaying, lastSentSeq=since
        S-->>C: type=connected with matchId and since
        loop replay pages of 500, cursor advances per ball
            S->>DB: SELECT balls WHERE match_id=demo AND seq greater than cursor ORDER BY seq LIMIT 500
            S-->>C: type=ball ascending, seq gaps are legal
            Note over S,C: Live balls committed during replay are buffered for this client, capped at 10000. Chat, leaderboard and commentary broadcasts are not buffered.
        end
        S->>S: sort buffer, flush skipping seq at or below lastSentSeq
        S-->>C: buffered live balls, deduplicated by seq
        S->>S: mode=live, later broadcasts also skip seq at or below lastSentSeq
        S-->>C: type=replay_complete with lastSeq=lastSentSeq
        C->>C: status=live, refetch scorecard, backfill commentary window
    end
    Note over C,S: Live gap recovery, client-side in liveFeed.ts
    S-->>C: type=ball with seq greater than lastSeq + 1
    C->>C: buffer it, do not advance lastSeq yet
    C->>S: GET /api/matches/demo/balls?since=lastSeq with no limit
    alt complete page - ascending and contains the triggering seq
        C->>C: apply page ascending, advance lastSeq, later WS copies deduped
    else fetch failed or page incomplete
        C->>C: apply nothing, lastSeq unchanged, retry up to 3 attempts
        C->>S: close socket, reconnect with since=lastSeq after backoff 1s, 2s, 4s up to 15s plus jitter
        S-->>C: replay redelivers the whole gap in order, then replay_complete
    end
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

```mermaid
flowchart TD
    subgraph Submit["Submission - POST /api/matches/:id/predictions, any logged-in user"]
        A["requireAuth 401 if no valid Bearer JWT"] --> B["Zod: innings 1-2, over 1-20, bucket 0-5 / 6-10 / 11+"]
        B --> C["simulator.withTickLock - same mutex as tickAndPublish"]
        C --> D["BEGIN, SELECT simulator_state FOR UPDATE<br/>same row every tick locks"]
        D --> E["Compute window from persisted balls in this transaction<br/>immediate upcoming over only, game_no from server state"]
        E --> F{"Target equals window AND no delivery row<br/>exists for that over?"}
        F -->|"no - wrong over, or first delivery already bowled<br/>wide and no-ball count as started"| G["ROLLBACK, 409 naming the open over or locked"]
        F -->|yes| H{"Already predicted this<br/>user/match/game/innings/over?"}
        H -->|yes| G2["ROLLBACK, 409 already predicted<br/>DB unique constraint is final guard"]
        H -->|no| I["INSERT prediction, points NULL<br/>COMMIT, 201"]
    end
    subgraph Settle["Settlement - inside the tick transaction, atomic with the ball"]
        J["Tick inserts ball inside its transaction"] --> K{"6th legal ball of over,<br/>or innings ended?"}
        K -->|neither| L["No settlement, ball broadcast only"]
        K -->|"over complete"| M["actual_runs = SUM total_runs for the over<br/>extras included"]
        K -->|"innings ended mid-over"| N["Settle partial over on actual runs so far<br/>plus any earlier unsettled overs as safety net"]
        N --> O["Void predictions for overs after the last bowled over<br/>points=0, actual_runs stays NULL, only where points IS NULL"]
        M --> P["Points per prediction, only where points IS NULL<br/>correct bucket 10, adjacent bucket 3, otherwise 0"]
        N --> P
        O --> Q["COMMIT ball + settlement together<br/>re-settlement is a no-op"]
        P --> Q
        Q --> R["Broadcast ball first, then type=leaderboard<br/>only if settledCount greater than 0, same mutex"]
    end
```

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
no-op. Void rule: predictions in that innings for any over after the last
over bowled (in practice the immediate over that will now never start)
settle void at 0 with `actual_runs` null, and any earlier unsettled
overs settle on actual runs as a safety net, so nothing pends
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

```mermaid
flowchart TD
    A["POST /api/matches/:id/chat"] --> B{"requireAuth"}
    B -->|no valid Bearer JWT| E401["401, no rate budget used"]
    B -->|ok| C{"Zod text trimmed 1-500 chars"}
    C -->|invalid| E400["400, no rate budget used"]
    C -->|ok| D{"Match exists"}
    D -->|no| E404["404, no rate budget used"]
    D -->|yes| F{"Per-user limiter: acquire slot<br/>5 messages / 10s, recorded before moderation"}
    F -->|over limit| E429["429 with Retry-After"]
    F -->|slot recorded| G{"Word list: whole normalized tokens<br/>lowercase, accents stripped, leetspeak undone<br/>repeated letters squeezed, spaced letters joined"}
    G -->|hit| H["Record moderation_event reason=word_list<br/>blocked text stored nowhere, Gemini not called"]
    H --> E422a["422 blocked, slot still counts"]
    G -->|pass| I["Gemini moderation, 6s timeout<br/>message as JSON data, verdict allowed + category, Zod-checked"]
    I -->|"no key, unsupported provider, timeout,<br/>HTTP/quota error, malformed verdict,<br/>or blocked-with-category-ok"| J["Refund rate slot<br/>record reason=moderation_unavailable<br/>nothing stored, nothing broadcast"]
    J --> E503["503 fail-closed, retry later"]
    I -->|allowed=false| K["Record reason=llm_category<br/>blocked text stored nowhere"]
    K --> E422b["422 blocked, slot still counts"]
    I -->|allowed=true| L["INSERT approved message<br/>game_no from simulator_state"]
    L --> M["Broadcast type=chat to match room<br/>only after insert, then 201"]
```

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
Abusive verdict -> 422. No key, unsupported provider (only `gemini`
is implemented), timeout, HTTP error (including quota), malformed
verdict, or a blocked verdict with category `ok` ->
moderation unavailable -> 503 fail-closed: nothing persisted, nothing
broadcast, never silently approved. The Gemini call itself now lives in the shared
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
up to 34,560 balls/day if awake all day at 2.5s/ball (free-tier sleep lowers this); default batch 72 or 180s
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
model is asked for a JSON array `[{seq, commentary}]` with a Gemini
response schema (20s timeout, temperature 0.7; the prompt asks for
40-160 chars). A tolerant parser unwraps known wrapper keys and
coerces numeric-string seqs before validation.
Validation per line: seq in batch (duplicates first-wins, foreign
seqs ignored, missing seqs retry), 10-180 chars, no URL, every number in the line must be in
that ball's facts (a decimal only as the exact overs notation), and
no known player outside the delivery may be named. Applied lines
update the ball only where `commentary_source <> 'ai'` (idempotent),
delete the job, and broadcast
`{"type":"commentary","seq":...,"source":"ai"}`; the client updates
in place and badges each ball AI or Template. Rejected/missing/malformed/
unavailable lines keep the template, retry with backoff (30s, then
60s; the formula is capped at 10min), and on the 3rd failed attempt
mark the job `failed` with `last_error` — never silently skipped. No key:
jobs stay pending, one log line, template lines keep serving. The
worker catches all errors and stops gracefully on shutdown.

```mermaid
flowchart TD
    A["Simulator tick transaction"] --> B["INSERT ball, commentary_source=template<br/>deterministic line from ball facts"]
    B --> C["INSERT commentary_jobs pending, same transaction"]
    C --> D["COMMIT, broadcast ball<br/>fan sees Template label immediately, feed never waits"]
    D --> E["Worker poll every 5s, single-flight"]
    E --> F{"Gemini configured?<br/>provider gemini and key set"}
    F -->|no| G["Jobs stay pending, log once<br/>template lines keep serving"]
    F -->|yes| H{"Flush due?<br/>72 ready jobs OR oldest ready job<br/>waited 180s, env-configurable"}
    H -->|no| E
    H -->|yes| I["Claim in transaction: FOR UPDATE SKIP LOCKED<br/>status=processing, stale over 2 min reclaimable"]
    I --> J["Facts per ball from persisted row + player names<br/>outcome, runs, extras, score, wickets, overs"]
    J --> K["One Gemini call for the batch, 20s timeout<br/>facts as JSON data, response schema array of seq + commentary"]
    K --> L["Tolerant parse: unwrap known wrappers,<br/>coerce string seq, duplicate seq first wins,<br/>foreign seq ignored, missing seq noted"]
    L --> M{"Per line grounded validation<br/>10-180 chars, no URL, every number in this ball facts<br/>decimal only as exact overs notation,<br/>no known non-participant player named"}
    M -->|valid| N["UPDATE ball set source=ai only where source is not ai<br/>DELETE job, broadcast type=commentary source=ai<br/>client replaces in place, badge becomes AI"]
    M -->|"invalid, missing, malformed batch,<br/>or Gemini unavailable"| O["Template line stays visible<br/>attempts + 1, last_error recorded"]
    O --> P{"Attempts reached 3?"}
    P -->|no| Q["Back to pending, retry after 30s then 60s<br/>backoff formula capped at 10 min"]
    Q --> E
    P -->|yes| R["Job status=failed with last_error<br/>template remains, never silently skipped"]
```

Ask (`server/src/ai/ask.ts`): `POST /api/matches/:id/ask {question}`
-> `{answer}`, guest-accessible. Order in code: per-IP limiter
(20/min, before validation) -> Zod 1-300 chars -> scorecard load
(404 unknown match) -> classification. Injection/secret-extraction
patterns are refused deterministically before any model call (the
refusal is returned as the `answer`, not an error). Otherwise the LLM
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

```mermaid
flowchart TD
    A["POST /api/matches/:id/ask, guest-accessible"] --> B{"Per-IP limiter 20 / min<br/>runs before validation"}
    B -->|over limit| E429["429"]
    B -->|ok| C{"Zod question trimmed 1-300 chars"}
    C -->|invalid| E400["400"]
    C -->|ok| D{"Scorecard loads for match"}
    D -->|no| E404["404 Match not found"]
    D -->|yes| F{"Injection / secret patterns?<br/>ignore instructions, system prompt, api key,<br/>password/secret/jwt/token, reveal/leak,<br/>role-play override, SQL fragments"}
    F -->|match| G["Deterministic refusal answer listing<br/>what Ask can answer, no model call"]
    F -->|no match| H{"Gemini classifier configured?"}
    H -->|yes| I["Gemini 6s: question as JSON data only<br/>returns intent + params, never sees score or SQL"]
    I --> J{"Zod-valid intent and params?<br/>allowlisted intent, innings 1-2, over 1-20, strict object"}
    J -->|"malformed or Gemini unavailable"| K["Deterministic keyword router<br/>narrow patterns, most specific first"]
    H -->|no| K
    J -->|valid| L{"Intent = unsupported?"}
    K --> L
    L -->|yes| G
    L -->|"no: current_score, target_and_required_rate,<br/>top_scorer, best_bowler, last_over, partnership,<br/>leaderboard_top, recent_wickets"| M["Build answer deterministically<br/>scorecard from persisted balls, leaderboard query,<br/>parameterized SQL for last over"]
    M --> N["200 answer - every number from DB<br/>LLM supplied no numbers, no SQL, no answer text"]
    G --> N2["200 answer with refusal text"]
```

## Premium UI (Phase 7 — verified on laptop/browser, pushed `74047e6`)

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
`COUNT(*)` values from one counts query (plus a separate query for
the most recent commentary error) — balls, games, users, predictions
(total and settled), chat messages, moderation events,
commentary jobs pending/processing/completed/failed (completed =
AI lines applied, job row deleted on success) with the last error
category only, and AI vs template commentary counts — plus `connectedFans`, the realtime hub's live WebSocket
client count at request time, and `simulatorLive` from server
configuration. No latency or health numbers are fabricated.
Match-page tabs are hash routes (`#commentary`, `#scorecard`,
`#predictions`, `#chat`, `#ask`) on top of the History-API router.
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

## Safety: no admin pause (not a 24/7 guarantee)

Admin simulation can add exactly one delivery
(`POST /api/matches/:id/simulate`, admin only) but there is no pause
or stop endpoint or UI control at all. `ALLOW_SIMULATOR_PAUSE`
(default `false`) is only reported as `pauseAllowed` by
`GET /api/admin/status`; setting it does not implement a pause.
`SIMULATOR_ENABLED=false` exists only for tests/local debugging.
"No pause" does not mean guaranteed 24/7: on the free tier the
process sleeps after idle traffic and the match pauses until the
next visit wakes it.

## Deployment and scaling (Phase 8 — live since 22 Dec 2026)

Live at https://krikbuzz-live-30t5.onrender.com (Render service
`krikbuzz-live`, Free plan, Singapore; Neon PostgreSQL, Singapore).
Deployed verification on 22 Dec 2026: startup logs showed schema up
to date, admin ready, `apiKeyConfigured=yes`, simulator live;
`npm run smoke` passed 12/12 against the live URL. After the
latest deployed commit `1dd91da` (22 Dec 2026, smoke 12/12;
latest suite 253/253, 21 files); final hardening `ced6a4f` was pushed
(`21da4ab..ced6a4f`) and manually deployed on 22 Dec 2026, smoke
passed 12/12 again and the stricter 50-client
`npm run load:test` (replay completed before measuring, REST
cross-check of expected sequences, extras fail) passed:
250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact (missed 8570, 8571; replayed 8570, 8571); latency p50 -238 ms, p95 -214 ms, max -211 ms, atOrOver1000 0, baseline seq 8564, expected 8565–8569.
The negative latency values are not real negative latency: latency is client receive time minus the ball's stored `createdAt`, and the laptop clock was behind the server clock, so the values are offset by that clock skew and only approximate, so exact end-to-end latency is not verified. The delivery counts (missed / duplicates / disorder / unexpected / replay) do not depend on the clocks.
Admin showed 95% AI commentary coverage at that check — coverage
counts AI-labelled vs template lines; it is not a factual-accuracy
measure. Accuracy is guarded separately by field-specific
validation of every AI line against that ball's facts (numbers
must match the field their context claims; invented players and
unsupported claim categories are rejected and the labelled
template stays). Two deploy bugs were found and fixed in the open:
Render's production `npm ci` skipping devDependencies (build command
is now `npm ci --include=dev && npm run build`) and the server
looking for the frontend in the wrong `dist` folder (the server
now checks both the root `dist` and `client/dist`, where Vite
actually writes with `root: "client"`; regression tests added).

One Render web service (Singapore, `render.yaml` blueprint) plus Neon
PostgreSQL (Singapore). The single Node process serves the REST API,
the native WebSocket feed and the built React frontend same-origin
(no CORS in production), binds `0.0.0.0:$PORT`, trusts one proxy hop,
and shuts down gracefully on SIGTERM (simulator stop, commentary
worker stop, owner-checked lease release, WebSocket close, bounded
HTTP drain, pool end) so Render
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

Future scaling path (not implemented; single instance is the
deployment target): stateless API instances behind a load balancer,
Redis pub/sub for cross-instance WebSocket fan-out, a single leased
simulator writer, shared rate limiting, and read replicas for replay
queries. The first bottleneck at very large fan counts would be
WebSocket fan-out bandwidth, not the database.


## AI innings summary (G2, good to have — live since 22 Dec 2026)

Latest completed innings only, exactly three highlights, grounded
the same way as commentary:

```mermaid
flowchart TD
  A[GET /api/matches/:id/summary<br/>public, 30/min/IP] --> B{Latest completed<br/>innings?}
  B -- none --> C[{summary: null}<br/>honest empty state]
  B -- yes --> D{Persisted in<br/>innings_summaries?}
  D -- yes --> E[Return stored highlights<br/>+ ai/template label]
  D -- no --> F[Deterministic facts from balls<br/>total, top scorer, best bowler]
  F --> G[Template highlights<br/>built from facts]
  G --> H{LLM configured?}
  H -- no --> K[Persist template<br/>source=template]
  H -- yes --> I[LLM rewords only<br/>same numbers/names]
  I --> J{Validation: numbers +<br/>players match facts?}
  J -- pass --> L[Persist AI highlights<br/>source=ai]
  J -- fail / quota / timeout --> K
  K --> E
  L --> E
```

- Facts come from `buildInningsScorecard` over the persisted balls
  of that innings (`computeSummaryFacts` in `server/src/ai/summary.ts`);
  the LLM never calculates a score or statistic.
- Validation is per highlight: every number token must already
  appear in that highlight's template, no known player other than
  that highlight's player (full or first name), required name/team
  present, length bounds, no URLs. One bad highlight rejects all
  three to template.
- Persistence: migration `003_innings_summaries.sql`, primary key
  `(match_id, game_no, innings_no)`; insert uses
  `ON CONFLICT DO NOTHING` and reads back the winner's row, plus an
  in-process single-flight map, so concurrent first views share one
  generation and repeat views never re-call the LLM. A template row
  is not upgraded later — at most one LLM attempt per innings.
- Generation is on-demand from the endpoint and never runs inside
  the simulator tick, so bonus work cannot block or break the live
  feed, predictions, chat, Ask, or commentary. All mandatory API
  contracts are unchanged; this is one additional public endpoint.
- Status: laptop-verified, pushed (`21da4ab`) and deployed
  22 Dec 2026; live summary API checked after deploy. Redis and
  background push are not built.


## Phase 9 bonus architecture (live since 22 Dec 2026)
- 9A summary: facts from persisted balls → structured LLM reword
  → per-highlight validation → persisted per game+innings →
  async on innings end + WebSocket `{type:"summary"}` broadcast;
  template fallback labelled.
- 9B PWA: static-only allowlist service worker (never `/api/` or
  authenticated responses), versioned caches, last public
  scorecard in localStorage with Offline label + timestamp. Final
  hardening: hashed JS/CSS precached at install via build-time
  injection with a content-derived cache version.
- 9C security: see `SECURITY.md` (login lockout, WS origin/
  payload/per-IP caps, header policy, counts-only security
  counters in Admin). Final hardening: WS slots reserved
  synchronously before async lookup; `X-Forwarded-For` trusted
  only in production, last entry only.
- 9D Voice Ask: browser SpeechRecognition → editable transcript
  → existing grounded Ask API. 9E wicket alerts: foreground
  Notification API + toast, deduped by seq across replay; no
  push server.
