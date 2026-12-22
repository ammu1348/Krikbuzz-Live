# Phase 9 features — G2 and bonus (9A–9E)

Status: **live** — laptop-verified (210/210 tests, typecheck,
build, `npm audit` 0 vulnerabilities), pushed as commit `21da4ab`
and manually deployed on Render on 22 Dec 2026; deployed smoke
passed 12/12 afterwards and the summary API, manifest and service
worker were checked live. Voice Ask was verified live in the
browser (mic allowed, transcript appeared, grounded answer
returned). A final stability/security hardening pass (see
`PHASE9_TEST_REPORT.md`) was laptop-verified (252/252 tests,
typecheck, build with PWA precache log line, `npm audit` 0),
pushed as commit `ced6a4f` and manually deployed on 22 Dec 2026,
with deployed smoke 12/12 and the stricter 50-client load test
passing (250/250, missed/duplicates/disordered/unexpected 0,
exact replay; negative latency values are laptop/server clock
skew, not real negative latency; exact end-to-end latency is not
verified). Latest confirmed suite: **253/253 tests, 21 files**
(22 Dec 2026, laptop and clean clone of commit `1dd91da`; 210/210
and 252/252 above are earlier dated results). Offline reload was
manually verified in the browser on 22 Dec 2026. Wicket alerts:
implemented, not yet manually verified. Redis pub/sub was
deliberately **not** built (single-instance deployment; documented
as future work, unclaimed).

## 9A — AI innings summary (G2, good to have)
- Latest completed innings, exactly 3 highlights, in the Live
  Match → Scorecard tab, labelled **AI** or **Template**.
- Facts computed deterministically from persisted balls first:
  total/overs + best partnership, top scorer, best bowling,
  chase context. Gemini may only reword those facts (structured
  JSON); every number/name is validated against the fact it came
  from — any invention rejects the whole summary to the labelled
  template. No key/quota/timeout → template, never an error page.
- Persisted per game+innings (`migrations/003_innings_summaries.sql`),
  unique constraint + on-conflict, single-flight in process:
  repeat views never re-call the LLM.
- Generated asynchronously when an innings ends (simulator never
  waits), broadcast over WebSocket as `{type:"summary"}`; also
  available on demand at `GET /api/matches/:id/summary`
  (public, 30/min/IP; honest `{summary:null}` before any innings
  completes).

## 9B — PWA + offline scorecard (bonus)
- Installable: manifest, 192/512/maskable icons from the existing
  stumps logo, theme colours, standalone display.
- Hand-written service worker, **static assets only** (allowlist:
  shell, hashed bundles, images, icons, manifest). `/api/`,
  authenticated and non-GET requests are never cached; versioned
  caches are cleaned on activate; `sw.js`/manifest are served
  `no-cache` so deploys are picked up. Final hardening: the Vite
  build injects the hashed JS/CSS names and a content-derived
  cache version into `dist/sw.js` so the bundles are precached at
  install (offline reload after the first online visit, not only
  after a second visit); shell + bundles are critical precache
  (all-or-nothing), icons/images optional.
- Last public scorecard saved locally with its timestamp; offline
  it shows under an explicit **Offline — last updated …** banner,
  never as live. Prediction/chat submit disabled offline; live
  feed reconnects with the existing seq replay.

## 9C — Security audit + hardening
- See [SECURITY.md](SECURITY.md): threat model, findings with
  severity, fixes (login lockout, WS origin/payload/per-IP caps,
  header policy, malformed-JSON 400/413), remaining risks.
- Admin → Security events: aggregated counters since process
  start (rejected auth, rate limits, unauthorized, invalid
  requests, rejected chat, WS rejections). Counts only, no PII.

## 9D — Voice Ask (bonus)
- Browser `SpeechRecognition` only; mic requested only on tap;
  transcript lands in the editable question box; the user reviews
  and presses Ask (no auto-submit, no audio stored/uploaded by
  this app). Unsupported browser / denied permission → honest
  note, typing always works. Reuses the grounded Ask API.

## 9E — Wicket notifications (foreground only)
- Enable/disable toggle on Live Match; permission asked only on
  enable. New live wickets alert with dismissed player, team,
  actual score/overs and bowler; deduped by ball `seq` across
  reconnect replay. In-app toast fallback when Notification
  permission is not granted.
- **Not background push:** there is no push server/VAPID; a
  closed app receives nothing, and the UI says so.

## Demo plan (2 minutes)
1. Scorecard tab → innings summary with AI/Template label; explain
   facts-first + validation + persistence.
2. DevTools → Application → Manifest/Service Worker; go offline,
   reload: shell + Offline-labelled last scorecard; prediction
   buttons disabled. Go online: live resumes.
3. Admin → Security events counters; explain counts-only privacy.
4. Ask panel → Voice, speak a question, edit transcript, Ask.
5. Wicket alerts On → next wicket toast/notification; explain
   foreground-only honesty and seq dedupe.

## Extra interview questions
- Why can the summary never invent a score? (facts → structured
  reword → per-highlight number/name validation → template)
- Why is the service worker allowlist-based? (JWT in localStorage;
  API/auth must never enter Cache Storage)
- Why no Redis? (one instance, free tier; fan-out only matters
  multi-instance — documented future work)
- Foreground notification vs web push? (no server, no VAPID,
  closed app gets nothing — labelled honestly)
- What does the security counter not store, and why? (no PII;
  validation failures are not "attacks")
