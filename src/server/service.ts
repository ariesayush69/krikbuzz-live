import type { PrismaClient } from '@prisma/client';
import type { BallDTO, Scorecard } from '../shared/types.js';
import { TEAM_A, TEAM_B, bucketPoints, deriveScorecard, nextBallContext, randomOutcome, type Bucket } from './cricket.js';
import { config } from './config.js';
import { EVENTS_CHANNEL, type Bus } from './bus.js';
import { CommentaryService } from './commentary.js';
import { hashPassword } from './password.js';
import { llmStats, type LlmProvider } from './llm.js';

export const MATCH_ID = 'demo';

export function ballToDTO(row: any): BallDTO {
  return {
    type: 'ball', matchId: row.matchId, seq: row.seq, cycle: row.cycle,
    innings: row.innings, over: row.over, ball: row.ball, legal: row.legal,
    striker: row.striker, nonStriker: row.nonStriker, bowler: row.bowler,
    batterRuns: row.batterRuns, extras: row.extras, extraType: row.extraType,
    runs: row.runs, wicket: row.wicket, wicketType: row.wicketType,
    dismissed: row.dismissed, commentary: row.commentary ?? null, commentarySource: row.commentarySource ?? null,
    timestamp: (row.timestamp instanceof Date ? row.timestamp : new Date(row.timestamp)).toISOString(),
  };
}

/** Simple async mutex: ball recording and prediction locking share it, so a
 *  prediction can never slip in after the first ball of its over. */
export class Mutex {
  private chain: Promise<unknown> = Promise.resolve();
  run<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.chain.then(fn, fn);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }
}

export interface LeaderboardEntry { rank: number; userId: string; name: string; points: number; }

export class MatchService {
  private mutex = new Mutex();
  // In-memory state (free-tier egress rule): broadcast + snapshot never query
  // the DB per client. DB is touched only for ball insert, capped replay,
  // auth, predictions, capped chat history and leaderboard refresh on scoring.
  cycleBalls: BallDTO[] = [];
  cycle = 1;
  lastSeq = 0;
  scorecard: Scorecard | null = null;
  leaderboardCache: LeaderboardEntry[] = [];
  commentary: CommentaryService;
  /** Unscored predictions, tracked in memory: zero pending = zero scoring
   *  queries per ball (was a findMany on every ball). */
  pendingPredictions = 0;
  /** In-memory user index (email -> user incl. hash), loaded at boot and
   *  updated on signup: login does ZERO DB queries. On Render Free each
   *  Prisma query costs ~1-2s of throttled query-engine CPU, so removing
   *  queries beats tuning them. (Single instance; a user created elsewhere
   *  is fetched once on index miss and then indexed.) */
  userIndex = new Map<string, { id: string; email: string; name: string; role: string; passwordHash: string }>();
  /** Same users by id, for requireAuth: zero DB queries when loaded. */
  userById = new Map<string, { id: string; email: string; name: string; role: string; passwordHash: string }>();
  /** True only when the boot user-index load SUCCEEDED. When true the
   *  index is authoritative (single instance): a login miss is an instant
   *  401 with ZERO DB queries, instead of a bounded-but-stacking lookup
   *  whose Promise.race timeout does not cancel the Prisma query or free
   *  its pool slot (the 18-23s login-nonexistent live timings). */
  userIndexLoaded = false;
  /** Prediction reservations made under the ball mutex; DB insert happens
   *  outside the mutex in the background (unique constraint still guards). */
  private reservedPredictions = new Set<string>();
  private predictionInserts = new Set<Promise<void>>();
  /** Last-50 chat cache, seeded at boot; GET chat never queries the DB. */
  chatCache: { id: string; userId: string; name: string; text: string; createdAt: string }[] = [];
  private commentaryQueue = new Map<number, { text: string; source: string }>();
  private commentaryFlushTimer: NodeJS.Timeout | null = null;
  private lastBallAt = 0;
  /** Diagnostic timings (admin db-health): last DB write costs + queue. */
  lastBallInsertMs: number | null = null;
  lastCommentaryFlushMs: number | null = null;
  lastSimulatorTickMs: number | null = null;
  get commentaryQueueDepth() { return this.commentaryQueue.size; }
  get pendingPredictionInserts() { return this.predictionInserts.size; }
  private persistedCycle = 1;
  // ---- Idle/retention state (free-tier survival) ----
  // Viewer = WS client connected OR matches/balls API hit. Health ping is
  // NOT a viewer. Simulator runs while viewed + IDLE_GRACE_MS after the
  // last viewer, then pauses DB writes so Neon can scale to zero. A new
  // viewer wakes it immediately (ball within 3s, then normal cadence).
  private readonly idleGraceMs: number;
  private readonly ballRetention: number;
  private readonly chatRetention: number;
  private wsViewers = 0;
  private lastViewerAt = Date.now(); // boot counts as activity: grace from start
  simulatorPaused = false;
  private wakeSimulator: (() => void) | null = null;
  /** Oldest ball seq still stored (retention floor); 0 = nothing deleted. */
  retainedFromSeq = 0;
  private retentionRunning = false;

