# Krikbuzz Live

A real-time cricket match centre with AI, built for India AI Open 2026
(Full Stack Developer, Build level).

The demo match is a **simulated T20** between fictional teams
(Emerald City XI vs Harbor Royals) with fictional players. It is not a
real fixture and uses no external cricket API.

> Status: Phases 1-8 verified and pushed (live match simulator,
> deterministic scorecard, native WebSocket broadcast with reconnect
> replay, predictions with a live leaderboard, fan chat with AI
> moderation, grounded AI commentary and Ask the Match, premium
> five-page UI with admin metrics, production deployment on Render
> with deployed smoke and 50-client load verification).

## Live demo

**https://krikbuzz-live-30t5.onrender.com**

The demo is a simulated match with fictional teams — no real match
data. Deployed verification on 22 Dec 2026: smoke test 12/12 checks
passed against the live URL; the 50-client load test delivered
250/250 balls with 0 missed, 0 duplicates and exact reconnect
replay (p95 latency 860 ms including client/server clock skew).
Note: the free Render instance sleeps after inactivity, so the
first visit after a quiet period can take about a minute to wake.

## Stack

- Frontend: React, Vite, TypeScript, Tailwind CSS, Lucide icons
- Backend: Node.js, Express, TypeScript, native WebSockets (`ws`), Zod
- Auth: JWT (Bearer), bcrypt password hashing
- Database: PostgreSQL (Neon in production), SQL migrations, transactions
- AI: Gemini or Groq, configurable through environment variables
- Deployment: one Node service serving REST API, WebSockets and the built frontend

## Setup

Requirements: Node.js 20+ and a PostgreSQL database (a free Neon project works).

```bash
npm install
cp .env.example .env   # then fill DATABASE_URL and JWT_SECRET
npm run migrate
npm run seed:admin     # optional, uses ADMIN_* from .env
npm run dev:server     # terminal 1: API on http://localhost:4000
npm run dev:client     # terminal 2: UI on http://localhost:5173
```

Never commit `.env`. Real passwords, API keys and database URLs stay in
environment variables only.

## Environment variables

See `.env.example`. Required: `DATABASE_URL`, `JWT_SECRET` (32+ characters).
For live fan chat, AI commentary and Ask, set `LLM_API_KEY` (a Gemini
key; `LLM_PROVIDER=gemini`, `LLM_MODEL` defaults to
`gemini-3.5-flash-lite`). The key is server-only. Without it the
server still boots, but chat sends return 503 by design (fail closed
— messages are never approved without moderation), commentary stays
on the labelled template lines, and Ask uses its keyword router.
Commentary batching: `COMMENTARY_BATCH_SIZE` (default 72) and
`COMMENTARY_MAX_WAIT_MS` (default 180000); optional
`COMMENTARY_MODEL` overrides `LLM_MODEL` for commentary only.
`ALLOW_SIMULATOR_PAUSE` defaults to `false` so admin controls can never
accidentally stop the always-live demo during evaluation.

