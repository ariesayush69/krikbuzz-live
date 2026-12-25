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
  batch of up to 6 balls), never the whole match. Its line is then checked
  by code (`validateCommentary` in `src/server/commentary.ts`): one short
  line, and every number, number word ("six", "four") and player name in the
  line must come from that ball's data. Fail any check and the line is thrown
  away and replaced by a template built from the same data. The ball itself
  is broadcast before commentary is even attempted, so AI can never delay or
  corrupt the score. Budget caps, a zero-clients skip and a 429 cooldown mean
  the free Gemini tier is never overspent; templates cover the rest, and the
  llm/template counts are logged per line and shown in the UI.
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
fan-out is O(clients) JSON serialisation on one CPU. The database is not the
bottleneck — broadcast is from memory and balls are one small insert every
2.5 s — and neither is the LLM, which is budgeted and shared (one line per
ball for everyone).

Fix path, in order: (1) run several app instances behind a load balancer
with sticky WebSocket routing, sharing events through Redis pub/sub — the
`Bus` interface already supports this (`REDIS_URL`), including cross-instance
rate limits and the single-simulator lock; (2) serialise each ball message
once and reuse the string for all sockets, and add per-socket backpressure
limits (already: backed-up sockets are dropped); (3) move chat/leaderboard
reads to caches (leaderboard already is) and add a CDN for the static
frontend; (4) shard matches across instances by `matchId` when there is more
than one match. The scorecard derivation and prediction locking stay correct
because they depend on the stored ball sequence and DB constraints, not on
which instance serves a fan.
