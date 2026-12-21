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

## Simulator and scorecard (Phase 2 — built, pending laptop verification)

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
commit. Broadcast-after-commit arrives with the Phase 3 WebSocket hub;
Phase 2 clients poll the scorecard. Bowler workloads and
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

## WebSocket replay (Phase 3)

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

The client tracks the last processed `seq`, ignores duplicates, and if it
ever sees a jump it re-fetches `GET /api/matches/:id/balls?since=lastSeq`.
Because sequence gaps are legal, a jump triggers verification, not panic:
the REST response is authoritative.

## Predictions (Phase 4)

Fans predict the next over's run bucket (`0-5`, `6-10`, `11+`). Submission
locks `simulator_state` and checks the over has not started, so late
predictions are rejected by transaction ordering, not UI timing. Correct
bucket scores 10, adjacent 3, otherwise 0. Leaderboard ordering is
deterministic: points, then correct count, then user id.

## AI design (Phase 6)

- Commentary: asynchronous worker claims jobs in batches, requests
  structured JSON lines grounded only in ball data, validates sequence
  numbers and numeric values, and stores the result on the ball. A
  labelled template fallback shows immediately and is replaced when the
  AI line arrives. The live feed never waits for the LLM.
- Moderation: word-list first, then structured LLM check with a short
  timeout. Abusive messages return 422; if moderation is unavailable the
  message is rejected with a retry response (fail-closed).
- Ask the Match: the LLM only classifies intent into an allowlist;
  predefined parameterized SQL computes the answer, so numbers are never
  invented. Unsupported questions get an honest refusal.

## Safety: always-live demo

Admin simulation controls can add a delivery but cannot pause the demo
unless `ALLOW_SIMULATOR_PAUSE=true` is deliberately set outside
evaluation. The default is `false`.

## Deployment and scaling

One Render service plus Neon PostgreSQL. Free tiers are a known risk:
Render Free sleeps after 15 minutes idle and shares 750 instance-hours
per workspace per month; Neon Free allows 100 CU-hours, while continuous
2.5-second writes at minimum compute need roughly 186 CU-hours per month.
Hosting and LLM provider stay configurable through environment variables,
and no paid service is purchased without explicit approval.

Scaling path: stateless API instances behind a load balancer, Redis
pub/sub for cross-instance WebSocket fan-out, a single leased simulator
writer, shared rate limiting, and read replicas for replay queries. The
first bottleneck at very large fan counts is WebSocket fan-out bandwidth,
not the database.