## API contract

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /api/health` | public | returns `{"status":"ok"}` |
| `POST /api/auth/signup` | public | `{email, password, name}` → `{token, user}`; always creates a fan |
| `POST /api/auth/login` | public | `{email, password}` → `{token, user}` |
| `GET /api/admin/status` | admin | role enforced on the server |
| `GET /api/matches` | public | match list with live score summary |
| `GET /api/matches/:id/balls?since=seq` | public | `{"balls":[...]}` ascending, EVERY ball after `seq` when no `limit` is given (server pages internally, never truncates); explicit `limit` honoured exactly |
| `GET /api/matches/:id/scorecard` | public | deterministic scorecard derived from persisted balls |
| `POST /api/matches/:id/simulate` | admin | exactly one immediate ball; can never pause the demo |
| `POST /api/matches/:id/predictions` | any logged-in user | `{innings, over, bucket}` with bucket `0-5`/`6-10`/`11+`; immediate upcoming over only (arbitrary future overs rejected); locks on the first delivery of that over, wide/no-ball included; one per user per over; 409 if locked or duplicate |
| `GET /api/matches/:id/predictions/window` | public | the one immediate upcoming over, computed server-side from persisted deliveries |
| `GET /api/matches/:id/predictions/me` | logged-in user | own prediction history, newest first |
| `GET /api/matches/:id/leaderboard` | public | top 100, points desc, correct count desc, user id asc |
| `POST /api/matches/:id/chat` | any logged-in user | `{text}` 1-500 chars; 201 with the approved message; 422 if blocked by moderation, 429 over 5 messages/10s per user, 503 if moderation is unavailable (fail closed, message not sent) |
| `GET /api/matches/:id/chat` | public | last 100 approved messages, oldest first (`?limit=1..100`) |
| `POST /api/matches/:id/ask` | public | `{question}` 1-300 chars -> `{answer}`; guest allowed, 20/min per IP (429); LLM classifies intent only, numbers come from the database; unsupported questions get an honest refusal |
| `WS /ws?matchId=demo&since=seq` | public | `connected`, replayed balls `{"type":"ball","seq":...}` ascending, `replay_complete`, then live balls |

Approved chat messages are also broadcast on the WebSocket as
`{"type":"chat",...}`, and AI commentary replacements as
`{"type":"commentary","seq":...,"commentary":"...","source":"ai"}`.

## Real-time feed (Phase 3)

The client loads the scorecard once over REST, remembers the last ball
`seq`, then opens `/ws?matchId=demo&since=<lastSeq>`. The server
registers the connection in replay mode (live balls arriving during
replay are buffered), pages through the database with
`seq > since ORDER BY seq` (sequence gaps are legal, so increments of
1 are never assumed), flushes the buffer with duplicates removed by
`seq`, and only then switches the connection to live. Balls are
broadcast only after their database transaction commits, from both the
auto simulator and the admin simulate endpoint. The client ignores
duplicate seqs, and verifies any unexpected jump against
`GET /api/matches/:id/balls?since=lastSeq` (no limit = all missed
balls): the jump ball is applied only if that recovery page is
complete. If recovery fails or is incomplete, `lastSeq` does not move,
nothing is applied out of order, and after bounded retries the socket
reconnects with `since=lastSeq` so the server replays the whole gap.
Broadcast order is guaranteed by serializing commit+broadcast for both
the auto simulator and admin simulate paths (one shared mutex), so
overlapping ticks can never deliver balls out of seq order. The client
reconnects with bounded
exponential backoff (1s doubling to 15s, plus jitter) using
`since=lastSeq`, so missed balls replay exactly once. The server pings
every 30 seconds and terminates clients that stop answering, and
closes slow consumers whose unsent buffer exceeds ~1 MB (they recover
by reconnecting and replaying). Connection status (Live /
Reconnecting / Disconnected) is shown in the UI.

## Predictions (Phase 4)

Any logged-in user (fan or admin) predicts how many runs the
immediate upcoming over will make: bucket `0-5`, `6-10` or `11+`.
Only that one over is open (before the first ball: over 1; mid-over:
the next over; between overs: the over about to start; over 20 of
innings 1 opens innings 2 over 1, and over 20 of innings 2 opens the
next game) — arbitrary future overs are rejected with 409. The
window is computed from persisted deliveries inside the same locked
transaction that inserts the prediction, so an over locks the moment
its first delivery commits, including a wide or no-ball (which does
not change the legal-ball count, so the lock never relies on
legal-balls modulo arithmetic). Submission is serialized against the
simulator (in-process tick mutex plus the `simulator_state` row lock
in both transactions), so a late prediction is rejected with 409 by
transaction ordering, never by UI timing. The frontend renders the
server-computed window from `GET /predictions/window` and never
re-derives it.
`game_no` always comes from server state. One prediction per user per
over, enforced by a database unique constraint.

Settlement runs inside the tick transaction that completes the over —
or ends the innings mid-over — scoring on actual runs including
extras: correct bucket 10 points, adjacent bucket 3, otherwise 0.
If the innings ends before the predicted immediate over is bowled, that
prediction settles void at 0 points (`actual_runs` stays null) instead
of pending forever. Settlement is idempotent (`points IS NULL` guard).
After settlement the server broadcasts `{"type":"leaderboard",...}`
over the WebSocket, always after the ball that caused it. The
leaderboard lists users with at least one settled prediction (top
100), ordered by total points, then correct count, then user id.
Migration `002_prediction_actual_runs.sql` adds `actual_runs` so
history can show what the over actually made; run `npm run migrate`
after updating.

## Fan chat + moderation (Phase 5)

Reading chat is public; sending needs login. Every send runs the same
pipeline: per-user rate limit (5 messages per 10 seconds, server
enforced, 429), then a deterministic word-list check (obvious English
and Hinglish abuse, normalized for leetspeak/spacing/repeated letters,
whole-token matching so "class shot" is safe), then structured LLM
moderation (Gemini, 6s timeout, JSON verdict validated with Zod;
the message text is sent as JSON data, never as instructions, so a
message cannot approve itself). Abusive messages return 422. Only
approved messages are stored in `chat_messages` and broadcast over
the WebSocket; blocked text is never stored anywhere —
`moderation_events` records only the reason. If moderation is
unavailable (no `LLM_API_KEY`, timeout, quota, malformed verdict) the
send fails closed with 503 and nothing is stored or broadcast;
messages are never silently approved. Rate-limit counting: attempts
that reach moderation count whether approved or blocked (abuse cannot
bypass the limit), but a 503 attempt is refunded so retrying after an
outage is not punished. The limiter is in-process memory (single
instance); a shared store is the multi-instance scaling path. The
word list is deliberately modest — subtler abuse is the LLM step's
job, and free LLM quota bounds how much chat can be moderated.

Database resilience: the pg pool logs idle-client and checked-out-client errors instead of
crashing the process when the hosted database drops a pooled
connection (the pool replaces the dead client on the next query);
TCP keep-alive is on and connecting is bounded to 10s.

## AI commentary + Ask the Match (Phase 6)

Commentary: every delivery gets an immediate deterministic template
line (`commentary_source = 'template'`, labelled "Template" in the
UI) plus a pending `commentary_jobs` row, in the tick transaction —
the live feed never waits for an LLM, watched or unwatched. An async
worker then generates AI lines in batches. Quota honesty: one ball
every 2.5s is 34,560 balls/day, so one LLM call per ball is
impossible on a free tier. The default batch is 72 balls or 3
minutes (`COMMENTARY_BATCH_SIZE` / `COMMENTARY_MAX_WAIT_MS`), about
480 calls/day with up to ~3 minutes delay before a line upgrades
from Template to AI. For a faster demo lower both (e.g. batch 6,
wait 15000 = a call every ~15s) at the cost of more quota; chat
moderation and Ask share the same provider quota. Jobs are claimed
atomically (`FOR UPDATE SKIP LOCKED` on PostgreSQL), stale
`processing` jobs from a crashed worker are reclaimed, and the
worker catches every error — it can never crash the match.

Grounding: the model receives only facts from the persisted ball row
(batter, bowler, outcome, runs, score, wickets, overs) and must
return a structured JSON array. A line is rejected — template kept,
job retried with backoff, finally marked `failed` with the reason —
if it is the wrong length, contains a number that is not in that
ball's facts, or names a known player who was not part of the
delivery. Nothing is silently skipped: a job ends deleted (AI line
applied and broadcast as `{"type":"commentary",...}`), pending
(retry scheduled), or failed with `last_error` recorded. Without
`LLM_API_KEY` jobs stay pending and labelled template lines keep
serving. The UI badge always shows AI or Template per ball.

Ask the Match: `POST /api/matches/:id/ask {question}` -> `{answer}`,
guest-accessible, 20 questions/minute per IP. The LLM only
classifies the question into an allowlisted intent (current score,
target/required run rate, top scorer, best bowler, last over,
partnership, leaderboard, recent wickets) with small validated
params; it never sees the score and never writes SQL or numbers.
The answer is built deterministically from the database (scorecard
derived from persisted balls, leaderboard query, parameterized SQL
for the last over). Prompt-injection / secret-extraction attempts
are refused deterministically before any model call, and the
question is sent as JSON data, never as instructions. If the LLM is
unavailable (no key, quota, malformed output) a deterministic
keyword router classifies instead, so Ask still answers grounded
questions; unsupported questions get an honest refusal listing what
Ask can answer.

Commentary visibility (Step 7B root-cause fix): screenshots showed
Template on every visible delivery even while server logs showed
batches applying. Two causes were proven in code. (1) The visible
window was smaller than one batch: at one ball per 2.5s a 72-ball
batch flushes when its oldest ball is ~180s old, plus poll/LLM
time and 30s/60s retry backoff — but the list kept only 60
deliveries (150s), so AI replacements landed on balls that had
already scrolled out. The list now keeps 144 deliveries (two
batches, ~6 minutes, scrollable) and backfills on load AND after
every WebSocket reconnect, so AI lines applied while disconnected
also upgrade their labels. (2) A strict batch parser could reject
a whole 72-ball batch when the model wrapped the array or garbled
one item; parsing is now tolerant (unwrap, coerce, skip only the
bad item -> `missing_line` retry) and the provider call also sends
a JSON response schema. Every line still passes grounded per-line
validation; Template is never relabelled as AI.

Failure diagnosis: provider failures are categorized
(`ai_unavailable:rate_limited` / `timeout` / `malformed_response` /
`http_error` / `network` / `not_configured`) in the batch log line
(`reasons=...`), in each job's `last_error`, and — category only,
never provider payloads or secrets — on the Admin page with
pending/processing/completed/failed job counts (completed = AI
lines applied; the job row is deleted on success). Server startup
logs one safe config line: provider, model, `apiKeyConfigured=yes/no`
(never the value), batch size and max wait.

Demo configuration (quota-aware): defaults (batch 72, wait 180s,
~480 calls/day) suit always-on running on a free tier. For a
20-minute walkthrough only, `COMMENTARY_BATCH_SIZE=12` and
`COMMENTARY_MAX_WAIT_MS=30000` flush about every 30s (~2 calls/min,
~40 calls for the session, AI lines ~30-40s behind) — but that is
2,880 calls/day if left on, far beyond a free quota shared with
moderation and Ask, so restore 72 / 180000 afterwards.

Verify live AI locally: start the server and check the
`AI commentary config:` line shows `apiKeyConfigured=yes`; wait for
a batch log line with `applied=` greater than 0 (if `rejected=`
dominates, the `reasons=` category says why); open the match page,
wait ~3-4 minutes at defaults, and scroll the commentary list down
— older deliveries show the AI label; Admin shows job counts,
coverage and the last error category. Automated tests use a mock
LLM only; they prove pipeline behaviour, not live model output.

## Premium UI (Phase 7)

Five real pages with deep links, routed by a tiny History-API router
(no extra dependency): `/` home (stadium hero, live match card,
action rows), `/match/demo` the match centre with real tabs —
Commentary (AI/Template badges, at-the-crease and bowler tables),
Scorecard, Predictions, Fan Chat, Ask the Match, deep-linkable via
`#commentary` / `#scorecard` / `#predictions` / `#chat` / `#ask` —
`/leaderboard` (top-3 cards, your points/rank, full table),
`/auth` split-screen login/signup, and `/admin`. The production
server serves the SPA fallback for these paths; Vite does the same
in development. Stadium backdrops are realistic AI-generated artwork stored
locally (`client/public/images/stadium-wide.webp` and
`stadium-portrait.webp`, served by the app itself — no external
image host); team crests and the stumps logo are original SVG
drawn in code. Every score, name and number comes from the real
APIs — no sample data.

