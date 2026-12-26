# Krikbuzz Live

Real-time, mobile-first cricket match centre with AI commentary, predictions,
fan chat and "ask the match". A demo T20 match (invented teams: Neem City
Strikers v Riverbend Royals) is **always live** — one ball every 2.0–2.5
seconds, looping forever, `seq` never resets.

**Live URL:** https://krikbuzz-live-9t8k.onrender.com (Render Free, Singapore;
PostgreSQL on Supabase Free, Singapore). Code is frozen — no new features.

Stack: TypeScript strict, Node + Express + `ws` + Zod, Prisma, React + Vite +
Tailwind, one service serving API + `/ws` + built frontend. Redis optional
(in-memory adapter behind the same interface). LLM: Gemini (free tier) behind
a small provider interface, Groq optional. Tests: Vitest + Supertest.

## Run locally (zero external accounts)

Local uses SQLite through a parallel Prisma schema
(`prisma/schema.sqlite.prisma`, same models); production uses PostgreSQL
(`prisma/schema.prisma`). `scripts/generate-prisma.mjs` picks the schema from
`DB_PROVIDER` / `DATABASE_URL`.

```bash
npm ci --include=dev
cp .env.example .env        # defaults work as-is for local
npm run db:generate:local
DATABASE_URL=file:./dev.db npm run db:push:local
npm run build
npm start                   # http://localhost:3000
```

Dev mode: `npm run dev` (API on :3000) + `npm run dev:client` (Vite on :5173).

Demo admin (seeded from env on boot): `ADMIN_EMAIL` / `ADMIN_PASSWORD`
(local defaults `admin@krikbuzz.local` / `admin12345` — change in production;
the live admin credentials are set only in Render env and are not published
here — judges can be given them privately on request).
Signup always creates a `fan`; only the seeded admin can simulate.

### Test fan login (live)

For judges/reviewers to try predictions and chat without signing up:

- Email: `testfan@krikbuzz.live`
- Password: `TestFan@2026`

(This is a throwaway fan account only — no admin rights. The admin password
is never published here or anywhere in the repo.)

## Tests

```bash
npm test                                        # unit + contract + reconnect (SQLite test.db)
npm run load-test -- http://localhost:3000 50 120   # 50 WS clients, 2 min
npm run load-test -- https://<live-url> 50 120      # against the deployed URL
```

Load test reports missed balls and p50/p95/max latency from server timestamp.

## Deploy (free route: Render Free + Supabase Free + Gemini free tier)

1. **Supabase**: create a free project in **Singapore** (same region as the
   Render service). Copy the **pooled** connection string (Transaction
   pooler, port 6543) → `DATABASE_URL`, appending
   `?pgbouncer=true&connection_limit=5&pool_timeout=10&connect_timeout=10`
   (`pgbouncer=true` is required for Prisma through the pooler; keep the
   pool small; the timeouts bound queueing instead of stalling). Copy the
   **Session pooler** string (port 5432) → `DIRECT_URL` (migrations, no
   pgbouncer params; do not use the IPv6-only "Direct connection" string). An empty database is fine: `prisma migrate deploy` creates the
   tables at start, and the app seeds the demo match, the admin (from
   `ADMIN_EMAIL`/`ADMIN_PASSWORD`) and the test fan on first boot.
2. **Gemini**: create a free API key in Google AI Studio. It goes **only**
   into Render env as `GEMINI_API_KEY` — never in code, git or logs.
3. **Render**: New → Blueprint → this repo (`render.yaml`: free plan,
   Singapore, health check `/api/health`). Fill the `sync: false` env vars.
   - Build command: `npm ci --include=dev && npm run build:prod`
     (`--include=dev` matters: `NODE_ENV=production` must not skip the
     TypeScript/Vite/Prisma build tools.)
   - Start command: `npm run start:prod`
     (= `prisma migrate deploy` on the Postgres schema, then the server.
     `PORT` is set by Render; the code reads it with a local fallback.)
4. **Keep it awake during judging**: Render Free spins down after ~15 min
   without inbound traffic (cold start ~1 min; the internal simulator does
   not count as inbound). A free external uptime monitor (UptimeRobot)
   pings `GET https://krikbuzz-live-9t8k.onrender.com/api/health` **every
   5 minutes** (set up 2026-12-26). On boot the simulator resumes immediately from the database
   (current cycle only) and `seq` continues — it never resets.
5. After deploy: run the 50-client load test against the live URL and record
   latency (command above).

### Performance notes (0.1 CPU)