  constructor(private prisma: PrismaClient, private bus: Bus, llm: LlmProvider | null,
    opts: { idleGraceMs?: number; ballRetention?: number; chatRetention?: number } = {}) {
    this.idleGraceMs = opts.idleGraceMs ?? config.idleGraceMs;
    this.ballRetention = opts.ballRetention ?? config.ballRetention;
    this.chatRetention = opts.chatRetention ?? config.chatRetention;
    this.commentary = new CommentaryService(
      llm,
      async (seq, text, source) => {
        // Memory first (stats/UI immediate); DB write is batched/debounced
        // off the ball path — no per-line updateMany.
        const b = this.cycleBalls.find((x) => x.seq === seq);
        if (b) { b.commentary = text; b.commentarySource = source; }
        this.queueCommentaryPersist(seq, text, source);
      },
      (msg) => { void this.bus.publish(EVENTS_CHANNEL, msg); },
    );
  }

  async init() {
    await this.prisma.match.upsert({
      where: { id: MATCH_ID },
      update: {},
      create: { id: MATCH_ID, teamA: TEAM_A, teamB: TEAM_B, currentCycle: 1 },
    });
    // Seed admin from env (idempotent). Hash only when creating — never on
    // every boot (hashing is the most expensive thing on 0.1 CPU).
    const adminEmail = config.adminEmail.toLowerCase();
    const existingAdmin = await this.prisma.user.findUnique({ where: { email: adminEmail }, select: { id: true, role: true } });
    if (!existingAdmin) {
      await this.prisma.user.create({
        data: { email: adminEmail, name: config.adminName, passwordHash: await hashPassword(config.adminPassword), role: 'admin' },
      });
    } else if (existingAdmin.role !== 'admin') {
      await this.prisma.user.update({ where: { email: adminEmail }, data: { role: 'admin' } });
    }
    await this.rebuildFromDb();
    await this.refreshLeaderboard();
    try {
      const users = await this.prisma.user.findMany();
      for (const u of users) this.registerUser(u);
      this.userIndexLoaded = true;
      console.log(JSON.stringify({ event: 'user_index_loaded', users: users.length }));
    } catch (err) {
      // Index stays unloaded: login falls back to one bounded DB lookup.
      console.warn(JSON.stringify({ event: 'user_index_load_failed', error: err instanceof Error ? err.message : String(err) }));
    }
    const pendingRows = await this.prisma.prediction.findMany({
      where: { matchId: MATCH_ID, scored: false },
      select: { userId: true, cycle: true, innings: true, over: true },
    }).catch(() => []);
    this.pendingPredictions = pendingRows.length;
    for (const r of pendingRows) this.reservedPredictions.add(`${r.userId}|${r.cycle}|${r.innings}|${r.over}`);
    const chatRows = await this.prisma.chatMessage.findMany({
      where: { matchId: MATCH_ID }, orderBy: { createdAt: 'desc' }, take: 50,
    }).catch(() => []);
    this.chatCache = chatRows.reverse().map((m) => ({ id: m.id, userId: m.userId, name: m.userName, text: m.text, createdAt: m.createdAt.toISOString() }));
    // Catch up any overs that completed while the server was down.
    if (this.pendingPredictions > 0) await this.scoreCompletedOvers();
    // Commentary source counts survive restarts (seeded from stored lines).
    const matchRow = await this.prisma.match.findUnique({ where: { id: MATCH_ID }, select: { retiredLlm: true, retiredTemplate: true } }).catch(() => null);
    this.commentary.stats.llm = matchRow?.retiredLlm ?? 0;
    this.commentary.stats.template = matchRow?.retiredTemplate ?? 0;
    const grouped = await this.prisma.ball.groupBy({ by: ['commentarySource'], where: { matchId: MATCH_ID, commentary: { not: null } }, _count: true }).catch(() => []);
    for (const g of grouped) {
      if (g.commentarySource === 'llm') this.commentary.stats.llm += g._count;
      if (g.commentarySource === 'template') this.commentary.stats.template += g._count;
    }
    // Enforce retention once at boot (after scoring catch-up above, so no
    // unscored over loses its balls). Fire-and-forget: never delays boot.
    void this.runRetention().catch(() => undefined);
  }

