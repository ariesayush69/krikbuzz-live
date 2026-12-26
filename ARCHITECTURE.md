# Architecture

```
Browser (React, one origin)
  │  HTTP /api/*            WebSocket /ws?matchId=demo&since=<seq>
  ▼
Express app ── Hub (WS clients, replay buffer, heartbeat)
  │              ▲ publish (in-memory bus, or Redis pub/sub if REDIS_URL)
  ├─ MatchService ── in-memory state: cycle balls, scorecard, leaderboard cache
  │     ├─ simulator loop (2.0–2.5 s, lock holder only) ──► ball insert ──► publish
  │     ├─ prediction window + scoring (same mutex as ball recording)
  │     └─ CommentaryService (per-ball, budgeted, background)
  ├─ Auth (argon2id m=19MiB,t=2,p=1 async max-2 + JWT, in-memory user index)
  ├─ Chat (rate limit + blocklist/LLM moderation before broadcast)
  └─ Ask (LLM/keyword intent → code-built answer from match data)
  │
Prisma ── PostgreSQL (Supabase, prod) / SQLite (local + tests, parallel schema)
Redis (optional) ── pub/sub, chat/ask rate limits, simulator lock
Gemini (optional) ── commentary lines, ask intent, chat classifier (budgeted)
```

## Key decisions

- **One service, one origin**: Express serves API, `/ws` and the built React
  app. No CORS, one Render free service.
- **In-memory live state, DB as record**: the current cycle's balls, the
  derived scorecard and the leaderboard live in memory. Broadcast and
  snapshots never query the DB per client (free-tier egress). The DB is the
  durable record: ball insert first, then publish; boot rebuild loads only
  the current cycle (indexed) plus `max(seq)`, so `seq` never resets across
  loops or restarts and cold starts stay fast.
- **One pure scorecard function** (`deriveScorecard` in `src/server/cricket.ts`)
  derives innings, batters, bowlers, target, result and the prediction
  window from stored balls. API, WS snapshot, ask and scoring all use it, so
  they can never disagree, and state is rebuildable after any restart.
- **Race-free reconnect** (`src/server/hub.ts`): subscribe + buffer first,
  replay `seq > since` from memory when covered (indexed DB query only for
  older seqs), send snapshot, flush the
  buffer dropping already-sent seqs, then go live. No gaps, no duplicates
  (proven by `tests/reconnect.test.ts`).
- **Prediction locking**: ball recording and prediction creation share one
  async mutex, so the window check + insert are atomic w.r.t. the first
  delivery of the over. A unique DB constraint on
  `(userId, matchId, cycle, innings, over)` makes double predictions
  impossible; scoring only touches `scored=false` rows (idempotent).
- **AI guardrails**: commentary gets only that ball's labelled facts and is
  validated (one line; every number, number word and player name must come
  from the input) or discarded for a template. Ask never lets the LLM write
  numbers — it maps to a fixed intent (Zod-validated JSON), code builds the
  answer. Chat text is data, never instructions; moderation is blocklist
  first (always applies), LLM classifier second.
- **Free-tier LLM budget** (`src/server/llm.ts`): **every ball immediately
  gets a template commentary line; an AI line replaces it only within the
  free-tier budget caps** (commentary 6/min + 300/day, deliberately not
  raised). Global RPM/daily caps sit above per-feature caps;
  ask/moderation have priority via reserve; commentary is one background
  attempt per ball, skipped entirely with zero WS clients (watcher-only
  spend), first to fall back. HTTP 429 opens a 60 s cooldown circuit
  breaker — no retry storms.
- **Dual Prisma schema**: identical models, Postgres for prod
  (`prisma/schema.prisma` + migrations + `DIRECT_URL` for migrate deploy),
  SQLite for local/tests (`prisma/schema.sqlite.prisma`, `db push`). No
  enums/Json columns, so both providers behave the same. Trade-off: two
  schema files to keep in sync (they are generated from one model block).
- **Redis optional**: pub/sub, sliding-window rate limits and the simulator
  lock sit behind one `Bus` interface; in-memory implementations are used
  when `REDIS_URL` is empty (single free instance). With Redis + multiple
  instances, only the lock holder simulates and events fan out via pub/sub.

## Data model

`User` (email unique, argon2id password hash — legacy scrypt/bcrypt hashes still verify, role fan/admin) · `Match` (id `demo`,
teams, currentCycle, lock fields) · `Ball` (matchId+seq unique, cycle,
innings, over, ball, legal, striker/non-striker/bowler, batterRuns, extras,
extraType, runs, wicket details, commentary + source, timestamp) ·
`Prediction` (unique per user/match/cycle/innings/over, bucket, points,
scored) · `ChatMessage` (match, user, name snapshot, text).