Password hashing is argon2id at the OWASP minimum (m=19 MiB, t=2, p=1)
via @node-rs/argon2 (prebuilt native binary, async — never blocks the
event loop or WebSocket broadcast; max 2 concurrent hash ops). Legacy
scrypt and bcrypt hashes still verify and are rehashed to argon2id in
the background on login — pure-JS bcrypt took 31.4s for one live signup.
Per ball there is exactly **1 DB query** (the insert): prediction scoring
only queries when predictions are pending and an over/innings completed, and
commentary writes are batched into one UPDATE every ~5s. Broadcast
stringifies each message once for all clients; balls/chat/auth serve from
memory caches. Login reads an in-memory user index (zero DB queries),
signup is one insert (unique constraint guards duplicates, no pre-check
query), and predictions reserve under the ball mutex then insert in the
background — measured live before this: signup 4.7s / login 4.4s /
prediction 5.2s, almost all of it Prisma query-engine CPU on 0.1 CPU
(argon2id hash ~39ms / verify ~27ms on a full local core). DB-backed
requests can still stall if the pooler/region is misconfigured
(measured: in-memory endpoints ~0.5s while DB lookups took 37-132s —
pool queueing behind `connection_limit=5` or a pooler reconnect are the
plausible mechanisms; not proven which). Auth DB
calls are single bounded attempts (login/auth lookup 2s, signup insert 8s
with a bounded recovery check; no retry stacking behind a busy pool), and
`auth_timing` /
`prediction_timing` / `db_timeout_retry` / `slow_ball_insert` /
`slow_request` logs separate DB time from hashing time so the next
outlier is attributable.

### Free-tier trade-offs (honest)

- Render Free sleeps; the 5-minute health ping mitigates it during judging
  but is not the spec's "never sleeps" paid plan. Cold start after sleep is
  ~1 min, then state rebuilds from the database and balls resume.
- The simulator runs **24×7** (ball every 2.0–2.5 s, viewed or not), so
  the database always sees activity. DB writes retry with backoff so a
  cold DB does not kill the simulator; gaps over 3 s are logged.
- **Retention (runs unattended to 31 Jan on Supabase Free).** Only the
  latest 50,000 balls + their commentary are kept
  (`BALL_RETENTION=50000`, ≈35 hours of replay; cleanup at boot and every
  ~500 balls, batched deletes; current-cycle and unscored-prediction
  balls are never deleted, nor are predictions, users or the
  leaderboard), and chat keeps the last 500 messages
  (`CHAT_RETENTION=500`). `seq` never resets (persisted high-water mark).
  Reconnect with a `since` older than retention returns the retained
  balls + snapshot (REST adds `truncated: true`), never an error.
  Commentary totals survive retention via retired counters.
  **Supabase maths (assumptions labelled):** storage — 50,000 ball rows
  at an assumed ~400–600 bytes/row incl. commentary text + indexes ≈
  **20–30 MB**, plus users/predictions/chat (small) — far under the
  500 MB free limit, and capped by retention however long it runs.
  Egress (5 GB/month free) — DB↔app traffic is dominated by ball inserts:
  34,560 inserts/day at an assumed ~1–2 KB request+response each ≈
  35–70 MB/day ≈ **1–2 GB/month**, plus batched commentary updates,
  auth/prediction/chat queries and capped replay (small at judging
  scale). Estimate, not a measurement: total ≈1–2.5 GB/month, inside
  the 5 GB limit. Broadcast/snapshots serve from memory, so viewers do
  not add DB egress.
- Bandwidth/egress: broadcast and snapshots are served from memory — no
  per-client DB query. DB is touched only for ball insert, capped reconnect
  replay (indexed `seq` query), auth, predictions, capped chat history
  (last 50) and leaderboard refresh on scoring (cached in memory).
- Gemini free limits (~15 RPM / 500 RPD reported; AI Studio is the source of
  truth) cannot cover a ball every 2.5 s, so LLM use is budgeted (below) and
  every ball still gets a commentary line via templates.

## LLM budget + fallbacks

**Every ball immediately gets a template commentary line** — the feed is
never blank and never waits for AI. **An AI line replaces that template
only within the free-tier budget caps below** (and only after grounded
validation); most balls keep their template line, by design. The caps are
deliberately not raised.

Global caps (`LLM_RPM_LIMIT=10`, `LLM_DAILY_LIMIT=450`) sit above per-feature
caps (commentary 6/min + 300/day, ask 5/min + 150/day, moderation 5/min +
100/day). Ask + moderation have priority: commentary only spends global
budget above a reserve, and only when at least one WebSocket client is
watching (zero clients = template lines, zero LLM spend). Commentary is
per ball: one background AI attempt for that ball only (demand 24/min
while watched, capped at 6/min + 300/day, so most balls keep their
template line), each line validated against that ball's numbers/names. On HTTP 429: immediate fallback +
60 s circuit-breaker cooldown (`LLM_429_COOLDOWN_MS`), no retries. Commentary
source (llm/template) is logged per line and shown in the UI + API
(`commentaryStats`). With no key at all, template commentary + keyword ask +
blocklist moderation fully work.