  /** Boot rebuild: current cycle only (indexed), never a full-history scan.
   *  seq continues from the persisted maximum — it never resets. */
  async rebuildFromDb() {
    const match = await this.prisma.match.findUnique({ where: { id: MATCH_ID } });
    this.cycle = match?.currentCycle ?? 1;
    const maxBall = await this.prisma.ball.findFirst({ where: { matchId: MATCH_ID }, orderBy: { seq: 'desc' }, select: { seq: true, cycle: true } });
    // seq never resets: persisted high-water mark wins if retention (or
    // anything else) removed the newest rows.
    this.lastSeq = Math.max(maxBall?.seq ?? 0, match?.lastSeq ?? 0);
    const minBall = await this.prisma.ball.findFirst({ where: { matchId: MATCH_ID }, orderBy: { seq: 'asc' }, select: { seq: true } });
    this.retainedFromSeq = minBall?.seq ?? 0;
    if (maxBall && maxBall.cycle > this.cycle) this.cycle = maxBall.cycle;
    const rows = await this.prisma.ball.findMany({
      where: { matchId: MATCH_ID, cycle: this.cycle },
      orderBy: { seq: 'asc' }, take: 1000,
    });
    this.persistedCycle = this.cycle;
    this.cycleBalls = rows.map(ballToDTO);
    this.scorecard = deriveScorecard(MATCH_ID, this.cycle, this.cycleBalls, this.lastSeq);
  }

  /** Balls after `since` from memory when the range is covered by the
   *  current cycle; null means the caller must query the DB (older seqs). */
  ballsSince(since: number): BallDTO[] | null {
    if (since >= this.lastSeq) return [];
    const first = this.cycleBalls[0];
    if (!first || since < first.seq - 1) return null;
    return this.cycleBalls.filter((b) => b.seq > since).slice(0, 2000);
  }

  pushChat(msg: { id: string; userId: string; name: string; text: string; createdAt: string }) {
    this.chatCache.push(msg);
    if (this.chatCache.length > 50) this.chatCache.splice(0, this.chatCache.length - 50);
  }

  private queueCommentaryPersist(seq: number, text: string, source: string) {
    this.commentaryQueue.set(seq, { text, source });
    if (this.commentaryQueue.size >= 10) { void this.flushCommentaryPersist(); return; }
    if (!this.commentaryFlushTimer) {
      this.commentaryFlushTimer = setTimeout(() => { this.commentaryFlushTimer = null; void this.flushCommentaryPersist(); }, 5000);
      this.commentaryFlushTimer.unref?.();
    }
  }

