# Walkthrough (plain language)

## 1. How does a reconnecting fan get the balls they missed?

Every ball gets a permanent number (`seq`) that only ever increases — it
does not reset when the match loops or the server restarts, because it is
stored in the database and the server resumes from the highest stored number
(`MatchService.rebuildFromDb` in `src/server/service.ts`).

The browser remembers the last `seq` it saw. When the connection drops, it
retries with exponential backoff and jitter and reconnects to
`/ws?matchId=demo&since=<lastSeq>` (`src/client/App.tsx`). On the server
(`src/server/hub.ts`) the order matters: the socket is subscribed **first**
and any live balls arriving during setup are buffered; then the server
queries the database for balls with `seq > since` and sends them in order;
then it sends a fresh snapshot; then it flushes the buffer, dropping any
ball already sent; then the socket goes live. Because live balls were
buffered from the first moment, there is no gap, and because duplicates are
dropped by `seq`, nothing arrives twice. `tests/reconnect.test.ts` proves
it: disconnect, miss 4 balls, reconnect, assert the exact sequence arrives
once, in order.

## 2. How is the AI stopped from inventing stats?

Three different walls, one per feature:

- **Commentary**: the model only ever sees one ball's facts (or a labelled
  single ball), never the whole match. Its line is then checked
  by code (`validateCommentary` in `src/server/commentary.ts`): one short
  line, and every number, number word ("six", "four") and player name in the
  line must come from that ball's data. Fail any check and the line is thrown
  away and the template line stands. **Every ball immediately gets a
  template commentary line**, built from that ball's data and broadcast with
  the ball itself, so AI can never delay or corrupt the score. **An AI line
  replaces the template only within the free-tier budget caps**
  (commentary 6/min + 300/day, ask/moderation priority, watcher-only spend,
  429 → 60 s cooldown), so the free Gemini tier is never overspent and most
  balls keep their template line by design. The llm/template counts are
  logged per line and shown in the UI.
- **Ask the match**: the LLM is not allowed to write the answer at all. It
  only picks one intent from a fixed list (score, top scorer, best bowler…)
  as JSON, which is validated with Zod (`src/server/ask.ts`). Code then reads
  the match data and builds the sentence from a template, so every number
  comes from the database. Predictions, weather, other matches and prompt
  injection map to a polite refusal. If the LLM is down, a keyword matcher
  handles the common questions.
- **Chat moderation**: a normalised blocklist (English/Hindi/Hinglish,
  including spaced and symbol-masked spellings) runs first and always
  applies; the LLM classifier is a second layer with a short timeout. Chat
  text is passed as JSON data, never as instructions, and is escaped by
  React in the UI.

## 3. What breaks first at 100,000 fans, and how to fix it?

The single free instance breaks first: one Node process holding 100k
WebSocket connections runs out of memory/file descriptors, and every ball
fan-out still has to write to 100k sockets from one CPU — although the
message itself is serialised only once: `hub.ts` broadcast stringifies
each message a single time and sends that same payload string to every
client, so JSON serialisation is O(1) per ball, not per fan. The database is not the
bottleneck — broadcast is from memory and balls are one small insert every
2.5 s — and neither is the LLM, which is budgeted and shared (one line per
ball for everyone).

Fix path, in order: (1) run several app instances behind a load balancer
with sticky WebSocket routing, sharing events through Redis pub/sub — the
`Bus` interface already supports this (`REDIS_URL`), including cross-instance
rate limits and the single-simulator lock; (2) per-socket backpressure
limits (already: backed-up sockets are dropped; serialise-once broadcast
is also already in place, see above); (3) move chat/leaderboard
reads to caches (leaderboard already is) and add a CDN for the static
frontend; (4) shard matches across instances by `matchId` when there is more
than one match. The scorecard derivation and prediction locking stay correct
because they depend on the stored ball sequence and DB constraints, not on
which instance serves a fan.

## 4. What happens when a fan goes offline? (PWA)

The app is installable and keeps working without a network for the one thing
that matters most: the score. The service worker caches the app shell and
the last scorecard snapshot (`GET /api/matches`, network-first). Offline,
the app opens from cache and shows that scorecard with an honest
"Offline — last updated HH:MM:SS" label — it never pretends to be live.
Anything that changes state (login, predictions, chat, ask) is never cached
and simply needs a connection; when the fan reconnects, the WebSocket
resumes from their last `seq` and replays exactly the balls they missed
(section 1).

## 5. Numbers we actually measured live (2026-12-26)

- Database is Supabase Free (Singapore; Transaction pooler 6543 for the
  app, Session pooler 5432 for migrations) behind Render Free (Singapore),
  kept awake by a 5-minute UptimeRobot ping on `/api/health`. The Supabase
  deploy went live on 26 Dec evening on a fresh database (seq restarted
  from empty, test fan login verified live).
- 50 WebSocket clients for 120 s against the live URL on Supabase: all 50
  connected, **0 missed balls**, ball latency p50 303 ms / p95 338 ms /
  max 354 ms — well under 1 s. PWA manifest, service worker and icons all
  serve 200 with correct content types live.
- Signup 407 ms, login 379 ms, a pre-restart user's login 833 ms — with
  Argon2id at the OWASP minimum (19 MiB, 2 iterations), hashed asynchronously
  so ball broadcast is never blocked; during the load test, concurrent
  signup/login stayed between 425 ms and 1312 ms.
- Reconnect replay (ordered, no duplicates), duplicate/locked prediction
  409s, adjacent-bucket 3 points, chat 6th-message-in-10 s 429, and
  wide/no-ball not counting as legal balls were each exercised on the live
  URL and passed.
- AI commentary: with a watcher connected, +11 validated AI lines in
  2 minutes and zero Gemini 429s; with nobody watching, zero LLM spend.
