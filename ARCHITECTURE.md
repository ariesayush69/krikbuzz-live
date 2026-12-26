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
  │     └─ CommentaryService (batched, budgeted, background queue)
  ├─ Auth (argon2id m=19MiB,t=2,p=1 + JWT, role from DB with 60s cache)
  ├─ Chat (rate limit + blocklist/LLM moderation before broadcast)
  └─ Ask (LLM/keyword intent → code-built answer from match data)
  │
Prisma ── PostgreSQL (Neon, prod) / SQLite (local + tests, parallel schema)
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
- **Free-tier LLM budget** (`src/server/llm.ts`): global RPM/daily caps above
  per-feature caps; ask/moderation priority via reserve; commentary batched
  (≤6 balls/request), skipped entirely with zero WS clients, first to fall
  back. HTTP 429 opens a cooldown circuit breaker — no retry storms.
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