Final-polish dark theme: background `#0F172A`, cards `#1E293B`,
primary `#10B981`, text `#F8FAFC`, secondary text `#94A3B8`,
borders `#334155`, gold highlights; light ivory `#F7F8F5` with
white cards and the same primary. The theme toggle persists in
`localStorage` and first visits follow `prefers-color-scheme`.
Mobile-first layout with a sticky header and a mobile bottom nav,
loading skeletons, error cards with retry, the live/reconnecting
status pill, visible keyboard focus, and `prefers-reduced-motion`
support. One shared WebSocket connection (in `hooks/useLiveMatch`)
feeds every page; the client is split into `pages/`, `components/`,
`hooks/` and `lib/` so each part is explainable on its own.

The admin page ("Simulator & system health") shows real numbers
from `GET /api/admin/metrics` (admin role only; 401 without a
token, 403 for fans): balls stored, games played, connected fans
(the realtime hub's live WebSocket client count), AI commentary
coverage computed from AI vs template counts, commentary jobs
pending/processing/completed/failed with the last error category,
and chat moderation events. Nothing is estimated. It also carries the
existing simulate-one-ball control — there is deliberately no
pause/stop control, so the demo match always stays live.

Honest limits: the router knows exactly the five pages above (any
other path shows a not-found page); theme choice is per-browser;
admin metrics are counts at request time, not a live stream.

## Tests

```bash
npm test
npm run typecheck
npm run build
```

Database tests run the real migration SQL against an in-memory Postgres
(pg-mem), including duplicate-email, prediction-uniqueness and
sequence-gap replay checks. Phase 3 adds WebSocket tests with real
clients: replay order with no duplicates, live broadcast from the
simulate endpoint, gap-safe replay, invalid `since`/unknown match
rejection, reconnect replay of exactly the missed balls, a ball
committed mid-replay delivered exactly once, replay paging, concurrent
admin+loop ticks broadcasting strictly ascending, heartbeat cleanup of
a dead client, and a 50-client latency test asserting every one of
250 deliveries (50 clients x 5 balls) arrives within 1 second of its
database commit, exactly once (local pg-mem/loopback measurement:
max 34.7ms across local runs, missed 0, duplicates 0 — deployed numbers are
measured in Phase 8). Phase 3 v2 also tests the balls endpoint
returning all 505 seeded balls with no explicit limit, client
gap-recovery failure/incomplete-page handling, and simulator lease
release on graceful shutdown. Phase 4 adds prediction tests: auth and
validation, locked-over and duplicate rejection, concurrent duplicates
(exactly one succeeds), future-over rejection, first-delivery wide and
no-ball locking, the prediction-vs-over-start lock race (first delivery
a wide), window-endpoint states,
settlement scoring including extras, partial-over settlement on
all-out and on target reached, void when the innings ends before the
predicted immediate over starts, idempotent
re-settlement, leaderboard tie-breaks, history isolation across game
cycles, and the leaderboard WebSocket broadcast arriving after the
settling ball. Phase 5 adds chat tests: auth/validation/unknown
match, approved persistence with author name and public history
(limit/order), word-list and LLM blocks (422, nothing stored or
broadcast, reason-only moderation events), fail-closed 503 with no
key, rate limit (6th message 429, other user unaffected, window
expiry, blocked attempts count, 503 attempts refunded, validation
failures free), WebSocket broadcast of approved messages only, and
Gemini moderator tests with a mock fetch (structured verdict, key in
header not URL, prompt-injection text stays JSON data, malformed/
HTTP-error/timeout verdicts unavailable). Phase 6 adds AI tests
with mock LLM/fetch: batch flush logic, grounded validation
(invented numbers, wrong player, length), worker apply/broadcast/
idempotence, rejected-line retry then success, malformed-batch
backoff to failed with template kept, no-key jobs pending, stale
processing reclaim, Gemini request shape (key in header, facts as
JSON data), Ask intent answers with database numbers for every
intent, unsupported/injection refusal with no LLM call, LLM
classification with malformed-output keyword fallback, validation
400, unknown match 404, and per-IP rate limit 429. Phase 2 adds pure cricket-engine tests
(strike rotation, wides/no-balls, bowler rotation limits, all-out,
target/chase, tie, new game cycle) and API tests for matches, balls
replay across sequence gaps, scorecard shape and simulate auth
(admin 201, fan 403, anonymous 401), including the simulator lease.

## AI usage log

AI assistance was used during development, as permitted by the competition.
Every phase is verified locally with automated tests before moving on, and
the participant can explain the submitted code in the technical walkthrough.

## Simulator rules (simplifications, documented honestly)

- Weighted outcomes: dot 32%, 1 run 34%, 2 runs 8%, 3 runs 1%, four 11%,
  six 6%, wicket 5%, wide 2%, no-ball 1%.
- A wide adds exactly 1 run, is not a legal ball and never changes strike.
- A no-ball adds 1 extra plus runs off the bat (0/1/2/4); no free-hit.
- Wickets are generic dismissals credited to the bowler; the new batter
  takes the striker's end (no run-out crossing logic).
- Five bowlers (batting orders 7-11) rotate: max 4 overs each, never two
  overs in a row. The team batting first alternates each game cycle.
- Every ball gets an immediate template commentary line
  (`commentary_source = 'template'`) that only restates ball facts, plus a
  pending `commentary_jobs` row; the Phase 6 worker replaces it with a
  validated AI line in batches (see above).
- `SIMULATOR_ENABLED=false` exists only for tests/local debugging; the
  live demo always runs. There is no pause endpoint.

## Limitations

- Free hosting tiers sleep when idle and cap monthly compute; the
  deployment guide, honest free-tier limits and hosting options are
  in `DEPLOYMENT.md`. Verify a deployment any time with
  `npm run smoke -- <url>` and `npm run load:test -- <url>`
  (50-client WebSocket delivery + reconnect replay, read-only).
- AI commentary is labelled `ai` or `template` (fallback) so generated and
  deterministic lines are never confused.
- Chat moderation needs `LLM_API_KEY`; without it (or when the LLM is
  down/over quota) chat sends fail closed with 503. The chat rate
  limiter is single-process memory.
- AI commentary delay is the batching trade-off above (~3 minutes at
  defaults); on free quota, moderation/Ask/commentary compete for the
  same daily calls, and exhausted quota leaves labelled template
  lines in place rather than blocking the match. Ask without an LLM
  uses the narrower keyword router.
