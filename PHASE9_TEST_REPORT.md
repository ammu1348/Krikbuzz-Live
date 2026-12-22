# Phase 9 test report

Environment for the Phase 9 results below: development
environment (pg-mem in-memory Postgres, mocked LLM, no real API
calls, no production probing). Afterwards (22 Dec 2026) Ammu
laptop-verified Phase 9 (210/210 tests, typecheck, build,
`npm audit` 0 vulnerabilities, browser checks of summary/voice/
wicket toggle/Admin security events), pushed commit `21da4ab`,
manually deployed on Render, and the deployed smoke test passed
12/12. The final hardening section at the end of this file is
newer and is **not yet laptop-verified, pushed or deployed**.

## Results (22 Dec 2026, development environment)

| Check | Result |
|-------|--------|
| Full test suite (`npx vitest run --maxWorkers=2`) | **210/210 passed, 21 files** |
| `npm run typecheck` | Clean |
| `npm run build` | Passed (JS 320.26 kB, CSS 25.29 kB) |
| `npm audit` | **Could not run** — registry policy returned 403 for the audit endpoint in this environment. Run on laptop; never `audit fix --force` |

Flake note (honest): default parallel `npm test` runs in this
CPU-limited environment intermittently timed out 1–3 pre-existing
bcrypt/realtime tests (5 s default timeout under contention:
207–208/210). Every one of those files passes when run alone, and
the full suite passes 210/210 with `--maxWorkers=2`. No test was
weakened or removed; one existing admin-metrics assertion was
extended for the new `securityEvents` field.

New Phase 9 tests (40): `tests/innings-summary.test.ts` (14),
`tests/pwa-offline.test.ts` (7), `tests/security.test.ts` (12),
`tests/voice-notify.test.ts` (7). Prior suite: 170 tests,
preserved.

## What is verified by tests
- Summary: deterministic facts/tie-breaks, invented number/player
  rejection, exactly-3 rule, template fallback (no key, LLM throw,
  invalid output), persistence + no repeat LLM call, concurrent
  first views = one generation/one row, endpoint empty/404,
  async `generateFor` dedupe.
- PWA/offline: SW never caches `/api/` or authorized requests,
  static allowlist + versioned caches + old-cache cleanup,
  network-first navigation, manifest fields + icons exist,
  prod-only registration, offline scorecard round-trip with save
  time, corrupt entry ignored.
- Security: role-escalation/mass-assignment ignored, SQLi-shaped
  login safe, tampered/expired/wrong-secret JWT 401, login
  lockout logic, malformed JSON 400 / oversized 413, header
  policy (CSP/nosniff/frame-deny/referrer/permissions/HSTS-prod),
  no foreign CORS, no `dangerouslySetInnerHTML`/`innerHTML`,
  WS cross-origin upgrade rejected, per-IP WS cap, security-event
  counters accurate + PII-free shape, admin-only exposure.
- Voice/notify: support detection, transcript merge/cap, error
  wording, wicket dedupe across replay/reconnect, setting
  persistence, notification text from actual ball facts.
- Regression: all 170 pre-Phase-9 tests still pass, including
  simulator, predictions, chat moderation, Ask, commentary,
  realtime replay. Load-test criterion unchanged (max latency
  < 1000 ms); the deployed 50-client run remains the Phase 8
  result — Phase 9 did not re-run it against production.

## What is NOT verified yet (manual browser checklist)
Run on Ammu's laptop after applying the zip, then again live
after deploy:
1. `npm run migrate` applies `003_innings_summaries.sql`; server
   boots; summary panel shows Template/AI with correct innings.
2. Wait for an innings to end: summary updates without refresh
   (WebSocket), simulator never stalls.
3. Install prompt (desktop + mobile), installed app opens
   standalone with correct icon/name.
4. One online visit, then offline reload: shell loads, Offline
   banner with last-updated time, prediction/chat disabled;
   reconnect resumes live. Cache Storage contains only static
   entries — no `/api/` responses — across login/logout.
5. Voice Ask in Chrome: permission prompt on tap only, transcript
   editable, Ask answers grounded; deny permission → honest note.
6. Wicket alerts: enable (permission prompt), wicket toast/
   notification with correct score; disable stops alerts;
   reconnect does not re-alert old wickets.
7. Admin → Security events increments after a failed login and a
   blocked chat message; values reset after restart (labelled).
8. Light/dark + mobile widths for summary panel, banner, toast,
   toggle; keyboard focus visible.

