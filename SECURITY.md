# Security — Krikbuzz Live

Krikbuzz Live is a simulated-cricket demo built for India AI Open
2026 Round 2. This document describes the threat model, the
protections that exist, the Phase 9C audit findings and fixes, and
the risks that remain. It does **not** claim the app is
"hacker-proof", certified, or production-grade for real user data:
teams, players and scores are fictional, and accounts exist only
for predictions and chat.

## Threat model

Assets worth protecting, in order:

1. **Secrets** — `DATABASE_URL`, `JWT_SECRET`, `LLM_API_KEY`,
   admin password. Server-only environment variables; never in the
   repo, the client bundle, logs, or chat.
2. **Account integrity** — a fan must not become admin, predict as
   someone else, or read another user's private data.
3. **Score integrity** — only the simulator writes balls; no API
   or AI path can change a score, a prediction outcome, or points.
4. **Availability of the demo** — the live feed, 50-client
   WebSocket test, and simulator must survive ordinary abuse
   (flooding, giant payloads, brute force) on free-tier hosting.
5. **AI safety** — commentary/summary/Ask output must never invent
   numbers, leak prompts/keys, or bypass chat moderation.

Out of scope: real-money, real personal data, payments, and
defence against a determined attacker with infrastructure-level
resources (no WAF/CDN on the free tier).

## Protections (existing + Phase 9C)

### Authentication & authorization
- bcrypt (cost 12) password hashing; passwords over bcrypt's
  72-byte limit are rejected instead of silently truncated.
- JWT HS256 only (algorithm pinned on verify), expiry from
  `JWT_EXPIRES_IN`; tampered/expired/wrong-secret tokens → 401.
- Role comes from the verified JWT only. Public signup has no
  role field; Zod strips unknown keys, so `role:"admin"` in a
  signup body is ignored (mass-assignment test in
  `tests/security.test.ts`).
- Login returns the same message for unknown email and wrong
  password, and compares against a dummy bcrypt hash so timing
  does not reveal registered emails.
- Rate limits: 30 auth attempts / 15 min / IP, plus Phase 9C
  failed-login lockout — 10 failures / 15 min for the same
  email+IP locks further attempts; success clears the counter.
- Admin routes and simulate require auth + `admin` role (403 for
  fans). Predictions/chat are bound to the token's user id; there
  is no endpoint that takes another user's id (no IDOR surface).

### API & database
- Every query is parameterized (`$1, $2, …`); no string-built SQL
  with user input anywhere. SQL-injection-shaped input is tested.
- Zod validation on every body/query; unknown keys stripped.
- JSON body limit 100 KB; malformed JSON → 400, oversized → 413
  (Phase 9C: previously a 500), payloads never echoed.
- Errors are generic (`Internal server error`); stack traces and
  provider text are never returned. Admin commentary errors are
  reduced to a category token.
- CORS: production serves the frontend same-origin and allows no
  cross-origin by default; `CLIENT_ORIGIN` is a single explicit
  origin for local dev only.
- Rate limits on auth, chat (5/10 s/user), Ask (20/min/IP),
  predictions, summary (30/min/IP).

### Frontend
- React text rendering everywhere; no `dangerouslySetInnerHTML`
  or `innerHTML` in `client/src` (asserted by test), so stored
  chat/AI text cannot inject markup.
- Headers (Helmet + explicit policy): CSP `default-src 'self'`,
  `script-src 'self'` (no unsafe-inline), `frame-ancestors
  'none'` + `X-Frame-Options: DENY`, `object-src 'none'`,
  `base-uri 'self'`, `form-action 'self'`, `worker-src 'self'`,
  `manifest-src 'self'`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: same-origin`, `Permissions-Policy:
  camera=(), microphone=(self), geolocation=(), payment=(),
  usb=()` (microphone self is for Voice Ask, user-tapped only),
  HSTS in production only.
- Service worker caches static assets only (allowlist); `/api/`,
  authenticated and non-GET requests are never cached. Build-time
  precache: the Vite build injects the hashed JS/CSS bundle names
  and a content-derived cache version into `dist/sw.js`, so the
  exact bundles are precached on install, so offline reload is
  designed to work after the first online visit; this was manually
  verified in the browser on 22 Dec 2026 (offline reload showed
  the Offline-labelled last scorecard). Each deploy's cache replaces
  the previous one on activate.

### WebSocket
- Replay integrity: monotonic `seq`, gap-safe reconnect, dedupe.
- Phase 9C: Origin validation on upgrade (browsers must be
  same-origin; no-Origin non-browser clients allowed because the
  feed is public read-only), `maxPayload` 16 KB on client frames,
  per-IP connection cap (default 60, so the 50-client load test
  from one IP still passes) and total cap (default 200),
  unexpected client messages counted and ignored, heartbeat +
  dead-client cleanup, slow-client backpressure policy.
- Connection slots are reserved synchronously before any async
  database lookup and released idempotently on failure or
  disconnect, so concurrent upgrades cannot race past the caps.
  `X-Forwarded-For` is honoured only in production (one trusted
  Render proxy hop, matching Express `trust proxy: 1`) and only
  its last entry — the address the proxy appended — is used;
  client-supplied earlier entries are never trusted, and outside
  production the header is ignored entirely, so it cannot be
  spoofed to evade the per-IP cap.

### AI
- Scores/statistics are always computed from the database; the
  LLM only rewords supplied facts (commentary, innings summary)
  or classifies Ask intent from an allowlist. Output is
  structured (JSON schema) and validated field-by-field: a
  number must match the exact fact its context claims (score,
  wickets, runs, over), player roles must be correct, invented
  players and unsupported claim categories (partnership, run
  rate, speed, milestone, shot/fielding detail, dismissal type…)
  are rejected, else the labelled template stays. Note the Admin
  "AI coverage" percentage only counts AI-labelled vs template
  lines; it is not a factual-accuracy score. Validation is
  field-specific and rule-based and may miss unsupported wording
  outside its rules; AI output is never claimed mistake-free.
- Ask never runs LLM-written SQL; answers are deterministic
  queries. Prompt-injection/secret requests are refused.
- Chat moderation fails closed: no key / provider error → 503,
  message not stored or broadcast. Blocked text is never stored.
- LLM key is server-only; timeouts on every provider call.

### Secrets & dependencies
- `.env` git-ignored (`.env.*` except `.env.example`); example
  file contains placeholders only.
- Phase 9C scan of the tree for key-shaped strings found only
  dummy test database URLs (`postgres://test:test@localhost…`).