  /** One raw UPDATE for the whole batch (Postgres + SQLite CASE syntax). */
  async flushCommentaryPersist() {
    if (this.commentaryFlushTimer) { clearTimeout(this.commentaryFlushTimer); this.commentaryFlushTimer = null; }
    if (!this.commentaryQueue.size) return;
    const entries = [...this.commentaryQueue.entries()];
    this.commentaryQueue.clear();
    const params: unknown[] = [];
    // Postgres uses $n placeholders, SQLite uses ?. Pick by datasource URL.
    const isPostgres = config.databaseUrl.startsWith('postgres');
    const ph = (n: number) => (isPostgres ? `$${n}` : '?');
    const textCases: string[] = []; const sourceCases: string[] = []; const seqMarks: string[] = [];
    // Params must be pushed in SQL-text order (SQLite ? is positional).
    for (const [seq, { text }] of entries) {
      params.push(seq, text); textCases.push(`WHEN ${ph(params.length - 1)} THEN ${ph(params.length)}`);
    }
    for (const [seq, { source }] of entries) {
      params.push(seq, source); sourceCases.push(`WHEN ${ph(params.length - 1)} THEN ${ph(params.length)}`);
    }
    for (const [seq] of entries) {
      params.push(seq); seqMarks.push(ph(params.length));
    }
    params.push(MATCH_ID);
    const sql = `UPDATE "Ball" SET "commentary" = CASE "seq" ${textCases.join(' ')} END, "commentarySource" = CASE "seq" ${sourceCases.join(' ')} END WHERE "seq" IN (${seqMarks.join(',')}) AND "matchId" = ${ph(params.length)}`;
    const flushStarted = Date.now();
    await this.prisma.$executeRawUnsafe(sql, ...params).catch((err) => {
      console.warn('[commentary] batch persist failed:', err instanceof Error ? err.message : err);
    });
    this.lastCommentaryFlushMs = Date.now() - flushStarted;
  }

  snapshot() {
    return {
      type: 'snapshot', matchId: MATCH_ID,
      scorecard: this.scorecard,
      recentBalls: this.cycleBalls.slice(-30),
      leaderboard: this.leaderboardCache.slice(0, 20),
      commentaryStats: this.commentary.stats, llmStats: { ...llmStats, commentaryDiag: { ...this.commentary.diag } },
    };
  }

  /** Advance by one ball: save to DB first (with retry so a cold Neon never
   *  kills the loop), then publish in seq order from memory. */
  async advanceBall(): Promise<BallDTO> {
    return this.mutex.run(async () => {
      const ctx = nextBallContext(this.cycle, this.cycleBalls);
      if (ctx.cycle !== this.cycle) { this.cycle = ctx.cycle; this.cycleBalls = []; }
      const outcome = randomOutcome();
      const runs = outcome.batterRuns + outcome.extras;
      const legalAfter = ctx.ballInOverLegalAfter + (outcome.legal ? 1 : 0);
      const seq = this.lastSeq + 1;
      const data = {
        matchId: MATCH_ID, seq, cycle: ctx.cycle, innings: ctx.innings,
        over: ctx.over, ball: legalAfter, legal: outcome.legal,
        striker: ctx.striker, nonStriker: ctx.nonStriker, bowler: ctx.bowler,
        batterRuns: outcome.batterRuns, extras: outcome.extras, extraType: outcome.extraType,
        runs, wicket: outcome.wicket, wicketType: outcome.wicketType,
        dismissed: outcome.wicket ? ctx.striker : null,
      };
      let row: any = null;
      let lastErr: unknown = null;
      const insertStarted = Date.now();
      for (let attempt = 0; attempt < 4 && !row; attempt++) {
        try {
          row = await this.prisma.ball.create({ data });
          if (ctx.cycle !== this.persistedCycle) {
            this.persistedCycle = ctx.cycle;
            await this.prisma.match.update({ where: { id: MATCH_ID }, data: { currentCycle: ctx.cycle } }).catch(() => undefined);
          }
        } catch (err: any) {
          lastErr = err;
          if (err?.code === 'P2002') { // seq taken (another instance): resync and retry with next seq
            await this.rebuildFromDb();
            return this.advanceBallLockedRetry();
          }
          await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
        }
      }
      if (!row) throw lastErr instanceof Error ? lastErr : new Error('ball insert failed');
      const insertMs = Date.now() - insertStarted;
      this.lastBallInsertMs = insertMs;
      if (insertMs > 500) console.warn(JSON.stringify({ event: 'slow_ball_insert', seq, ms: insertMs }));

      const now = Date.now();
      if (this.lastBallAt && now - this.lastBallAt > 3000) {
        console.warn(`[simulator] ball gap ${now - this.lastBallAt}ms (seq ${seq})`);
      }
      this.lastBallAt = now;
      this.lastSeq = seq;
      const dto = ballToDTO(row);
      this.cycleBalls.push(dto);
      this.scorecard = deriveScorecard(MATCH_ID, this.cycle, this.cycleBalls, this.lastSeq);
      dto.scorecard = this.scorecard;
      // Publish after save, in seq order (mutex serialises this).
      dto.commentary = this.commentary.enqueue(dto, this.scorecard);
      dto.commentarySource = 'template';
      await this.bus.publish(EVENTS_CHANNEL, dto);
      await this.bus.publish(EVENTS_CHANNEL, { type: 'prediction_window', matchId: MATCH_ID, window: this.scorecard.predictionWindow });
      await this.scoreIfNeeded(dto);
      return dto;
    });
  }

