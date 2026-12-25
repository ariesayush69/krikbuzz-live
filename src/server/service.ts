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
    dismissed: row.dismissed, commentary: row.commentary ?? null,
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
  private lastBallAt = 0;
  private persistedCycle = 1;

  constructor(private prisma: PrismaClient, private bus: Bus, llm: LlmProvider | null) {
    this.commentary = new CommentaryService(
      llm,
      async (seq, text, source) => {
        await this.prisma.ball.updateMany({ where: { matchId: MATCH_ID, seq }, data: { commentary: text, commentarySource: source } }).catch(() => undefined);
        const b = this.cycleBalls.find((x) => x.seq === seq);
        if (b) b.commentary = text;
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
    // Commentary source counts survive restarts (seeded from stored lines).
    const grouped = await this.prisma.ball.groupBy({ by: ['commentarySource'], where: { matchId: MATCH_ID, commentary: { not: null } }, _count: true }).catch(() => []);
    for (const g of grouped) {
      if (g.commentarySource === 'llm') this.commentary.stats.llm = g._count;
      if (g.commentarySource === 'template') this.commentary.stats.template = g._count;
    }
  }

  /** Boot rebuild: current cycle only (indexed), never a full-history scan.
   *  seq continues from the persisted maximum — it never resets. */
  async rebuildFromDb() {
    const match = await this.prisma.match.findUnique({ where: { id: MATCH_ID } });
    this.cycle = match?.currentCycle ?? 1;
    const maxBall = await this.prisma.ball.findFirst({ where: { matchId: MATCH_ID }, orderBy: { seq: 'desc' }, select: { seq: true, cycle: true } });
    this.lastSeq = maxBall?.seq ?? 0;
    if (maxBall && maxBall.cycle > this.cycle) this.cycle = maxBall.cycle;
    const rows = await this.prisma.ball.findMany({
      where: { matchId: MATCH_ID, cycle: this.cycle },
      orderBy: { seq: 'asc' }, take: 1000,
    });
    this.persistedCycle = this.cycle;
    this.cycleBalls = rows.map(ballToDTO);
    this.scorecard = deriveScorecard(MATCH_ID, this.cycle, this.cycleBalls, this.lastSeq);
  }

  snapshot() {
    return {
      type: 'snapshot', matchId: MATCH_ID,
      scorecard: this.scorecard,
      recentBalls: this.cycleBalls.slice(-30),
      leaderboard: this.leaderboardCache.slice(0, 20),
      commentaryStats: this.commentary.stats, llmStats: { ...llmStats },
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
      await this.bus.publish(EVENTS_CHANNEL, dto);
      await this.bus.publish(EVENTS_CHANNEL, { type: 'prediction_window', matchId: MATCH_ID, window: this.scorecard.predictionWindow });
      // Commentary in background — never delays the broadcast.
      this.commentary.enqueue(dto, this.scorecard);
      await this.scoreCompletedOvers();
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
    await this.bus.publish(EVENTS_CHANNEL, dto);
    this.commentary.enqueue(dto, this.scorecard);
    await this.scoreCompletedOvers();
    return dto;
  }

  /** Score predictions for overs that are complete, or whose innings ended
   *  early. Idempotent: only unscored rows are touched. */
  async scoreCompletedOvers() {
    if (!this.scorecard) return;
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
      if (updated.count > 0) changed = true;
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

  /** Create a prediction under the same mutex that records balls: the window
   *  check and insert are atomic w.r.t. the first delivery of the over. */
  async createPrediction(userId: string, innings: number, over: number, bucket: Bucket) {
    return this.mutex.run(async () => {
      const window = this.scorecard!.predictionWindow;
      if (innings !== window.innings || over !== window.over) {
        return { ok: false as const, status: 409, error: `Prediction window is for innings ${window.innings}, over ${window.over}; that over is locked or not open yet.` };
      }
      try {
        const prediction = await this.prisma.prediction.create({
          data: { userId, matchId: MATCH_ID, cycle: window.cycle, innings, over, bucket },
        });
        return { ok: true as const, prediction };
      } catch (err: any) {
        if (err?.code === 'P2002') return { ok: false as const, status: 409, error: 'You already predicted this over.' };
        throw err;
      }
    });
  }

  /** Simulator loop: one ball every 2.0-2.5s, forever, resuming immediately
   *  on boot. Only the lock holder simulates (Redis or DB lock). */
  startSimulator(ownerId: string) {
    let stopped = false;
    const tick = async () => {
      if (stopped) return;
      const started = Date.now();
      try {
        const holds = await this.bus.acquireLock(`simulator:${MATCH_ID}`, ownerId, 10000).catch(() => true);
        if (holds) await this.advanceBall();
      } catch (err) {
        console.error('[simulator] tick failed, will retry:', err instanceof Error ? err.message : err);
      }
      const base = config.simulatorIntervalMs; const interval = base < 1000 ? base : base - 500 + Math.random() * 500; // 2.0-2.5s at default 2500
      const wait = Math.max(50, interval - (Date.now() - started));
      setTimeout(tick, wait);
    };
    void tick();
    return () => { stopped = true; };
  }
}
