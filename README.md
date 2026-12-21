# Krikbuzz Live

A real-time cricket match centre with AI, built for India AI Open 2026
(Full Stack Developer, Build level).

The demo match is a **simulated T20** between fictional teams
(Emerald City XI vs Harbor Royals) with fictional players. It is not a
real fixture and uses no external cricket API.

> Status: Phase 1 complete — project foundation, PostgreSQL schema and
> migrations, authentication with fan/admin roles, health endpoint, tests.
> Simulator, WebSocket replay, predictions, chat and AI arrive in later phases.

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

Later phases add matches, balls, predictions, leaderboard, chat, ask and
the `/ws?matchId=demo&since=seq` WebSocket endpoint without changing these.

## Tests

```bash
npm test
npm run typecheck
npm run build
```

Database tests run the real migration SQL against an in-memory Postgres
(pg-mem), including duplicate-email, prediction-uniqueness and
sequence-gap replay checks.

## AI usage log

AI assistance was used during development, as permitted by the competition.
Every phase is verified locally with automated tests before moving on, and
the participant can explain the submitted code in the technical walkthrough.

## Limitations

- Free hosting tiers sleep when idle and cap monthly compute; the live
  deployment plan and costs are documented in `ARCHITECTURE.md`.
- AI commentary is labelled `ai` or `template` (fallback) so generated and
  deterministic lines are never confused.
