# Krikbuzz Live

A real-time cricket match centre with grounded AI.

- Developer: Ammu Kumari (solo)
- Competition: India AI Open 2026, Round 2
- Track: Full Stack Developer, Build level
- Submission deadline: 27 December 2026
- Live app: https://krikbuzz-live-30t5.onrender.com
- GitHub: https://github.com/ammu1348/Krikbuzz-Live

All teams, players and match data are simulated and fictional. No external cricket API is used.

## Current status

Mandatory features and the Phase 9 bonus set are implemented, tested, pushed and deployed on Render with Neon PostgreSQL.
Phase 10, documentation and submission, is in progress. Wicket-alert enable/reconnect manual verification is still pending.
See "Testing and performance" for dated evidence.

## Features

| Type | Requirement | Implementation |
|---|---|---|
| Mandatory | Authentication and roles | JWT Bearer auth, bcrypt hashing, fan signup, server-enforced admin role |
| Mandatory | Simulator and scorecard | Fictional T20 simulator, one ball every 2.5 seconds while awake, deterministic scorecard from persisted balls |
| Mandatory | WebSocket and replay | Native `ws`, monotonic `seq`, ordered reconnect replay, duplicate prevention |
| Mandatory | Predictions and leaderboard | Next-over buckets, first-delivery lock, 10/3/0 scoring, live leaderboard |
| Mandatory | Moderated fan chat | Authenticated chat, 5 messages per 10 seconds, word-list and LLM moderation, fail-closed |
| Mandatory | AI commentary | Asynchronous batched Gemini commentary, validated against ball facts, labelled AI or Template |
| Mandatory | Ask the Match | LLM classifies intent only; answers use deterministic database facts; unsupported questions are refused |
| Mandatory | Responsive UI | Five pages, mobile-first layout, light and dark themes, loading, empty and error states |
| Mandatory | Admin console | Real database and process metrics only; admin can simulate one ball; no pause control |
| Good-to-have | Security hardening | Helmet/CSP, rate limits, login lockout, WebSocket caps, admin security counters. See `SECURITY.md` |
| Good-to-have (G2) | AI innings summary | Three grounded highlights, labelled AI or Template, persisted once per innings |
| Bonus | PWA and offline scorecard | Installable PWA, static-only service worker, Offline-labelled last public scorecard |
| Bonus | Voice Ask | Browser speech recognition into an editable question box; user reviews before sending |
| Bonus | Wicket alerts | Foreground notification or toast, deduplicated by ball `seq`; not background push |

Redis pub/sub and background push are not implemented or claimed.

## Screenshots

Genuine live-site captures, 22 December 2026, dark theme. Scores were real at capture time.

| Home | Live Match |
|---|---|
| ![Home](docs/screenshots/home.jpg) | ![Live Match](docs/screenshots/live-match.jpg) |
| **Leaderboard** | **Admin** |
| ![Leaderboard](docs/screenshots/leaderboard.jpg) | ![Admin](docs/screenshots/admin.jpg) |
| **Sign up / log in** | |
| ![Auth](docs/screenshots/auth.jpg) | |

## Architecture

```mermaid
flowchart LR   Browser[React frontend] -->|REST| API[Express API]
  Browser <-->|WebSocket /ws| Hub[WebSocket hub]   Simulator[Match simulator] -->|persist ball| DB[(Neon PostgreSQL)]
  API --> DB   Hub -->|replay missed balls| DB
  Simulator -->|broadcast after commit| Hub   API -->|moderation, commentary, Ask intent| AI[Gemini]
  AI -->|validated result only| API
```

One Node service serves the API, WebSocket and built frontend. Detail: [ARCHITECTURE.md](ARCHITECTURE.md).

## Tech stack

- React 19, Vite 6, TypeScript 5, Tailwind CSS 3, Lucide icons
- Node.js 20+, Express 4, native WebSockets with `ws`
- PostgreSQL through `pg`; Neon in production; SQL migrations
- Zod validation, Helmet, CORS, JWT, bcryptjs
- Gemini through server-side environment variables
- Vitest and Supertest; database tests use in-memory PostgreSQL
- Render free web service in Singapore; Neon PostgreSQL


## Key engineering decisions

- **Persist before broadcast.** A ball is committed to PostgreSQL
  before any client receives it, so replay can always recover it.
- **Monotonic sequence numbers.** `balls.seq` is a `BIGSERIAL`
  primary key. It never resets between games or restarts.