## Trade-offs / limits

- Single free instance sleeps after ~15 min idle (mitigated by a 5-minute
  external `/api/health` ping during judging); in-memory state means a
  restart replays from DB (fast, current cycle only) and WS clients
  reconnect with backoff + replay.
- Chat/ask rate limits and the simulator lock are per-instance without
  Redis; set `REDIS_URL` before scaling to multiple instances.
- Replay and balls endpoints cap at 2000 rows per request (egress); clients
  resume from their last seq, so this never bites in normal use.


## Performance on Render Free (0.1 CPU)

Measured live: one signup took 31.4s with pure-JS bcryptjs (cost 10 blocks
the event loop; ~137ms on a full local core). Fixes:

- **Passwords**: argon2id (OWASP minimum m=19456 KiB, t=2, p=1) via
  `@node-rs/argon2` prebuilt native binary, async off the event loop,
  max 2 concurrent hash/verify ops (19 MiB each) so auth bursts cannot
  starve broadcast. Hash ~39ms / verify ~27ms locally. Legacy scrypt
  (N=8192/4096) and bcrypt hashes still verify and rehash to argon2id
  in the background on login. Admin seed hashes only when creating.
- **Queries per ball: 1** (the ball insert). Prediction scoring queries run
  only when predictions are pending *and* an over/innings just completed
  (pending count tracked in memory). Commentary persistence is one batched
  raw UPDATE every ~5s/10 lines, off the ball path.
- **Broadcast**: each WS message is JSON-stringified once and the same string
  sent to all clients. Balls replay and chat history serve from memory
  (DB only for older seqs / at boot). Auth user lookup is cached 60s.
- **Logs**: slow requests (>1s), slow ball inserts and slow simulator ticks
  (>500ms) are logged with path/seq + ms for diagnosis.

## Memory indexes, pool and free-tier limits (current)

- **User index**: all users are loaded into memory at boot (`user_index_loaded`
  log with size); login and `requireAuth` read the index with zero DB queries.
  A login miss returns 401 with no DB query **only** when the index is
  provably loaded; otherwise it falls back to a bounded DB lookup, so a
  DB-existing user is never wrongly rejected. Signup is one insert (unique
  constraint → 409). Prediction creation reserves under the ball mutex and
  inserts in the background. These indexes are per-instance — correct for
  the single free instance; multi-instance would need DB/Redis recounts.
- **Connection pool**: database is **Supabase Free (Singapore)**.
  `DATABASE_URL` is the Transaction pooler (port 6543) with
  `pgbouncer=true&connection_limit=5&pool_timeout=10&connect_timeout=10`;
  `DIRECT_URL` is the Session pooler (port 5432), used only for
  migrations. Render Free (Singapore) serves the app; a UptimeRobot
  5-minute ping on `/api/health` keeps it awake.
  `PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK=1` avoids migrate advisory-lock stalls
  on back-to-back deploys. DB calls on request paths are single bounded
  attempts (no retry stacking); `GET /api/admin/db-health` (admin only)
  reports SELECT 1/user timings, `pg_stat_activity` states, ungranted locks,
  simulator/commentary timings and event-loop lag for diagnosis.
- **Commentary per ball**: **every ball immediately gets a template line**
  that rides with the ball; while ≥1 watcher is connected, one background
  AI attempt per ball may replace it **only within the free-tier caps**
  (6/min + 300/day, ask/moderation reserve, 429 → 60 s cooldown +
  template stands). Each line is grounded-validated against that ball
  before replacing the template. Diag counters (attempts/received/
  validated/rejected/llm-null) ride in `llmStats.commentaryDiag`.
- **Free-tier limits**: Render Free (Singapore, 0.1 CPU, sleeps after
  ~15 min idle — mitigated by a 5-minute UptimeRobot ping on `/api/health`),
  Supabase Free (Singapore, 500 MB storage / 5 GB egress —
  retention caps balls at 50,000 ≈20–30 MB; simulator runs 24×7 so the
  DB always sees activity; egress est. 1–2.5 GB/month, see README),
  Gemini free
  tier budgeted as above. Broadcast/snapshots serve from memory; the DB
  sees ~1 query per ball plus capped replay/auth/prediction/chat work, so
  egress stays small.
- **PWA**: manifest + generated icons + service worker (shell precache,
  cache-first hashed assets, network-first `/api/matches` snapshot with
  `x-kb-cached-at`, POSTs/other API never cached, `sw.js` no-cache).
