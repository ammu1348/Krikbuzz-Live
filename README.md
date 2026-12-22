# Krikbuzz Live

A real-time cricket match centre with AI, built for India AI Open 2026
(Full Stack Developer, Build level).

The demo match is a **simulated T20** between fictional teams
(Emerald City XI vs Harbor Royals) with fictional players. It is not a
real fixture and uses no external cricket API.

> **Live demo: https://krikbuzz-live-30t5.onrender.com**
>
> **GitHub: https://github.com/ammu1348/Krikbuzz-Live**
>
> Status: **Phases 0–9 complete, pushed and deployed** (plan/contract,
> auth, live match simulator with deterministic scorecard, native
> WebSocket broadcast with reconnect replay, predictions with a
> live leaderboard, fan chat with AI moderation, grounded AI
> commentary and Ask the Match, premium five-page UI with admin
> metrics, production deployment on Render, and the Phase 9 bonus:
> 9A AI innings summary, 9B PWA/offline scorecard, 9C security
> hardening + Admin security events, 9D Voice Ask, 9E foreground
> wicket notifications). Phase 9 was laptop-verified, pushed
> (commit `21da4ab`) and manually deployed on 22 Dec 2026, with the
> deployed smoke test passing 12/12 afterwards. A final
> stability/security hardening pass (field-specific commentary
> validation, load-test measurement accuracy, WebSocket
> connection-limit race fix, PWA precache of hashed build assets)
> was then laptop-verified (252/252 tests, 21 files, clean
> typecheck, production build with the PWA precache log line,
> `npm audit` 0 vulnerabilities), committed as `ced6a4f`, pushed
> (`21da4ab..ced6a4f`) and manually deployed on Render on
> 22 Dec 2026, with the deployed smoke test passing 12/12 and the
> stricter 50-client load test passing afterwards (see
> Verification below). Redis pub/sub
> and background push are deliberately not built. See
> `BONUS_FEATURES.md`, `SECURITY.md` and `PHASE9_TEST_REPORT.md`.
> **Phase 10 (documentation, walkthrough preparation and
> submission) is in progress** — this README is part of it, so do
> not read it as a finished-submission claim.

## Live demo

**Live: https://krikbuzz-live-30t5.onrender.com**
**Source: https://github.com/ammu1348/Krikbuzz-Live**

The demo is a simulated match with fictional teams — no real match
data. Note: the free Render instance sleeps after inactivity, so
the first visit after a quiet period can take about a minute to
wake (see `DEPLOYMENT.md` for the hosting-readiness risks,
including keeping the link available until 31 Jan 2027).

### Verification — local vs deployed (kept separate on purpose)

Local results prove the code on the participant's laptop; deployed
results prove the live URL. They are different evidence and are
never merged into one number.

