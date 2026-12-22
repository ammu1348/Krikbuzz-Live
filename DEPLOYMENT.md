# Krikbuzz Live — Deployment Guide

One Render web service serves the REST API, the WebSocket feed and the
built React frontend. Neon PostgreSQL (Singapore) is the database.
Migrations run automatically and idempotently on every boot, and the
admin account is seeded from env vars if they are set — there is no
manual database step on deploy.

**Status (22 Dec 2026): deployed and live** at
https://krikbuzz-live-30t5.onrender.com on the Free plan
(source: https://github.com/ammu1348/Krikbuzz-Live; Phases 0–9
complete/pushed/deployed, latest deployed commit `1dd91da`
(manually deployed 22 Dec 2026, smoke 12/12 after deploy;
final hardening was `ced6a4f`), Phase 10
docs/submission in progress), verified after that deploy with
the smoke (12/12) and the stricter 22 Dec 2026 50-client load
run (250/250 deliveries, missed 0, duplicates 0, disordered 0, unexpected 0, reconnect replay exact (missed 8570, 8571; replayed 8570, 8571); latency p50 -238 ms, p95 -214 ms, max -211 ms, atOrOver1000 0, baseline seq 8564,
expected 8565–8569) below.
The steps are kept as the record of how it was set up and how to
reproduce it. The benchmark criterion is **max latency < 1000 ms
with the count of deliveries at or over 1 s reported**; the
22 Dec 2026 deployed run under this criterion passed
(atOrOver1000 0; see README "Tests"). The negative latency values are not real negative latency: latency is client receive time minus the ball's stored `createdAt`, and the laptop clock was behind the server clock, so the values are offset by that clock skew and only approximate, so exact end-to-end latency is not verified. The delivery counts (missed / duplicates / disorder / unexpected / replay) do not depend on the clocks.

**Nothing here enables a paid service, and nothing has been
bought.** The blueprint starts on Render's free plan. Upgrading
later needs no code change (see "Hosting options" at the end) and
needs Ammu's explicit approval first. Provider figures below were
**checked on official provider pages on 2026-12-22** and are cited
inline; anything that could not be verified there is labelled
**unverified** instead of being quoted. Prices/quotas change —
re-check the cited pages before paying anything.

## Before you start

You need, ready to paste **yourself** in the Render dashboard (never
send these values in chat or screenshots):

| Env var | Where it comes from |
| --- | --- |
| `DATABASE_URL` | Neon console → project `krikbuzz-live` → Connect → copy the connection string (Singapore). `sslmode=require` in it is fine; the server upgrades it to `verify-full`. |
| `JWT_SECRET` | Generate a fresh random string, 32+ characters. Do not reuse your local one or any password. |
| `LLM_API_KEY` | Your "Krikbuzz Live" Gemini key from Google AI Studio. Same key as local is OK. |
| `ADMIN_NAME` / `ADMIN_EMAIL` / `ADMIN_PASSWORD` | Optional. Only needed if the admin user does not already exist in Neon (it does, from local seeding — same database). If set, every boot resets the admin password to this value. |

Everything else (`NODE_ENV`, simulator timing, LLM provider/model,
commentary batching) is set by `render.yaml`. Do **not** set `PORT`
(Render provides it) or `CLIENT_ORIGIN` (production is same-origin).

## Deploy steps (Render dashboard)

1. Push this code to GitHub first, so `render.yaml` is in the repo.
2. Render dashboard → **New +** → **Blueprint** → connect the
   `ammu1348/Krikbuzz-Live` repo. Render reads `render.yaml` and
   proposes one web service: **krikbuzz-live**, region **Singapore**,
   plan **Free**.
3. Render prompts for the `sync: false` env vars. Paste
   `DATABASE_URL`, `JWT_SECRET`, `LLM_API_KEY` yourself. Leave the
   `ADMIN_*` ones empty unless you want to reset the admin password.
4. **Apply / Create.** First build runs `npm ci --include=dev && npm run build`,
   then `npm start`. Watch the logs for:
   - `Database schema up to date` (or `Migrations applied: ...`)
   - `AI commentary config: ... apiKeyConfigured=yes ...`
   - `Simulator live: one delivery every 2500ms`
   - `Krikbuzz Live server listening on port ... (production)`