  private async advanceBallLockedRetry(): Promise<BallDTO> {
    // Already inside the mutex via advanceBall's caller path after resync:
    // simply re-run the core by releasing through a fresh advance on next tick.
    // To keep seq order, do the insert inline here.
    const ctx = nextBallContext(this.cycle, this.cycleBalls);
    if (ctx.cycle !== this.cycle) { this.cycle = ctx.cycle; this.cycleBalls = []; }
    const outcome = randomOutcome();
    const seq = this.lastSeq + 1;
    const row = await this.prisma.ball.create({
      data: {
        matchId: MATCH_ID, seq, cycle: ctx.cycle, innings: ctx.innings, over: ctx.over,
        ball: ctx.ballInOverLegalAfter + (outcome.legal ? 1 : 0), legal: outcome.legal,
        striker: ctx.striker, nonStriker: ctx.nonStriker, bowler: ctx.bowler,
        batterRuns: outcome.batterRuns, extras: outcome.extras, extraType: outcome.extraType,
        runs: outcome.batterRuns + outcome.extras, wicket: outcome.wicket,
        wicketType: outcome.wicketType, dismissed: outcome.wicket ? ctx.striker : null,
      },
    });
    this.lastSeq = seq;
    const dto = ballToDTO(row);
    this.cycleBalls.push(dto);
    this.scorecard = deriveScorecard(MATCH_ID, this.cycle, this.cycleBalls, this.lastSeq);
    dto.scorecard = this.scorecard;
    dto.commentary = this.commentary.enqueue(dto, this.scorecard);
    dto.commentarySource = 'template';
    await this.bus.publish(EVENTS_CHANNEL, dto);
    await this.scoreIfNeeded(dto);
    return dto;
  }

  /** Only touch the DB for scoring when predictions are actually pending
   *  AND this ball completed an over or ended an innings/match. */
  private async scoreIfNeeded(dto: BallDTO) {
    if (this.pendingPredictions <= 0 || !this.scorecard) return;
    const overComplete = dto.legal && dto.ball >= 6;
    const inningsEnded = (this.scorecard.innings[dto.innings - 1]?.complete ?? false) || this.scorecard.matchComplete;
    if (overComplete || inningsEnded) await this.scoreCompletedOvers();
  }

