# Krikbuzz Live

A real-time cricket match centre with AI, built for India AI Open 2026
(Full Stack Developer, Build level).

The demo match is a **simulated T20** between fictional teams
(Emerald City XI vs Harbor Royals) with fictional players. It is not a
real fixture and uses no external cricket API.

> Status: Phase 2 code complete in the development environment, pending
> verification on the participant's laptop — live match simulator (one
> delivery every 2.5 seconds), deterministic scorecard, matches/balls/
> scorecard/simulate endpoints, template commentary on every ball.
> WebSocket replay, predictions, chat and AI commentary arrive in later
> phases and are not built yet.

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
| `GET /api/matches/:id/balls?since=seq` | public | `{"balls":[...]}` ascending, every ball after `seq`; `limit` default 500, max 1000 |
| `GET /api/matches/:id/scorecard` | public | deterministic scorecard derived from persisted balls |
| `POST /api/matches/:id/simulate` | admin | exactly one immediate ball; can never pause the demo |

Later phases add predictions, leaderboard, chat, ask and the
`/ws?matchId=demo&since=seq` WebSocket replay endpoint without changing
these. (Phase 2 UI polls the scorecard every 2.5 seconds; the `/ws`
endpoint currently only accepts connections.)

## Tests

```bash
npm test
npm run typecheck
npm run build
```

Database tests run the real migration SQL against an in-memory Postgres
(pg-mem), including duplicate-email, prediction-uniqueness and
sequence-gap replay checks. Phase 2 adds pure cricket-engine tests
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
  pending `commentary_jobs` row for later AI replacement.
- `SIMULATOR_ENABLED=false` exists only for tests/local debugging; the
  live demo always runs. There is no pause endpoint.

## Limitations

- Free hosting tiers sleep when idle and cap monthly compute; the live
  deployment plan and costs are documented in `ARCHITECTURE.md`.
- AI commentary is labelled `ai` or `template` (fallback) so generated and
  deterministic lines are never confused.