- **Ordered reconnect replay.** The client reconnects with
  `since=lastSeq`. Live balls arriving during replay are buffered,   merged in `seq` order and deduplicated before live delivery.
- **Prediction locking.** Predictions are for the immediate next
  over only. The first delivery of that over locks them, including   a wide or no-ball. The lock is checked in a database transaction.
- **Prediction scoring.** Correct bucket scores 10, adjacent bucket
  scores 3, otherwise 0. A unique constraint allows one prediction   per user, match, game, innings and over.
- **Fail-closed moderation.** Blocked chat returns HTTP 422 and is
  never stored or broadcast. If moderation is unavailable, sending   returns HTTP 503 instead of publishing unmoderated text.
- **Asynchronous commentary.** Every ball first gets a labelled
  template line. A worker later replaces it with a validated AI   line in batches, so AI never blocks the live feed.
- **Field-specific validation.** Commentary numbers and player
  roles must match the exact stored fact they claim. Invalid AI   output is rejected and the template line stays. This validation
  is rule-based, not a proof of correctness: it may miss certain   wording or unsupported claims that its rules do not cover.
- **Deterministic Ask answers.** The LLM only classifies the
  question into an allowed intent. Numbers come from database   queries, never from LLM-written SQL or free-form generation.

## Local setup

Prerequisites: Node.js 20+ and PostgreSQL (free Neon works).

```bash
npm install
cp .env.example .env
# Fill DATABASE_URL and JWT_SECRET in .env. Never commit .env.
npm run migrate
npm run seed:admin
npm run dev:server
```

In a second terminal:

```bash
npm run dev:client
```

API: `http://localhost:4000`. Client: `http://localhost:5173`. `seed:admin` is optional and uses `ADMIN_*` values from `.env`.
`LLM_API_KEY` is optional locally; without it, chat fails closed, commentary stays on template lines and Ask uses its keyword router.

Production commands, as run by Render:

```bash
npm ci --include=dev && npm run build
npm start
```

Environment variables (from `.env.example`; no real values here):

| Variable | Required? | Purpose |
|---|---|---|
| `DATABASE_URL`, `JWT_SECRET` | Yes | PostgreSQL connection; JWT signing secret |
| `LLM_API_KEY` | For live AI | Server-only Gemini key; without it chat fails closed |
| `PORT`, `NODE_ENV`, `JWT_EXPIRES_IN`, `CLIENT_ORIGIN` | No | Server port, environment, token life, local-dev origin |
| `ADMIN_NAME`, `ADMIN_EMAIL`, `ADMIN_PASSWORD` | No | Optional admin seed values |
| `LLM_PROVIDER`, `LLM_MODEL`, `COMMENTARY_MODEL` | No | AI provider/model selection |
| `COMMENTARY_BATCH_SIZE`, `COMMENTARY_MAX_WAIT_MS`, `COMMENTARY_POLL_MS` | No | Commentary batching and polling |
| `SIMULATOR_INTERVAL_MS`, `SIMULATOR_ENABLED`, `ALLOW_SIMULATOR_PAUSE` | No | Simulator cadence and switches |

## API and WebSocket contract

| Method and endpoint | Auth | Purpose |
|---|---|---|
| `GET /api/health` | Public | Returns `{"status":"ok"}` |
| `POST /api/auth/signup` | Public | `{email,password,name}` to `{token,user}`; always creates a fan |
| `POST /api/auth/login` | Public | `{email,password}` to `{token,user}` |
| `GET /api/matches` | Public | Match list with live score summary |
| `GET /api/matches/:id/balls?since=seq` | Public | `{"balls":[...]}` ascending after `seq` |
| `GET /api/matches/:id/scorecard` | Public | Deterministic scorecard from persisted balls |
| `POST /api/matches/:id/predictions` | Logged in | `{innings,over,bucket}`; bucket `0-5`, `6-10` or `11+` |
| `GET /api/matches/:id/predictions/window` | Public | Immediate upcoming over |
| `GET /api/matches/:id/predictions/me` | Logged in | Own prediction history |
| `GET /api/matches/:id/leaderboard` | Public | Top 100 by points, then correct count |
| `POST /api/matches/:id/chat` | Logged in | `{text}`; 422 blocked, 429 rate-limited, 503 moderation unavailable |
| `GET /api/matches/:id/chat` | Public | Last 100 approved messages |
| `POST /api/matches/:id/ask` | Public | `{question}` to `{"answer":"..."}` |
| `GET /api/matches/:id/summary` | Public | Latest innings summary or `{summary:null}` |
| `POST /api/matches/:id/simulate` | Admin | Simulate exactly one immediate ball |
| `GET /api/admin/status` | Admin | Admin role check and status |
| `GET /api/admin/metrics` | Admin | Real counts and simulator state |
| `WS /ws?matchId=demo&since=seq` | Public | Replay missed balls, then live `{"type":"ball","seq":...}` messages |


