# Krikbuzz Live

Real-time, mobile-first cricket match centre with AI commentary, predictions,
fan chat and "ask the match". A demo T20 match (invented teams: Neem City
Strikers v Riverbend Royals) is **always live** — one ball every 2.0–2.5
seconds, looping forever, `seq` never resets.

**Live URL:** https://krikbuzz-live-9t8k.onrender.com (Render Free, Singapore).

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
(local defaults `admin@krikbuzz.local` / `admin12345` — change in production).
Signup always creates a `fan`; only the seeded admin can simulate.

## Tests

```bash
npm test                                        # unit + contract + reconnect (SQLite test.db)
npm run load-test -- http://localhost:3000 50 120   # 50 WS clients, 2 min
npm run load-test -- https://<live-url> 50 120      # against the deployed URL
```

Load test reports missed balls and p50/p95/max latency from server timestamp.

## Deploy (free route: Render Free + Neon Free + Gemini free tier)

1. **Neon**: create a free project (0.25 CU fixed) **in AWS Asia Pacific
   (Singapore)** — same region as the Render service; a region mismatch adds
   cross-region latency to every query. Copy the **pooled** connection
   string → `DATABASE_URL` and append exactly
   `?sslmode=require&pgbouncer=true&connection_limit=5&pool_timeout=10&connect_timeout=10`
   (`pgbouncer=true` is required for Prisma through Neon's pooler, otherwise
   prepared-statement churn can stall queries; keep the pool small on the
   free compute; `pool_timeout`/`connect_timeout` bound how long a request
can queue for a pooled connection instead of stalling for tens of
seconds). Copy the **direct** string → `DIRECT_URL` (migrations,
   no pgbouncer params). Note Neon free scales to zero after 5 min idle —
   the simulator's ball insert every ~2.5s keeps it awake while the app is up.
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
   not count as inbound). Create a free external uptime monitor (e.g.
   UptimeRobot) pinging `GET https://<live-url>/api/health` **every
   5 minutes**. On boot the simulator resumes immediately from the database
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
requests can still stall if the Neon pooler/region is misconfigured
(measured: in-memory endpoints ~0.5s while DB lookups took 37-132s —
pool queueing behind `connection_limit=5`, a pooler reconnect, or Neon
compute wake are the plausible mechanisms; not proven which). Auth DB
calls now have a 6s timeout + one retry, and `auth_timing` /
`prediction_timing` / `db_timeout_retry` / `slow_ball_insert` /
`slow_request` logs separate DB time from hashing time so the next
outlier is attributable. Load test from a clean vantage point: GitHub Actions →
"Load test (live URL)" workflow (50 clients × 120s by default).

### Free-tier trade-offs (honest)

- Render Free sleeps; the 5-minute health ping mitigates it during judging
  but is not the spec's "never sleeps" paid plan. Cold start after sleep is
  ~1 min, then state rebuilds from Neon and balls resume.
- Neon Free autosuspend is fine while the app is awake (ball writes every
  ~2.5 s keep it active). DB writes retry with backoff so a cold DB does not
  kill the simulator; gaps over 3 s are logged.
- Bandwidth/egress: broadcast and snapshots are served from memory — no
  per-client DB query. DB is touched only for ball insert, capped reconnect
  replay (indexed `seq` query), auth, predictions, capped chat history
  (last 50) and leaderboard refresh on scoring (cached in memory).
- Gemini free limits (~15 RPM / 500 RPD reported; AI Studio is the source of
  truth) cannot cover a ball every 2.5 s, so LLM use is budgeted (below) and
  every ball still gets a commentary line via templates.

## LLM budget + fallbacks

Global caps (`LLM_RPM_LIMIT=10`, `LLM_DAILY_LIMIT=450`) sit above per-feature
caps (commentary 3/min + 200/day, ask 5/min + 150/day, moderation 5/min +
100/day). Ask + moderation have priority: commentary only spends global
budget above a reserve, and only when at least one WebSocket client is
watching (zero clients = template lines, zero LLM spend). Commentary is
batched (up to 6 balls / one over per request = 1 LLM request; flush on batch
full, over end, innings end, or 20 s max wait) and each line is validated
against that ball's numbers/names. On HTTP 429: immediate fallback +
60 s circuit-breaker cooldown (`LLM_429_COOLDOWN_MS`), no retries. Commentary
source (llm/template) is logged per line and shown in the UI + API
(`commentaryStats`). With no key at all, template commentary + keyword ask +
blocklist moderation fully work.

## Environment variables

See `.env.example` (names only, no values for secrets). Production set:
`NODE_ENV=production`, `DATABASE_URL` (Neon pooled), `DIRECT_URL` (Neon
direct), `JWT_SECRET`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `GEMINI_API_KEY`,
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
