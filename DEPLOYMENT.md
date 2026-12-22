# Krikbuzz Live — Deployment Guide

One Render web service serves the REST API, the WebSocket feed and the
built React frontend. Neon PostgreSQL (Singapore) is the database.
Migrations run automatically and idempotently on every boot, and the
admin account is seeded from env vars if they are set — there is no
manual database step on deploy.

**Nothing here enables a paid service.** The blueprint starts on
Render's free plan. Upgrading later needs no code change (see
"Hosting options" at the end). Decide with the facts below; prices
are approximate as of 22 Dec 2026 — re-check before paying anything.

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

1. Push this code to GitHub first (Phase 8 commit), so `render.yaml`
   is in the repo.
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
5. Open the service URL Render shows (something like
   `https://krikbuzz-live.onrender.com` — use the exact URL from your
   dashboard, do not guess). Home should show the live score moving
   every 2.5 seconds. Note: the first visit on the free plan can take
   ~1 minute while the service wakes.
6. Run the verification scripts from your laptop (read-only, safe):

   ```powershell
   npm run smoke -- https://YOUR-EXACT-RENDER-URL
   npm run load:test -- https://YOUR-EXACT-RENDER-URL
   ```

   Smoke checks health/matches/balls/leaderboard/Ask-refusal/deep
   links. Load test connects 50 WebSocket clients, measures ball
   delivery latency (PASS = p95 under 1s, zero missed/duplicates),
   and verifies reconnect replay. Against localhost instead:
   `npm run smoke` / `npm run load:test` with no URL.
7. Log in as admin on the live site, open **Admin**, and confirm real
   metrics (balls stored, connected fans, AI coverage). Then put the
   exact live URL into the README "Live demo" section and commit.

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

## What the free tier actually does (read before deciding)

- **Render Free sleeps** after ~15 minutes without inbound traffic.
  While asleep **no balls are generated** — the match pauses in time
  (seq numbers never gap or duplicate; on wake the simulator resumes
  from the persisted state, commentary backlog jobs process, and
  prediction windows are computed from persisted balls, so nobody
  gets an unfair lock). The first visitor after sleep waits ~1
  minute for wake-up. For an evaluator opening the link cold, that
  minute is the biggest free-tier risk.
- **750 free instance-hours/month are shared across your whole
  Render workspace** — DevMind and Swasthgram services draw from the
  same pool. One always-awake service uses ~744 hours in a 31-day
  month, leaving almost nothing for the others.
- **Neon Free: 100 CU-hours/month.** The simulator writes every
  2.5s, which keeps the minimum 0.25 CU compute awake:
  0.25 × 744 ≈ **186 CU-hours/month** — over the free limit. In
  practice the database can suspend around **day 16–17** of
  continuous running, i.e. mid-January, before the 31 Jan deadline.
  This risk exists even on a paid Render plan if Neon stays free.
  Storage is not the problem (~520 MB estimated by 31 Jan, under
  the 1 GB free limit; balls are never deleted because replay
  depends on them).
- **Keep-alive pings** (an external cron hitting `/api/health` every
  few minutes) would stop Render sleeping, but: they burn the shared
  750-hour pool exactly like paid always-on, they do nothing for the
  Neon CU limit, and using them to defeat a free tier's sleep is
  against the spirit of the plan — this guide does not recommend
  evading provider limits. If always-on matters, pay for it openly.

## Hosting options (you decide; nothing is bought without approval)

| Option | Approx. cost | What you get | Remaining risk |
| --- | --- | --- | --- |
| A. Render Free + Neon Free | ₹0 | Works, sleeps when idle, ~1 min cold wake | Evaluator cold-start; Neon may suspend ~day 16–17 (mid-Jan) |
| B. Render Starter + Neon Free | ~$7/month | Always awake, no cold start | Neon CU limit still suspends mid-Jan |
| C. Render Starter + Neon Launch | ~$7 + ~$20/month | Always awake, DB compute covered till 31 Jan | Cost only; cancel after evaluation |
| D. Free + keep-alive ping | ₹0 | No Render sleep while pinged | Burns shared 750h pool (DevMind/Swasthgram starve), Neon still suspends, ToS-spirit issue — not recommended |

A reasonable middle path many students take: deploy free now, verify
everything, and upgrade only for the evaluation window if the budget
allows — the upgrade is a dashboard click, no code change. Whatever
you choose, keep the service up until **31 Jan 2027** per the
competition rules, and do not delete the Neon project or rotate keys
without updating Render env vars first.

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
- **Site slow first load:** free-plan wake-up (see above), not a bug.