  /** Score predictions for overs that are complete, or whose innings ended
   *  early. Idempotent: only unscored rows are touched. */
  async scoreCompletedOvers() {
    if (!this.scorecard || this.pendingPredictions <= 0) return;
    // Reserved predictions insert in the background; make sure they are in
    // the DB before scoring queries for them.
    if (this.predictionInserts.size) await Promise.allSettled([...this.predictionInserts]);
    const pending = await this.prisma.prediction.findMany({
      where: { matchId: MATCH_ID, scored: false },
      take: 500,
    }).catch(() => []);
    if (!pending.length) return;
    let changed = false;
    for (const p of pending) {
      // Balls for that over: from memory when current cycle, else DB (rare).
      let overBalls: BallDTO[];
      if (p.cycle === this.cycle) {
        overBalls = this.cycleBalls.filter((b) => b.innings === p.innings && b.over === p.over);
      } else if (p.cycle < this.cycle) {
        const rows = await this.prisma.ball.findMany({ where: { matchId: MATCH_ID, cycle: p.cycle, innings: p.innings, over: p.over }, orderBy: { seq: 'asc' } });
        overBalls = rows.map(ballToDTO);
      } else {
        continue; // future cycle, not started
      }
      const legal = overBalls.filter((b) => b.legal).length;
      const inningsCard = p.cycle === this.cycle ? this.scorecard.innings[p.innings - 1] : null;
      const inningsEnded = p.cycle < this.cycle || (inningsCard?.complete ?? false) || this.scorecard.matchComplete;
      const overComplete = legal >= 6;
      // Innings ended before this over was bowled at all -> score on 0 runs.
      const neverBowled = inningsEnded && overBalls.length === 0 && p.cycle <= this.cycle &&
        (p.cycle < this.cycle || (inningsCard?.complete ?? false));
      if (!overComplete && !inningsEnded) continue;
      if (!overComplete && overBalls.length === 0 && !neverBowled) continue;
      if (!overComplete && !inningsEnded) continue;
      // Only score a partial over once its innings has actually ended.
      if (!overComplete && p.cycle === this.cycle && !(inningsCard?.complete || this.scorecard.matchComplete)) continue;
      const actualRuns = overBalls.reduce((s, b) => s + b.runs, 0);
      const points = bucketPoints(p.bucket as Bucket, actualRuns);
      const updated = await this.prisma.prediction.updateMany({
        where: { id: p.id, scored: false },
        data: { points, scored: true },
      });
      if (updated.count > 0) { changed = true; this.pendingPredictions = Math.max(0, this.pendingPredictions - updated.count); }
    }
    if (changed) {
      await this.refreshLeaderboard();
      await this.bus.publish(EVENTS_CHANNEL, { type: 'leaderboard', matchId: MATCH_ID, leaderboard: this.leaderboardCache.slice(0, 20) });
    }
  }

  async refreshLeaderboard() {
    const grouped = await this.prisma.prediction.groupBy({
      by: ['userId'],
      where: { matchId: MATCH_ID, scored: true },
      _sum: { points: true },
      _max: { createdAt: true },
    }).catch(() => []);
    if (!grouped.length) { this.leaderboardCache = []; return; }
    const users = await this.prisma.user.findMany({
      where: { id: { in: grouped.map((g) => g.userId) } },
      select: { id: true, name: true },
    });
    const nameById = new Map(users.map((u) => [u.id, u.name]));
    // Consistent tie-break: points desc, earliest last-scored prediction, name.
    const sorted = grouped
      .map((g) => ({ userId: g.userId, name: nameById.get(g.userId) ?? 'Fan', points: g._sum.points ?? 0, lastAt: g._max.createdAt?.getTime() ?? 0 }))
      .sort((a, b) => b.points - a.points || a.lastAt - b.lastAt || a.name.localeCompare(b.name));
    this.leaderboardCache = sorted.map((e, i) => ({ rank: i + 1, userId: e.userId, name: e.name, points: e.points }));
  }

  registerUser(u: { id: string; email: string; name: string; role: string; passwordHash: string }) {
    this.userIndex.set(u.email, u);
    this.userById.set(u.id, u);
  }