## Security architecture

```mermaid
flowchart LR
  Browser["Browser (PWA shell cached, static only)"]
  API["Express API (Zod, rate limits, JWT HS256, bcrypt)"]
  WS["WebSocket hub (origin check, payload cap, per-IP cap, seq replay)"]
  DB[("Neon Postgres (parameterized SQL)")]
  LLM["Gemini (server-only key, structured + validated output)"]
  Events["Security counters (counts only, no PII)"]
  Browser -->|HTTPS same-origin| API
  Browser -->|WSS| WS
  API --> DB
  WS --> DB
  API -->|facts only, validated reply| LLM
  API --> Events
  WS --> Events
```

## Limitations
- Phase 9 bonus is live; the final hardening pass below is not yet laptop-verified, pushed, or deployed.
- Notifications are foreground-only (no push server).
- Offline mode shows the last public scorecard only; live data,
  chat, predictions, Ask and login need network.
- Voice recognition quality/availability depends on the browser;
  some browsers send audio to their own speech service — this app
  stores no audio.
- In-memory rate limits/counters are per-process, single instance.
- `npm audit` result pending (see above).

## Final stability/security hardening (after Phase 9, this copy)

Independent-review fixes, development-environment results
(22 Dec 2026); not yet laptop-verified/pushed/deployed:

| Check | Result |
|-------|--------|
| Full test suite (`npx vitest run --maxWorkers=2`) | **252/252 passed, 21 files** |
| `npm run typecheck` | Clean (server + client) |
| `npm run build` | Passed (JS 320.26 kB, CSS 25.29 kB); build log confirms `dist/sw.js` precaches the hashed JS/CSS with a content-derived cache version |
| `npm audit` | **Could not run here** — registry policy blocks the audit endpoint in this environment (same as Phase 9). Ammu's laptop audit for Phase 9 reported 0 vulnerabilities; rerun on laptop for this copy, never `audit fix --force` |

What changed (42 new tests):
1. **AI commentary validation** (`tests/ai-commentary.test.ts`
   19→26): field-specific masking validation — a number must match
   the fact its context claims (score/wickets/runs/over/overs),
   outcome words and player roles checked, invented players and
   unsupported claim categories rejected; labelled template
   fallback preserved. Conservative by design: unverifiable
   phrases (shot/fielding/dismissal detail) fall back to template.
2. **Load-test accuracy** (`tests/load-test-script.test.ts`
   4→23): initial replay completed before measuring, common
   baseline barrier, expected sequences cross-checked against the
   REST balls endpoint, missing/duplicate/out-of-order/unexpected
   all fail, reconnect replay compared unfiltered. The 22 Dec
   deployed numbers (max 324 ms) are historical, measured with the
   previous script; rerun after deploying this copy.
3. **WebSocket connection-limit race** (`tests/security.test.ts`
   +11): slots reserved synchronously before async DB lookup,
   idempotent release on failure/disconnect; `X-Forwarded-For`
   honoured only in production (one trusted hop, last entry only).
4. **PWA precache** (`tests/pwa-offline.test.ts` 7→12): hashed
   JS/CSS precached at install via build-time injection,
   content-derived cache version, old caches cleaned on activate,
   `/api/`/auth never cached.
5. **Documentation accuracy**: no guaranteed 24/7 or exact
   2.5-second claims (scheduled cadence while awake, free-tier
   sleep caveat); AI coverage distinguished from factual
   accuracy; historical benchmarks distinguished from current
   verification.

### Fresh-browser PWA manual verification (run after deploy)
1. Fresh Incognito window, DevTools open; clear site data;
   confirm no service worker registered.
2. Load `/` once, wait a few seconds. Application → Service
   Workers: activated, scope `/`; `sw.js` source shows
   `BUILD_ASSETS` with the hashed `/assets/index-….js`/`.css` and
   `CACHE_VERSION` starting `build-`.
3. Application → Cache Storage: one `krikbuzz-static-build-…`
   cache with `/`, `/index.html`, both hashed bundles, manifest,
   icons, images — and no `/api/…` entries (re-check after login).
4. Without reloading online first: Network → Offline → reload.
   App renders fully styled, JS/CSS "(from ServiceWorker)", last
   scorecard labelled Offline. Deep route offline also renders.
5. Upgrade: after a new deploy, reload online; Cache Storage
   shows only the new cache (old deleted on activate); repeat
   the offline reload.