### Commentary stats

- `GET /api/matches` → `commentaryStats {llm, template}`: how many stored
  commentary lines came from the LLM vs templates (persisted across
  restarts; an AI line replacing a template moves the count, never
  double-counts). The same numbers show in the UI.
- `GET /api/matches` → `llmStats {calls, rateLimited, budgetSkips,
  cooldownSkips}` (since boot): real LLM requests made, HTTP 429s seen,
  requests skipped by the budget caps above, and requests skipped during
  the 60 s post-429 cooldown. `rateLimited: 0` + rising `budgetSkips` means
  our own caps — not Gemini — are the limiter.
- Server logs (one JSON object per line): `commentary` per line
  (`ballSeq`, `source`, running totals) and `commentaryDiag` in
  `llmStats` (attempts/received/validated/rejected/llm-null since boot),
  `ask_timing` (`intent`, `keywordHit`, `llmMs`, `totalMs`).
  No prompts, keys or user text are logged.

## AI usage log (development)

This project was built with AI assistance, disclosed plainly:

- **Claude** — Ayush's AI mentor: wrote the original build prompt/spec and
  gave deployment guidance (free-tier hosting choices, Supabase connection
  string guidance).
- **Muse (Ultron)** — implementation: application code, tests,
  documentation, debugging, live endpoint checks and load tests, working
  in small commits against the spec.
- **Ayush** — all accounts and credentials (Render, Neon, Supabase,
  GitHub, UptimeRobot, Gemini API key), every deploy step and environment
  variable change, the Neon → Supabase database switch, manual testing
  with screenshots, and the product decisions: free route only, deploy a
  basic version first and improve after, removing the idle-pause and
  commentary-batching experiments, not raising the LLM caps, and the
  final code freeze.

Mistakes caught and fixed along the way (kept here because they shaped
the current design):

- Password hashing was briefly sped up with scrypt N=4096, below the
  security floor; replaced with argon2id at the OWASP minimum
  (m=19 MiB, t=2, p=1), async, with legacy hashes still verifying.
- AI commentary acceptance was very low at first: small batches ate the
  per-minute budget, the output token limit truncated the JSON reply,
  and the prompt invited number words that grounded validation correctly
  rejects. Batching was later removed entirely; every ball now gets an
  immediate template line and an AI line only within the free caps.
- PWA static files (manifest, service worker, icons) returned HTML on the
  live URL because an old commit was deployed; deploying the latest
  commit fixed it — the code was correct.
- Supabase connection strings took several attempts: pooler username must
  be `postgres.<project-ref>`, `DATABASE_URL` needs the `?` before
  `pgbouncer=true`, and `DIRECT_URL` must be the Session pooler (5432),
  not the direct connection string.
- A stale idle-pause test survived in the repo after the feature was
  removed and failed a fresh-clone `npm test` (53 pass / 1 fail); the
  test was removed and the fresh clone passes 55/55.
- Free-tier maths showed the always-on simulator would exhaust Neon's
  100 CU-hours/month around 17 January, which is why the database moved
  to Supabase Free with 50,000-ball retention.

## Environment variables