5. Open the service URL Render shows (ours is
   `https://krikbuzz-live-30t5.onrender.com` — always use the exact
   URL from your dashboard, do not guess). Home should show the live score moving
   about every 2.5 seconds while awake. Note: the first visit on the free plan can take
   ~1 minute while the service wakes.
6. Run the verification scripts from your laptop (read-only, safe):

   ```powershell
   npm run smoke -- https://YOUR-EXACT-RENDER-URL
   npm run load:test -- https://YOUR-EXACT-RENDER-URL
   ```

   Smoke checks health/matches/balls/leaderboard/Ask-refusal/deep
   links. Load test connects 50 WebSocket clients, measures ball
   delivery latency (current PASS criterion = **max latency
   < 1000 ms with the count of deliveries over 1 s reported**,
   zero missed/duplicates/disordered) and verifies reconnect
   replay. The 22 Dec 2026 deployed run of the stricter script
   passed (250/250, missed/duplicates/disordered/unexpected 0,
   exact replay of 8570, 8571, atOrOver1000 0; negative latency
   values are laptop/server clock skew). Against
   localhost instead: `npm run smoke` / `npm run load:test` with
   no URL.
7. Log in as admin on the live site, open **Admin**, and confirm real
   metrics (balls stored, connected fans, AI coverage). The exact
   live URL is in the README "Live demo" section (done 22 Dec 2026).

## Deploys after the first one

`autoDeploy` is **off** in `render.yaml` on purpose: during
evaluation, a push must never restart the live demo unexpectedly.
To deploy a new commit: Render dashboard → krikbuzz-live →
**Manual Deploy** → **Deploy latest commit**. Render sends SIGTERM;
the server stops the simulator, releases its lease, closes
WebSockets and exits cleanly, so the new instance ticks immediately.

**Rollback:** dashboard → **Deploys** → pick the previous successful
deploy → **Rollback**. Database migrations are forward-only and
idempotent; rolling back code does not undo a migration, so only
ship additive migrations during evaluation.

## Hosting readiness — what the free tiers actually do

Provider figures in this section were checked on official
provider pages on **2026-12-22**. Sources (official pages only):

- Render free-instance limitations: https://render.com/docs/free
- Render FAQ (paid plans do not spin down; billing prorated):
  https://render.com/docs/faq
- Render pricing (Hobby workspace, compute plans):
  https://render.com/pricing
- Neon plans (Free/Launch/Scale quotas and rates):
  https://neon.com/docs/introduction/plans

### Render Free — cold start / sleep (verified 2026-12-22)