## Testing and performance

Fresh verification on 22 December 2026, from a clean clone of the pushed repository at commit `1dd91da`:

```bash
npm test
npm run typecheck
npm run build
```

- Test files: 21 passed, 0 failed.
- Tests: **253 passed, 0 failed**.
- Typecheck: passed for server and client.
- Build: passed; PWA precache log line was printed.
- Deployed smoke test the same day: **12/12 passed** against
  https://krikbuzz-live-30t5.onrender.com, deployed commit `1dd91da`.

```bash
npm run smoke -- https://krikbuzz-live-30t5.onrender.com
npm run load:test -- https://krikbuzz-live-30t5.onrender.com
```

The participant's laptop also reported 253/253 on 22 December 2026. Earlier dated results are historical, not fresh results:
Phase 9 was 210/210 and the final hardening pass was 252/252.

Deployed WebSocket load test, 22 December 2026, commit `ced6a4f`:
50 clients received 5 balls each, 250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact.
Latency values were negative because of laptop/server clock skew. Exact end-to-end latency is therefore **not verified**; only the
delivery counts, which do not depend on clocks, are verified.

Manual browser verification, 22 December 2026: live pages in both themes, Admin metrics, Voice Ask, offline reload with the Offline
banner, and a clean production console after the theme-script fix. Wicket-alert enable/reconnect: **Not verified** yet.

## Deployment

Production is one Render free web service in Singapore. It serves the REST API, WebSocket and built frontend.
The database is Neon PostgreSQL. See `render.yaml` and [DEPLOYMENT.md](DEPLOYMENT.md). Auto-deploy is off, so deploys are
manual and cannot surprise the live demo during evaluation.

Free-tier limits are real. Render sleeps after inactivity, so the first visit can take about a minute and the simulator pauses while
the server is asleep. Neon free compute is also capped. The competition requires availability until 31 January 2027, but
free-tier hosting does not guarantee it. No paid service is enabled.

## Known limitations

- Phase 10 is in progress; submission is not complete yet.
- Free hosting can sleep or exhaust quotas. Uptime is not guaranteed.
- AI commentary is batched, so AI lines can arrive about 3 minutes
  after the ball. Template lines are immediate and clearly labelled.
- Chat needs the LLM key. Without it, chat fails closed with 503.
- One server instance only. Redis pub/sub, shared rate limits and
  cross-instance fan-out are future work, not implemented.
- Wicket alerts are foreground only. A closed app gets nothing.
- Wicket-alert enable/reconnect manual check: **Not verified**.
- Simulator simplifications, including no free-hit rule, are
  documented in [ARCHITECTURE.md](ARCHITECTURE.md).
- Admin AI coverage counts AI-labelled lines. It is not accuracy.
- Commentary validation is rule-based and may miss some wording or unsupported claims outside its rules.
- Exact end-to-end WebSocket latency is not verified (client/server clock skew).

## AI assistance disclosure

AI assistance was used during development, as permitted by the competition: architecture discussion, phase-by-phase code generation,
test writing, UI implementation from the developer's own mockups, documentation drafting and AI-generated stadium artwork.
Mockup sample data was never copied; displayed numbers come from the real APIs. Each phase was verified on the developer's laptop
before commit and push, and deployed behaviour was checked against the live URL. Runtime AI is separate: the live app calls Gemini for
moderation, commentary and Ask intent classification, with the deterministic fallbacks described above. The developer must be able
to explain the submitted code in the technical walkthrough.

More detail: [ARCHITECTURE.md](ARCHITECTURE.md), [SECURITY.md](SECURITY.md), [BONUS_FEATURES.md](BONUS_FEATURES.md), [DEPLOYMENT.md](DEPLOYMENT.md), [PHASE9_TEST_REPORT.md](PHASE9_TEST_REPORT.md), [WALKTHROUGH.md](WALKTHROUGH.md), [SUBMISSION_CHECKLIST.md](SUBMISSION_CHECKLIST.md).