See `.env.example` (names only, no values for secrets). Production set:
`NODE_ENV=production`, `DATABASE_URL` (Supabase Transaction pooler, 6543), `DIRECT_URL`
(Supabase Session pooler, 5432), `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `GEMINI_API_KEY`,
`GEMINI_MODEL=gemini-3.5-flash-lite`, the `LLM_*` / `*_LLM_*` budget vars
above, `REDIS_URL` (optional, empty = in-memory), `SIMULATOR_INTERVAL_MS=2500`.
`PORT` is provided by Render.

## API reference

Overs are **1-based**. Fans predict the **next** over; the window locks the
moment that over's first delivery is bowled (server-enforced).

| Endpoint | Auth | Notes |
|---|---|---|
| `GET /api/health` | – | `{ "status": "ok" }` |
| `POST /api/auth/signup` `{email,password,name}` | – | → `{token,user}`; always `fan`, `role` ignored; 409 duplicate email |
| `POST /api/auth/login` `{email,password}` | – | → `{token,user}`; 401 bad credentials |
| `GET /api/matches` | – | demo match, scorecard, prediction window, commentary stats |
| `GET /api/matches/:id/balls?since=<seq>` | – | `{balls:[...]}` after `seq`, ascending |
| `WS /ws?matchId=<id>&since=<seq>` | – | ball messages `{type:"ball",seq,...}`; no `since` = snapshot then live; other types: `snapshot`, `commentary` (with `ballSeq`), `chat`, `leaderboard`, `prediction_window` |
| `POST /api/matches/:id/predictions` `{innings,over,bucket}` | fan | bucket `0-5`/`6-10`/`11+`; 409 duplicate/locked |
| `GET /api/matches/:id/leaderboard` | – | rank, name, points |
| `POST /api/matches/:id/chat` `{text}` | fan | 422 abusive, 429 over 5 msgs/10 s |
| `GET /api/matches/:id/chat` | – | last 50 messages |
| `POST /api/matches/:id/ask` `{question}` | – | → `{answer}` from match data only; refusals for out-of-scope |
| `POST /api/matches/:id/simulate` `{count?}` | admin | 403 for fans |
| `GET /api/admin/db-health` | admin | diagnostics: DB timings, pool states, simulator/commentary timings, event-loop lag; no secrets or query text |

Status codes: 400 invalid input, 401 no/bad token, 403 wrong role, 404
unknown match, 409 duplicate/locked prediction + duplicate email, 422 abusive
chat, 429 rate limit.

## Design notes

Distinctive match-day look (deep pitch green, floodlight amber, tabular
numerals, ball-by-ball feed) with Tailwind custom components and CSS
micro-animations. Heavy animation libraries (Lenis/Vanta/React Bits/shadcn)
were deliberately skipped: they hurt realtime mobile performance and this is
a utilitarian live app. Mobile-first 360 px → desktop, sticky scoreboard,
`aria-live` score updates, labelled inputs, visible focus, loading/empty/
error states. No real team logos or branding.

## PWA (offline scorecard)

Installable (`manifest.webmanifest`, 192/512/maskable icons generated at
build time by `scripts/generate-icons.mjs`, standalone display). The service worker
(`src/client/public/sw.js`, registered in production only) precaches the app
shell, cache-firsts hashed assets, and network-firsts `GET /api/matches`,
keeping the last good snapshot. Offline, the app opens with that scorecard
labelled "Offline — last updated …". POSTs (auth, predictions, chat, ask,
simulate) and other API GETs are never cached. `sw.js` is served
`Cache-Control: no-cache` so updates land promptly.

## Requirement status (verified live 2026-12-26)

| # | Requirement | Status | Live evidence |
|---|---|---|---|
| M1 | Auth + roles | ✅ | Argon2id (m=19 MiB, t=2, p=1, async, max 2 concurrent; legacy scrypt/bcrypt verify + background rehash). Live signup 407 ms, login 379 ms, pre-restart user login 833 ms; signup always `fan`, fan simulate 403, duplicate email 409 |
| M2 | Simulator | ✅ | `demo` always live, ball every ~2.5 s, `seq` never resets across loops/restarts; wide/no-ball `legal=false` verified live (11 extras in 300 balls, none counted as legal) |
| M3 | Realtime + reconnect | ✅ | On Supabase (26 Dec evening): 50 WS clients × 120 s live: 50/50 connected, 0 missed balls, latency p50 303 ms / p95 338 ms / max 354 ms. Reconnect with `since=<seq>` replays missed balls in order, no duplicates (also `tests/reconnect.test.ts`) |
| M4 | Predictions + leaderboard | ✅ | Duplicate same-over prediction 409, prediction after the over starts 409 (locked), adjacent-bucket 3 points observed live (10 exact / 3 adjacent / 0), leaderboard + WS updates |
| M5 | Fan chat | ✅ | 6th message inside 10 s → 429 live; abusive message 422 and never broadcast; blocklist applies even if the LLM classifier is down |
| M6 | AI commentary + Ask | ✅ | Every ball gets an immediate template line; an AI line replaces it only within free-tier caps (commentary 6/min + 300/day, ask/moderation priority, 429 → 60 s cooldown, watcher-only spend, zero Gemini 429s observed live). Ask answers from match data only, out-of-scope refused |
| M7 | UI | ✅ | Mobile-first match centre, sticky scoreboard, predict/leaderboard/chat/ask, loading/empty/error + reconnecting states, keyboard/focus/labels/`aria-live` |
| Bonus | PWA offline scorecard | ✅ | Manifest + icons + service worker, all 200 with correct content types live (`application/manifest+json`, `text/javascript`, `image/png`); last scorecard shown offline with an "Offline — last updated" label |
| Bonus | G1 two instances (Redis) | ⏳ not yet | Redis pub/sub/lock/rate-limit code path exists behind `REDIS_URL`; not deployed as two live instances |
| Bonus | G2 AI innings summary, web push, voice Ask | ⏳ not yet | Not built — core first, per plan |

Tests: `npm test` — 55 passed (unit + contract + reconnect + PWA +
retention/bootstrap). Supabase deploy went live 26 Dec evening on a fresh
database (seq restarted from the empty DB, then never resets; test fan
login verified live). During the 50-client load test on Supabase,
concurrent signup/login stayed 372–1231 ms and ball delivery stayed under
1 s, so hashing never blocks broadcast.