- A Free web service **spins down after 15 minutes without inbound
  traffic** (HTTP requests and WebSocket messages count), and
  **spinning back up takes about one minute**, with a loading page
  shown meanwhile (https://render.com/docs/free). Paid compute
  plans do not spin down (https://render.com/docs/faq).
- While asleep **no balls are generated** — the match pauses in
  time (seq numbers never gap or duplicate; on wake the simulator
  resumes from persisted state, commentary backlog jobs process,
  and prediction windows are computed from persisted balls, so
  nobody gets an unfair lock). For an evaluator opening the link
  cold, that ~1-minute wake is the biggest free-tier risk.
- Each workspace gets **750 Free instance hours per calendar
  month**, shared across its Free web services; spun-down services
  do not consume them, exhausting them suspends all Free web
  services until the next month, and unused hours do not roll over
  (https://render.com/docs/free). DevMind and Swasthgram services
  in the same workspace draw from the same pool: one always-awake
  service uses 744 hours in a 31-day month, leaving almost nothing
  for the others.
- Free web services also count against monthly included outbound
  bandwidth and build pipeline minutes; exceeding bandwidth
  without a payment method suspends Free services for the rest of
  the month (https://render.com/docs/free). The exact included
  bandwidth/pipeline amounts for this workspace are **unverified**
  here (the pricing-page table did not render for checking) —
  read them in the Render Dashboard Billing page instead of
  trusting a quoted number.
- Render also states Free instances are not intended for
  production and a Free web service might be restarted at any
  time (https://render.com/docs/free).

### Neon Free — compute limits (verified 2026-12-22)

- Neon Free is $0/month with **100 CU-hours per project per
  month**, **1 GB Postgres storage per project** (20 GB total
  across Free projects), **5 GB public network transfer per
  project**, autoscaling up to 2 CU, and scale-to-zero after
  5 minutes inactivity that cannot be disabled on Free
  (https://neon.com/docs/introduction/plans). Neon notes
  100 CU-hours runs a 0.25 CU compute for about 400 hours/month.
- When a Free project runs out of its 100 CU-hours, **its compute
  is suspended until the next billing period or an upgrade**, and
  connections (including `pg_dump`) fail; exceeding the storage
  cap makes inserts/updates/deletes fail until space is freed or
  the plan is upgraded (same source).
- What that means for Krikbuzz: the simulator writes on a scheduled 2.5 s cadence while awake,
  which keeps the minimum 0.25 CU compute awake while the Render
  service is awake. Continuous running would use
  0.25 x 744 = **186 CU-hours in a 31-day month** — over the
  100 CU-hour free limit, exhausting it after roughly
  400 active hours, i.e. around **day 16-17 of continuous
  running** (mid-January, before the 31 Jan 2027 deadline). This
  is an estimate from the verified quota and the 0.25 CU minimum:
  actual usage depends on how much of the month Render stays
  awake (sleep reduces Neon usage but also pauses the match) and
  on autoscaling above 0.25 CU. This risk exists even on a paid
  Render plan if Neon stays free — in fact an always-awake Render
  service makes Neon exhaustion *more* certain, not less.
- Storage: balls are never deleted because replay depends on
  them. An internal estimate put storage at roughly 520 MB by
  31 Jan, under the verified 1 GB/project free cap — but that
  520 MB figure is **unverified** (an estimate, not a measured
  Neon usage reading); check actual usage in the Neon Console.

### AI failure fallback (what happens when Gemini is unavailable)

The match never depends on the LLM being up. If `LLM_API_KEY` is
missing/wrong, quota is exhausted, or the provider times out /
returns malformed output:

- **Commentary:** every ball already has an immediate deterministic
  template line, labelled "Template" in the UI. AI batches that
  fail are retried with backoff and finally marked failed with a
  reason category (visible on Admin); the labelled template line
  stays. Template is never relabelled as AI. (Admin AI coverage
  was 95% on 22 Dec 2026 — a point-in-time reading, not a
  guarantee; coverage drops whenever quota runs out.)
- **Fan chat:** sends **fail closed with 503** — a message is
  never approved without moderation, and blocked/unmoderated text
  is never stored or broadcast. Reading existing approved chat
  still works. This is deliberate: availability of *sending* is
  traded for never letting unmoderated text through.
- **Ask the Match:** falls back to a deterministic keyword router
  for intent classification, so grounded questions still get
  database-derived answers; unsupported questions get an honest
  refusal. Numbers never come from the model in either path.
- Quota note: commentary (~480 calls/day at the default 72-ball /
  3-minute batching), chat moderation and Ask share the same
  Gemini quota, so heavy chat/Ask use can starve commentary
  upgrades (template lines remain) and vice versa. Gemini free
  quota figures are **unverified** in this guide — check Google
  AI Studio for the key's actual limits rather than relying on a
  quoted number.

### Availability risk until 31 Jan 2027

The live link must stay up until **31 Jan 2027** per the
competition rules. On the current all-free setup that is **not
assured**:

1. **Cold start:** any evaluator visit after 15+ idle minutes
   waits ~1 minute for Render to wake (verified above). The page
   does load — but slowly, and the match was paused meanwhile.
2. **Neon suspension:** continuous running exhausts the verified
   100 CU-hour Free allowance around day 16-17 of a month, after
   which the database compute suspends until the next billing
   period or an upgrade — the site would then fail, not just
   slow down. Render sleeping reduces this burn, so the exact
   date depends on traffic; it cannot be promised either way.
3. **Shared Render hours:** 750 Free instance hours/month are
   shared with other workspace services; exhausting them suspends
   all Free web services until the next month.
4. **No production guarantee:** Render explicitly says Free
   instances are not for production and may restart at any time.

Mitigations that need no purchase: keep `autoDeploy` off (already
set), do not delete the Neon project, do not rotate keys without
updating Render env vars first, watch Neon/Render usage in their
dashboards during January, and re-run
`npm run smoke -- https://krikbuzz-live-30t5.onrender.com`
periodically (allowing ~1 minute for wake-up before judging it
down). **Keep-alive pings are not recommended:** they burn the
shared 750-hour pool exactly like paid always-on, do nothing for
the Neon CU limit, and using them to defeat a free tier's sleep
is against the spirit of the plan. If always-on matters, pay for
it openly (options below) — with Ammu's approval first; nothing
has been bought.

## Hosting options — free vs paid (you decide; nothing is bought without approval)

Verified prices checked 2026-12-22: Render's smallest paid web
compute (`0.5c-512mb`, formerly Starter: 0.5 CPU, 512 MB RAM) is
**$7/month** on the $0/month Hobby workspace, billed prorated by
the second (https://render.com/pricing,
https://render.com/docs/faq). Neon Launch is pay-as-you-go with
**no monthly minimum**: **$0.106/CU-hour** compute and
**$0.35/GB-month** storage, 500 GB egress/project included then
$0.09/GB, and scale-to-zero can be disabled
(https://neon.com/docs/introduction/plans). At 0.25 CU running
continuously (186 CU-hours/month) Neon Launch compute is about
186 x $0.106 = **~$19.72/month** plus storage (~$0.18/month at
0.5 GB) — an estimate from verified rates; actual bill follows
actual CU size and hours, and taxes/other usage are extra.

| Option | Cost (verified rates, 2026-12-22) | What you get | Remaining risk |
| --- | --- | --- | --- |
| A. Render Free + Neon Free (current) | $0 | Works; sleeps when idle, ~1 min cold wake | Evaluator cold-start; Neon may suspend ~day 16-17 of continuous running (mid-Jan), before 31 Jan |
| B. Render paid `0.5c-512mb` + Neon Free | $7/month | Always awake, no cold start | Neon 100 CU-hour limit still suspends mid-Jan — now with certainty, since Render never sleeps |
| C. Render paid `0.5c-512mb` + Neon Launch | $7/month + ~$19.90/month estimated Neon usage | Always awake, DB compute covered through 31 Jan | Cost only; cancel/downgrade after evaluation. Set a Neon spending limit/notification if available |
| D. Free + keep-alive ping | $0 | No Render sleep while pinged | Burns shared 750h pool (DevMind/Swasthgram starve), Neon still suspends, ToS-spirit issue — not recommended |

A reasonable middle path: stay free now, verify everything, and
upgrade only for the evaluation window if the budget allows —
the upgrade is a dashboard click, no code change. But note
option B alone does not fix January availability; only C (or
accepting A's risks with eyes open) covers both sleep and the
Neon compute cap. Whatever you choose, keep the service up until
**31 Jan 2027**, and do not delete the Neon project or rotate
keys without updating Render env vars first.

## Troubleshooting

- **Build fails:** check the log's first error; `npm ci` needs
  `package-lock.json` committed (it is).
- **`DATABASE_URL is required in production`:** the env var was left
  empty in the dashboard. Set it and redeploy.
- **Chat returns 503:** `LLM_API_KEY` missing/wrong — by design chat
  fails closed. Check `apiKeyConfigured=yes` in the startup log.
- **Commentary all Template:** check Admin → Jobs and the batch log
  line (`applied=` / `reasons=`). Quota exhaustion leaves labelled
  template lines; the match never blocks.
- **Ask answers but seems narrower:** the LLM is unavailable and
  Ask is on its deterministic keyword-router fallback (see "AI
  failure fallback" above); answers are still database-grounded.
- **Site down in January / database connection failures:** check
  whether Neon Free compute suspended after exhausting 100
  CU-hours, or Render Free hours/bandwidth ran out (see
  "Availability risk until 31 Jan 2027"). Recovery is waiting for
  the next billing period or upgrading — with approval.
- **Site slow first load:** free-plan wake-up (~1 minute, see
  above), not a bug. Wait for wake-up before judging it down.


## Phase 9 deploy notes (free tier only)
- No new service, dependency, env var, or paid plan is required:
  migration `003_innings_summaries.sql` runs on boot (still run
  `npm run migrate` explicitly for evidence), the PWA/service
  worker is served by the same Render service, Voice Ask and
  wicket notifications are browser features.
- Hosting stays **free only** (Render Free + Neon Free); the
  sleep/compute-quota risks above are unchanged by Phase 9.
- After deploy, verify `/manifest.webmanifest` and `/sw.js`
  return 200 with `Cache-Control: no-cache`, install prompt
  appears, and the summary endpoint answers.