- `npm audit` could not run in the build environment (registry
  policy returned 403 for the audit endpoint); on the
  participant's laptop it reported **0 vulnerabilities** on
  22 Dec 2026. Never `audit fix --force`.

### Security monitoring (Phase 9C)
Admin → Security events shows aggregated counters since process
start: rejected auth, rate-limit events, unauthorized attempts,
invalid requests, rejected chat, WebSocket rejections. Counts
only — no IPs, emails, tokens, passwords, keys, or payloads are
recorded. Validation failures are labelled "invalid requests",
not attacks. Counters reset on restart and the panel says so.

## Phase 9C audit findings

| # | Finding | Severity | Status |
|---|---------|----------|--------|
| 1 | Malformed JSON / oversized body returned 500 | Low | Fixed: 400 / 413, counted |
| 2 | No per-account login lockout (per-IP limit only) | Medium | Fixed: email+IP failure limiter |
| 3 | WebSocket accepted any Origin, unlimited client frame size, unlimited connections per IP | Medium | Fixed: origin check, 16 KB maxPayload, 60/IP cap |
| 4 | No frame-ancestors/Permissions-Policy/Referrer-Policy/HSTS explicit policy | Low | Fixed: headers above, HSTS prod-only |
| 5 | No visibility into rejected auth / rate limits / WS abuse | Low | Fixed: Admin security-event counters |
| 6 | Signup 409 reveals a registered email | Low | Accepted (usability); login itself does not enumerate. Documented, not hidden |
| 7 | JWT stored in localStorage (XSS would expose it) | Medium | Mitigated by strict CSP + no innerHTML; httpOnly-cookie redesign noted as future work, not done in Phase 9 |
| 8 | `npm audit` unavailable in build environment | Info | Ran on participant's laptop 22 Dec 2026: 0 vulnerabilities |
| 9 | Inline pre-paint theme script blocked by CSP in production | Info | Fixed: moved to external `/theme-init.js` (`script-src 'self'` unchanged, no unsafe-inline); precached critically by the service worker |

Additional independent audit findings integrated in Phase 9C:
WebSocket total-connection cap (200) alongside per-IP cap;
`GET /balls` rate-limited 120/min/IP and predictions POST
30/min/IP (contract shapes unchanged); rate-limiter key eviction
(bounded memory); `JWT_EXPIRES_IN` format and `CLIENT_ORIGIN`
URL/no-`*` validated at boot; JWT claim shape validated on
verify; weak `ADMIN_PASSWORD` (<16 chars) warns by name at boot
(rotate it and remove `ADMIN_*` from Render after seeding).
Accepted/documented from that audit: unbounded replay/balls
response is contract-mandated (frequency is now limited, shape is
not truncated); LLM quota abuse via throwaway accounts/guest Ask
is bounded per-IP/per-user but not globally — a global LLM budget
cap is future work; public user UUIDs in chat/leaderboard (no
IDOR surface); git-history secret scan still needs running in the
real repo (working tree scanned clean apart from test fixtures).

No critical or high findings were found in the audited surface.
That is a statement about this audit's scope, not a guarantee.

## Remaining risks (honest list)

- Free-tier hosting has no WAF, DDoS protection, or uptime SLA;
  a flood can exhaust Render/Neon free quotas and pause the demo.
- In-memory rate limits and security counters are per-process:
  they reset on restart and would not be shared across multiple
  instances (the deployment is a single instance).
- JWTs cannot be revoked before expiry (7 days by default);
  rotating `JWT_SECRET` invalidates all tokens at once.
- Chat moderation depends on an LLM plus a word list; neither is
  perfect, and novel abuse can pass or innocent text can block.
- The public feed is intentionally readable without auth; anyone
  can watch scores and read approved chat.

## Responsible reporting

Found a problem? Please contact the project owner (Ammu Kumari)
privately with steps to reproduce, instead of testing against the
live deployment or other users' accounts. Please do not run
automated scanners or load tests against the live free-tier
instance — it is shared demo infrastructure with hard quotas.