  /** Prediction window-lock semantics: validation + reservation happen
   *  under the same mutex that records balls (so a prediction can never
   *  slip in after the first ball of its over), but the DB insert runs
   *  OUTSIDE the mutex in the background — the request no longer waits on
   *  Neon or queues behind a ball insert. The DB unique constraint
   *  (userId,matchId,cycle,innings,over) still guards duplicates across
   *  restarts; reservations are seeded from pending rows at boot. */
  async createPrediction(userId: string, innings: number, over: number, bucket: Bucket) {
    const started = Date.now();
    const reserved = await this.mutex.run(async () => {
      const mutexWaitMs = Date.now() - started;
      const window = this.scorecard!.predictionWindow;
      if (innings !== window.innings || over !== window.over) {
        return { ok: false as const, status: 409, mutexWaitMs, error: `Prediction window is for innings ${window.innings}, over ${window.over}; that over is locked or not open yet.` };
      }
      const key = `${userId}|${window.cycle}|${innings}|${over}`;
      if (this.reservedPredictions.has(key)) {
        return { ok: false as const, status: 409, mutexWaitMs, error: 'You already predicted this over.' };
      }
      this.reservedPredictions.add(key);
      this.pendingPredictions += 1;
      return { ok: true as const, mutexWaitMs, key, cycle: window.cycle };
    });
    console.log(JSON.stringify({ event: 'prediction_timing', ok: reserved.ok, mutexWaitMs: reserved.mutexWaitMs, totalMs: Date.now() - started }));
    if (!reserved.ok) return reserved;
    const data = { userId, matchId: MATCH_ID, cycle: reserved.cycle, innings, over, bucket };
    const insert = (async () => {
      const dbStarted = Date.now();
      for (let attempt = 0; attempt < 4; attempt++) {
        try {
          await this.prisma.prediction.create({ data });
          console.log(JSON.stringify({ event: 'prediction_insert', dbMs: Date.now() - dbStarted, attempt }));
          return;
        } catch (err: any) {
          if (err?.code === 'P2002') return; // already persisted (restart race)
          if (attempt === 3) {
            console.error(JSON.stringify({ event: 'prediction_insert_failed', dbMs: Date.now() - dbStarted, error: err instanceof Error ? err.message : String(err) }));
            this.reservedPredictions.delete(reserved.key);
            this.pendingPredictions = Math.max(0, this.pendingPredictions - 1);
            return;
          }
          await new Promise((r) => setTimeout(r, 500 * (attempt + 1)));
        }
      }
    })();
    this.predictionInserts.add(insert);
    void insert.finally(() => this.predictionInserts.delete(insert));
    return {
      ok: true as const,
      prediction: { id: `reserved-${reserved.key}`, ...data, points: 0, scored: false, createdAt: new Date().toISOString() },
    };
  }

  /** A viewer arrived (WS connect or matches/balls API). Wakes a paused
   *  simulator immediately so the next ball lands within 3s. */
  noteViewer() {
    this.lastViewerAt = Date.now();
    if (this.simulatorPaused) this.wakeSimulator?.();
  }

  setWsViewers(count: number) {
    this.wsViewers = count;
    if (count > 0) this.noteViewer();
    else this.lastViewerAt = Date.now(); // grace runs from last viewer leaving
  }

  isIdle(now = Date.now()): boolean {
    return this.wsViewers === 0 && now - this.lastViewerAt >= this.idleGraceMs;
  }

  /** Retention: keep the last `ballRetention` balls; delete older ones in
   *  batches. Never deletes: current-cycle balls (scorecard rebuild),
   *  balls of cycles with unscored predictions, predictions, users or
   *  leaderboard data. Commentary lives on the ball row and goes with it;
   *  its counts move to retired counters so AI totals never shrink.
   *  Chat is capped at the last `chatRetention` messages. */
  async runRetention(): Promise<{ ballsDeleted: number; chatDeleted: number }> {
    if (this.retentionRunning) return { ballsDeleted: 0, chatDeleted: 0 };
    this.retentionRunning = true;
    let ballsDeleted = 0; let chatDeleted = 0;
    try {
      const cutoff = this.lastSeq - this.ballRetention;
      if (cutoff > 0) {
        const unscored = await this.prisma.prediction.findMany({
          where: { matchId: MATCH_ID, scored: false }, select: { cycle: true }, distinct: ['cycle'],
        }).catch(() => []);
        const protectedCycles = [...new Set([this.cycle, ...unscored.map((r) => r.cycle)])];
        for (let batch = 0; batch < 20; batch++) {
          const rows = await this.prisma.ball.findMany({
            where: { matchId: MATCH_ID, seq: { lte: cutoff }, cycle: { notIn: protectedCycles } },
            orderBy: { seq: 'asc' }, take: 1000,
            select: { id: true, seq: true, commentary: true, commentarySource: true },
          });
          if (!rows.length) break;
          const retiredLlm = rows.filter((r) => r.commentary && r.commentarySource === 'llm').length;
          const retiredTemplate = rows.filter((r) => r.commentary && r.commentarySource === 'template').length;
          const deleted = await this.prisma.ball.deleteMany({ where: { id: { in: rows.map((r) => r.id) } } });
          ballsDeleted += deleted.count;
          this.retainedFromSeq = Math.max(this.retainedFromSeq, rows[rows.length - 1].seq + 1);
          await this.prisma.match.update({
            where: { id: MATCH_ID },
            data: {
              lastSeq: this.lastSeq,
              retiredLlm: { increment: retiredLlm },
              retiredTemplate: { increment: retiredTemplate },
            },
          }).catch(() => undefined);
          if (rows.length < 1000) break;
        }
      }
      const chatCount = await this.prisma.chatMessage.count({ where: { matchId: MATCH_ID } }).catch(() => 0);
      if (chatCount > this.chatRetention) {
        const excess = await this.prisma.chatMessage.findMany({
          where: { matchId: MATCH_ID }, orderBy: { createdAt: 'asc' },
          take: chatCount - this.chatRetention, select: { id: true },
        });
        const deleted = await this.prisma.chatMessage.deleteMany({ where: { id: { in: excess.map((r) => r.id) } } });
        chatDeleted = deleted.count;
      }
      if (ballsDeleted || chatDeleted) {
        console.log(JSON.stringify({ event: 'retention', ballsDeleted, chatDeleted, retainedFromSeq: this.retainedFromSeq, lastSeq: this.lastSeq }));
      }
    } finally {
      this.retentionRunning = false;
    }
    return { ballsDeleted, chatDeleted };
  }