| Where | What was run | Result |
|---|---|---|
| Local (participant's laptop, 22 Dec 2026) | `npm test` (Vitest, 21 files; DB tests on in-memory Postgres, AI tests with a mock LLM) | **252/252 tests passed** (final hardening; the earlier Phase 9 suite was 210/210), clean typecheck, production build passed with the `[pwa] dist/sw.js precaches …` log line, and `npm audit` 0 vulnerabilities |
| Deployed (live Render URL, 22 Dec 2026) | `npm run smoke -- https://krikbuzz-live-30t5.onrender.com` | **12/12 checks passed** |
| Deployed (live Render URL, 22 Dec 2026, commit `ced6a4f`) | `npm run load:test -- https://krikbuzz-live-30t5.onrender.com` (50 WebSocket clients × 5 balls, stricter script) | **250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact (missed 8570, 8571; replayed 8570, 8571); latency p50 -238 ms, p95 -214 ms, max -211 ms, atOrOver1000 0** — **LOAD TEST PASS under the max < 1000 ms criterion** (baseline seq 8564, expected 8565–8569) |
| Deployed (live Admin page, 22 Dec 2026) | Admin metrics read in the browser | AI commentary coverage **95%** at that moment (a point-in-time count of AI-labelled vs template lines — coverage is NOT factual accuracy; it moves as new template lines arrive and batches apply) |

Latency honesty: The negative latency values are not real negative latency: latency is client receive time minus the ball's stored `createdAt`, and the laptop clock was behind the server clock, so the values are offset by that clock skew and only approximate. The delivery counts (missed / duplicates / disorder / unexpected / replay) do not depend on the clocks.

Benchmark criterion: the pass criterion is **maximum latency
< 1000 ms, with the count of deliveries at or over 1 s reported**
(previously p95 < 1000 ms). The deployed run on 22 Dec 2026 with
the stricter script (initial replay completed before measuring,
expected sequences cross-checked against the REST balls endpoint,
unexpected/extra deliveries fail) passed: 250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact (missed 8570, 8571; replayed 8570, 8571); latency p50 -238 ms, p95 -214 ms, max -211 ms, atOrOver1000 0,
baseline seq 8564, expected 8565–8569. See "Tests" below.

## What it does (mapped to the brief)

| Requirement | How Krikbuzz Live meets it |
|---|---|
| Auth + roles | JWT Bearer + bcrypt, fan signup, server-enforced admin role |
| Live simulated feed | Deterministic simulator scheduled for one ball every 2.5s while the server is awake (free-tier sleep pauses it — see Limitations), looping games, persisted before broadcast |
| Realtime + replay | Native WebSocket rooms, monotonic `seq`, `since=` replay, gap recovery, heartbeat, backoff |
| Predictions + leaderboard | Immediate-over buckets, first-delivery lock in a DB transaction, 10/3/0 settlement, live leaderboard |
| Fan chat | Authenticated, persistent, 5 msgs/10s, word-list + LLM moderation, fail-closed |
| AI commentary + Ask | Grounded, validated, labelled AI/Template lines; Ask classifies intent only, numbers from the DB |
| Admin | Real metrics only (balls, games, connected fans, AI coverage, job counts); simulate-one-ball, no pause |
| Engineering | 252 automated tests passed on the participant's laptop (22 Dec 2026, 21 files), SQL migrations, smoke + 50-client load scripts, deployed on Render + Neon |

## Screenshots

Genuine captures from the live site
(https://krikbuzz-live-30t5.onrender.com), taken by Ammu on
22 Dec 2026 (dark theme). Scores and counts are the real values at
capture time and move as the simulator runs. No mockups or
sample-data images are presented as screenshots. (The stadium
backdrop artwork inside the app itself is AI-generated decoration,
labelled as such in the Phase 7 section below.)

| Home | Live Match |
|---|---|
| ![Home — Every ball. Live.](docs/screenshots/home.jpg) | ![Live Match — commentary, at the crease, predict](docs/screenshots/live-match.jpg) |
| **Leaderboard** | **Admin** |
| ![Prediction leaderboard](docs/screenshots/leaderboard.jpg) | ![Admin — simulator and system health, AI coverage](docs/screenshots/admin.jpg) |
| **Sign up / log in** | |
| ![Create your account](docs/screenshots/auth.jpg) | |

## Stack

- Frontend: React 19, Vite 6, TypeScript 5, Tailwind CSS 3, Lucide icons
- Backend: Node.js 20+ (`engines` in `package.json`), Express 4,
  TypeScript, native WebSockets (`ws` 8), Zod 4 validation, Helmet/CORS
- Auth: JWT (Bearer, `jsonwebtoken`), bcrypt password hashing (`bcryptjs`)
- Database: PostgreSQL via `pg` (Neon in production), SQL migrations, transactions
- Tests: Vitest 5 + Supertest; DB tests on in-memory Postgres (`pg-mem`)
- AI: Gemini (`gemini-3.5-flash-lite` by default), configured through
  environment variables; other providers are not implemented — an
  unsupported `LLM_PROVIDER` fails closed / falls back as documented below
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

Production (what Render runs — see `render.yaml` / `DEPLOYMENT.md`):

```bash
npm ci --include=dev && npm run build   # server tsc + Vite client build
npm start                               # one Node service: API + WS + built frontend
```

Never commit `.env`. Real passwords, API keys and database URLs stay in
environment variables only; no secret value appears in this repo.

## Environment variables

Authoritative list: `.env.example` (local) and `render.yaml`
(production). Every variable in `.env.example` is documented here:

| Variable | Required? | Notes |
|---|---|---|
| `PORT` | no (default 4000 locally) | On Render, Render provides it — do not set it there |
| `NODE_ENV` | no | `development` locally, `production` on Render |
| `DATABASE_URL` | **yes** | PostgreSQL/Neon connection string; secret, never share |
| `JWT_SECRET` | **yes** | 32+ random characters; secret, never reuse a password |
| `JWT_EXPIRES_IN` | no (default `7d`) | Token lifetime |
| `CLIENT_ORIGIN` | local dev only | Local Vite origin (`http://localhost:5173`); leave unset on Render (same-origin production, no CORS needed) |
| `ADMIN_NAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | optional | Admin seed (`npm run seed:admin` locally; on Render the same vars seed idempotently on boot). Password is a secret |
| `LLM_PROVIDER` | for AI features | `gemini` (other providers are not implemented) |
| `LLM_MODEL` | no | Defaults to `gemini-3.5-flash-lite` if empty |
| `LLM_API_KEY` | for live AI features | Server-only Gemini key; secret. Without it: chat sends fail closed with 503, commentary stays on labelled template lines, Ask uses its keyword router (see "AI failure fallback" in `DEPLOYMENT.md`) |
| `COMMENTARY_BATCH_SIZE` | no (default 72) | Balls per AI commentary batch (~480 calls/day at defaults) |
| `COMMENTARY_MAX_WAIT_MS` | no (default 180000) | Max wait before a commentary batch flushes |
| `COMMENTARY_POLL_MS` | no (default 5000) | Commentary worker poll interval |
| `COMMENTARY_MODEL` | no | Optional commentary-only model override (empty = `LLM_MODEL`) |
| `SIMULATOR_INTERVAL_MS` | no (default 2500) | Scheduled interval; at 2.5 s/ball a full awake day would be 34,560 balls (free-tier sleep pauses the simulator, so real daily counts are lower) |
| `SIMULATOR_ENABLED` | no (default `true`) | `false` is only for tests/local debugging; keep `true` for the live demo |
| `ALLOW_SIMULATOR_PAUSE` | no (default `false`) | There is no admin pause control, so the demo cannot be stopped accidentally during evaluation (free-tier sleep can still pause it — see Limitations) |

## API contract

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /api/health` | public | returns `{"status":"ok"}` |
| `POST /api/auth/signup` | public | `{email, password, name}` → `{token, user}`; always creates a fan |
| `POST /api/auth/login` | public | `{email, password}` → `{token, user}` |
| `GET /api/admin/status` | admin | role enforced on the server |
| `GET /api/admin/metrics` | admin | real counts only: balls, games, users, predictions, chat, moderation events, commentary jobs/coverage, connected fans, simulator state |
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
| `GET /api/matches/:id/summary` | public | Phase 9 bonus: latest completed innings summary, exactly 3 grounded highlights + `source` (`ai`/`template`); `{summary: null}` until an innings completes; persisted once per innings, 30/min per IP |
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
a ball every 2.5s while awake is up to 34,560 balls/day, so one LLM call per ball is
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
window was smaller than one batch: at a scheduled one ball per 2.5s a 72-ball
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

## Bonus: Phase 9 (9A–9E — live since 22 Dec 2026)

For the latest **completed** innings, the Scorecard tab shows an
"Innings summary" panel with exactly three highlights. Facts are
computed deterministically from the persisted balls first (innings
total/overs, top scorer, best bowling figures — same scorecard
builder as the UI). The LLM (Gemini, existing client) may only
reword those three template highlights; every number and player
name in its output is validated against that highlight's fact set,
and any invented number/player rejects the whole rewording. On any
failure — no key, quota, timeout, malformed or rejected output —
the labelled **Template** highlights from the same facts are served
instead; the API and UI always label the source `ai` or `template`.

The result is persisted once per innings (`innings_summaries`,
migration `003_innings_summaries.sql`, primary key as the
idempotency guard), so repeat views never re-call the LLM and at
most one LLM attempt happens per innings. Generation is on-demand
from `GET /api/matches/:id/summary` (public, rate limited,
single-flight) and never runs inside the simulator tick, so it
cannot block the live feed. Until an innings completes the endpoint
returns `{summary: null}` and the panel shows an honest empty state.

Honest status: laptop-verified, pushed (`21da4ab`) and deployed
on 22 Dec 2026; the live summary API was checked returning a real
innings summary after deployment. The full Phase 9
set (PWA/offline, security hardening, Voice Ask, foreground wicket
notifications) is described in `BONUS_FEATURES.md`; Redis pub/sub
and background push remain not done and unclaimed.

Also in Phase 9: **9B** installable PWA with static-only service
worker and an Offline-labelled last scorecard; **9C** security
audit/hardening with Admin security-event counters
(`SECURITY.md`); **9D** Voice Ask (browser speech recognition,
editable transcript, review before submit); **9E** foreground
wicket notifications deduped by ball seq (not background push).
Full detail and demo plan: `BONUS_FEATURES.md`; test evidence:
`PHASE9_TEST_REPORT.md`.

## Tests

Local commands (from `package.json`):

```bash
npm test            # Vitest suite — 252/252 passed on the participant's laptop, 22 Dec 2026 (21 files)
npm run typecheck   # server + client TypeScript, no emit
npm run build       # server tsc + Vite production build
```

Deployed verification commands (read-only, safe against production;
no auth, no writes, no simulate calls):

```bash
npm run smoke -- https://krikbuzz-live-30t5.onrender.com
npm run load:test -- https://krikbuzz-live-30t5.onrender.com
# omit the URL to target http://localhost:4000 instead
```

### Load benchmark — current criterion and the 22 Dec 2026 run

The load benchmark connects 50 WebSocket clients, waits for 5 live
balls on every client (250 deliveries), then verifies reconnect
replay (disconnect, miss balls, reconnect with `since=lastSeq`,
receive exactly the missed seqs in order).

**Current pass criterion (tightened): maximum delivery latency
< 1000 ms, and the script reports the count of deliveries over
1 s** — alongside missed 0, duplicates 0, disordered 0 and exact
replay. (The previous criterion was p95 < 1000 ms, which can hide
slow tail deliveries; max + over-1s count cannot.)

**Status of the evidence (current):** after commit `ced6a4f` was
pushed (`21da4ab..ced6a4f`) and manually deployed on Render on
22 Dec 2026, the stricter load script was run against the live
URL and passed: 50 clients × 5 balls, baseline seq 8564, expected
8565–8569, 250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact (missed 8570, 8571; replayed 8570, 8571); latency p50 -238 ms, p95 -214 ms, max -211 ms, atOrOver1000 0; `LOAD TEST PASS`.
The negative latency values are not real negative latency: latency is client receive time minus the ball's stored `createdAt`, and the laptop clock was behind the server clock, so the values are offset by that clock skew and only approximate. The delivery counts (missed / duplicates / disorder / unexpected / replay) do not depend on the clocks.
Earlier same-day runs with the previous script version (max
324 ms under the max-latency criterion; p95 860 ms / max 861 ms
under the old p95 criterion) are superseded by this run. Local
and deployed results are
listed separately in "Verification — local vs deployed" near the
top; the local 50-client test below (pg-mem/loopback, max 34.7 ms)
is a different measurement from the deployed one and neither
substitutes for the other.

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
max 34.7ms across local runs, missed 0, duplicates 0 — a local
measurement, not the deployed benchmark). Deployed verification
against the live Render URL on 22 Dec 2026 is reported separately
near the top of this README (smoke 12/12; stricter load run
250/250, missed/duplicates/disordered/unexpected 0, exact replay
of 8570, 8571, LOAD TEST PASS; latency values negative only
because of laptop/server clock skew, see above; Admin AI
coverage 95% that day).
The suite is 252 tests across 21 files and **252/252 passed on
the participant's laptop on 22 Dec 2026**, with clean typecheck,
production build (PWA precache log line present) and
`npm audit` 0 vulnerabilities; Phase 7/8 add
admin-metrics, client-UI and production tests (SPA fallback vs JSON
404, cache headers, env validation, migrations path). Phase 3 v2 also tests the balls endpoint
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

## AI assistance (transparent log)

AI assistance was used during development, as permitted by the
competition, and is declared here rather than hidden: architecture
discussion, code generation phase by phase, test writing, UI
implementation from the participant's own mockups, documentation
drafting (including this README and `DEPLOYMENT.md`), and the
AI-generated stadium artwork in `client/public/images/` (team
crests/logo are original SVG drawn in code; mockup sample data
was never copied — every number shown comes from the real APIs).
Runtime AI is separate from development AI: the live app calls
Gemini for chat moderation, batched commentary and Ask intent
classification, with the deterministic fallbacks documented above.
Each phase (0–9) was run and verified on the participant's laptop
(automated tests, typecheck, production build, browser checks)
before being committed and pushed, and deployed behaviour was
verified against the live URL (smoke + load scripts above, with
local vs deployed evidence kept separate). Automated AI tests use
a mock LLM; live Gemini behaviour was verified separately in the
browser/Admin (AI-labelled commentary, moderation block/approve,
Ask answers and refusals; Admin AI coverage 95% on 22 Dec 2026).
Phase 9 bonus was built after Phases 0–8, laptop-verified,
pushed and deployed on 22 Dec 2026. A final stability/security
hardening pass after that was laptop-verified (252/252), pushed
as commit `ced6a4f` and manually deployed the same day, with
deployed smoke 12/12 and the stricter load test passing.
Phase 10 (docs/walkthrough/submission) is in progress.
The participant can explain the submitted code in the technical
walkthrough.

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
- `SIMULATOR_ENABLED=false` exists only for tests/local debugging.
  While the server process is awake the simulator keeps ticking on
  its schedule; on the free tier the process sleeps after idle
  traffic, which pauses the match (no balls are generated while
  asleep, and play resumes from persisted state on wake). There is
  no pause endpoint and no guaranteed 24/7 uptime.

## Limitations

- Phase 9 bonus (9A–9E) and the final hardening pass (commit
  `ced6a4f`) are live (deployed 22 Dec 2026); Redis pub/sub and
  background push not done. Wicket notifications are
  foreground-only and their enable/reconnect behaviour still
  needs a manual browser check; the fresh-browser PWA offline
  reload check is also still pending. Offline mode
  shows the last public scorecard, labelled with its save time.
  Phase 10 (documentation,
  walkthrough preparation, submission) is in progress. Genuine
  live-site screenshots (dark theme, 22 Dec 2026) are in the
  Screenshots section above. The stricter load benchmark passed
  on 22 Dec 2026 (see "Tests"); its negative latency values are
  a laptop/server clock-skew artefact, not real negative latency.
- Free hosting tiers sleep when idle and cap monthly compute, so
  availability until 31 Jan 2027 is at risk on free plans alone;
  the deployment guide, verified free-tier limits (checked
  2026-12-22), AI failure fallback and free vs paid options are in
  `DEPLOYMENT.md`. Verify a deployment any time with
  `npm run smoke -- <url>` and `npm run load:test -- <url>`
  (50-client WebSocket delivery + reconnect replay, read-only).
- AI commentary is labelled `ai` or `template` (fallback) so generated and
  deterministic lines are never confused.
- Chat moderation needs `LLM_API_KEY`; without it (or when the LLM is
  down/over quota) chat sends fail closed with 503. The chat rate
  limiter is single-process memory.
- Single instance by design: WebSocket rooms, rate limiters and the
  tick mutex live in one process. The simulator DB lease and
  `SKIP LOCKED` job claiming prevent double-generation if a second
  instance appears, but cross-instance fan-out (Redis pub/sub),
  shared rate limiting are documented scaling paths, not
  implemented or claimed.
- AI commentary delay is the batching trade-off above (~3 minutes at
  defaults); on free quota, moderation/Ask/commentary compete for the
  same daily calls, and exhausted quota leaves labelled template
  lines in place rather than blocking the match. Ask without an LLM
  uses the narrower keyword router.