  /** Simulator loop: one ball every 2.0-2.5s while viewed (plus grace),
   *  paused with zero DB writes when idle so Neon can sleep. Only the
   *  lock holder simulates (Redis or DB lock). */
  startSimulator(ownerId: string) {
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;
    const schedule = (ms: number) => {
      if (stopped) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void tick(); }, ms);
      timer.unref?.();
    };
    const tick = async () => {
      if (stopped) return;
      if (this.isIdle()) {
        if (!this.simulatorPaused) {
          this.simulatorPaused = true;
          console.log(JSON.stringify({ event: 'simulator_paused_idle', lastSeq: this.lastSeq, graceMs: this.idleGraceMs }));
        }
        schedule(Math.min(30000, Math.max(250, this.idleGraceMs)));
        return;
      }
      if (this.simulatorPaused) {
        this.simulatorPaused = false;
        console.log(JSON.stringify({ event: 'simulator_woke', lastSeq: this.lastSeq }));
      }
      const started = Date.now();
      try {
        const holds = await this.bus.acquireLock(`simulator:${MATCH_ID}`, ownerId, 10000).catch(() => true);
        if (holds) {
          const ball = await this.advanceBall();
          // Retention every ~500 balls (~21 min viewed): rare, batched,
          // off the ball path.
          if (ball.seq % 500 === 0) void this.runRetention().catch(() => undefined);
        }
      } catch (err) {
        console.error('[simulator] tick failed, will retry:', err instanceof Error ? err.message : err);
      }
      const tickMs = Date.now() - started;
      this.lastSimulatorTickMs = tickMs;
      if (tickMs > 500) console.warn(JSON.stringify({ event: 'slow_simulator_tick', ms: tickMs, seq: this.lastSeq }));
      const base = config.simulatorIntervalMs; const interval = base < 1000 ? base : base - 500 + Math.random() * 500; // 2.0-2.5s at default 2500
      let wait = Math.max(50, interval - (Date.now() - started));
      // No WS viewers: wake at grace expiry to pause promptly instead of
      // bowling one more ball after the grace has already run out.
      if (this.wsViewers === 0) {
        wait = Math.min(wait, Math.max(50, this.lastViewerAt + this.idleGraceMs - Date.now()));
      }
      schedule(wait);
    };
    // Wake = cancel the idle sleep and tick NOW (ball within 3s).
    this.wakeSimulator = () => { if (!stopped) { if (timer) clearTimeout(timer); timer = null; void tick(); } };
    void tick();
    return () => { stopped = true; if (timer) clearTimeout(timer); this.wakeSimulator = null; };
  }
}
