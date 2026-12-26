import express, { type NextFunction, type Request, type Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { PrismaClient } from '@prisma/client';
import { config } from './config.js';
import { EVENTS_CHANNEL, type Bus } from './bus.js';
import { MATCH_ID, MatchService, ballToDTO } from './service.js';
import { isAbusive } from './moderation.js';
import { answerIntent, mapIntent } from './ask.js';
import { llmStats, type LlmProvider } from './llm.js';
import { hashPassword, verifyPassword } from './password.js';

declare global {
  namespace Express { interface Request { user?: { id: string; email: string; name: string; role: string }; } }
}

const signupSchema = z.object({
  email: z.string().email().max(200),
  password: z.string().min(6).max(200),
  name: z.string().trim().min(1).max(80),
  // role is deliberately ignored: signup always creates a fan.
}).passthrough();
const loginSchema = z.object({ email: z.string().email(), password: z.string().min(1) });
const predictionSchema = z.object({
  innings: z.number().int().min(1).max(2),
  over: z.number().int().min(1).max(20),
  bucket: z.enum(['0-5', '6-10', '11+']),
});
const chatSchema = z.object({ text: z.string().trim().min(1).max(500) });
const askSchema = z.object({ question: z.string().trim().min(1).max(500) });
const simulateSchema = z.object({ count: z.number().int().min(1).max(50).optional() }).passthrough();

function publicUser(u: { id: string; email: string; name: string; role: string }) {
  return { id: u.id, email: u.email, name: u.name, role: u.role };
}
function signToken(u: { id: string; email: string; role: string }) {
  return jwt.sign({ sub: u.id, email: u.email, role: u.role }, config.jwtSecret, { expiresIn: config.jwtExpiresIn as any });
}

export function createApp(prisma: PrismaClient, bus: Bus, service: MatchService, llm: LlmProvider | null) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '64kb' }));
  // Slow-request log (path + ms only, never bodies/secrets).
  app.use((req, res, next) => {
    const started = Date.now();
    res.on('finish', () => {
      const ms = Date.now() - started;
      if (ms > 1000) console.warn(JSON.stringify({ event: 'slow_request', method: req.method, path: req.path, status: res.statusCode, ms }));
    });
    next();
  });

  // Tiny health endpoint (also the uptime-ping target on free hosting).
  app.get('/api/health', (_req, res) => { res.json({ status: 'ok' }); });

  // 60s in-memory user cache: role still comes from the DB on cache fill,
  // but authenticated requests no longer query Neon every time.
  const userCache = new Map<string, { user: { id: string; email: string; name: string; role: string }; expires: number }>();

  async function requireAuth(req: Request, res: Response, next: NextFunction) {
    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (!token) return res.status(401).json({ error: 'authentication required' });
    try {
      const payload = jwt.verify(token, config.jwtSecret) as { sub: string };
      // Role is checked on the server from the database, not the token claim
      // (60s cache; a role change takes effect within a minute).
      const cached = userCache.get(payload.sub);
      let user = cached && cached.expires > Date.now() ? cached.user : null;
      if (!user) {
        user = await prisma.user.findUnique({ where: { id: payload.sub }, select: { id: true, email: true, name: true, role: true } });
        if (user) userCache.set(payload.sub, { user, expires: Date.now() + 60_000 });
      }
      if (!user) return res.status(401).json({ error: 'invalid token' });
      req.user = user;
      next();
    } catch {
      return res.status(401).json({ error: 'invalid or expired token' });
    }
  }

  function matchOr404(req: Request, res: Response): boolean {
    if (req.params.id !== MATCH_ID) { res.status(404).json({ error: 'unknown match' }); return false; }
    return true;
  }

  // ---- Auth (M1) ----
  // Bounded DB wait + one retry: a stalled pooler connection (the 37s
  // login outlier) must not hold a request hostage. Logs attribute the
  // next outlier: dbMs vs hashMs vs totalMs, plus timeout/retry events.
  async function withDbTimeout<T>(op: string, fn: () => Promise<T>, timeoutMs = 6000): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await Promise.race([
          fn(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`db timeout ${op}`)), timeoutMs)),
        ]);
      } catch (err: any) {
        lastErr = err;
        if (err?.code === 'P2002') throw err; // unique violation: definitive
        console.warn(JSON.stringify({ event: 'db_timeout_retry', op, attempt, error: err instanceof Error ? err.message : String(err) }));
      }
    }
    throw lastErr;
  }

  app.post('/api/auth/signup', async (req, res) => {
    const started = Date.now();
    const parsed = signupSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid input', details: parsed.error.issues.map((i) => i.message) });
    const email = parsed.data.email.toLowerCase();
    // Memory index first (zero DB queries); unique constraint is the
    // authoritative duplicate guard, so no pre-check query is needed.
    if (service.userIndex.has(email)) return res.status(409).json({ error: 'email already registered' });
    const hashStarted = Date.now();
    const passwordHash = await hashPassword(parsed.data.password);
    const hashMs = Date.now() - hashStarted;
    const dbStarted = Date.now();
    try {
      const user = await withDbTimeout('signup_create', () =>
        prisma.user.create({ data: { email, name: parsed.data.name, passwordHash, role: 'fan' } }));
      service.registerUser(user);
      userCache.set(user.id, { user: publicUser(user), expires: Date.now() + 60_000 });
      console.log(JSON.stringify({ event: 'auth_timing', op: 'signup', dbMs: Date.now() - dbStarted, hashMs, totalMs: Date.now() - started }));
      return res.status(201).json({ token: signToken(user), user: publicUser(user) });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        // Either a real duplicate, or our own first attempt landed after a
        // timeout and the retry hit the unique constraint.
        const existing = await prisma.user.findUnique({ where: { email } }).catch(() => null);
        if (existing && existing.passwordHash === passwordHash) {
          service.registerUser(existing);
          console.log(JSON.stringify({ event: 'auth_timing', op: 'signup', recovered: true, dbMs: Date.now() - dbStarted, hashMs, totalMs: Date.now() - started }));
          return res.status(201).json({ token: signToken(existing), user: publicUser(existing) });
        }
        if (existing) service.registerUser(existing);
        return res.status(409).json({ error: 'email already registered' });
      }
      throw err;
    }
  });

  app.post('/api/auth/login', async (req, res) => {
    const started = Date.now();
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid input' });
    const email = parsed.data.email.toLowerCase();
    // Login reads the in-memory user index: zero DB queries on the hot path.
    let user = service.userIndex.get(email) ?? null;
    let dbMs = 0;
    if (!user) {
      const dbStarted = Date.now();
      user = await withDbTimeout('login_lookup', () => prisma.user.findUnique({ where: { email } })).catch(() => null);
      dbMs = Date.now() - dbStarted;
      if (user) service.registerUser(user);
    }
    const hashStarted = Date.now();
    const ok = !!user && (await verifyPassword(parsed.data.password, user.passwordHash));
    const hashMs = Date.now() - hashStarted;
    console.log(JSON.stringify({ event: 'auth_timing', op: 'login', cacheHit: dbMs === 0, dbMs, hashMs, totalMs: Date.now() - started }));
    if (!user || !ok) return res.status(401).json({ error: 'invalid email or password' });
    userCache.set(user.id, { user: publicUser(user), expires: Date.now() + 60_000 });
    return res.json({ token: signToken(user), user: publicUser(user) });
  });

  app.get('/api/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user!) }));

  // ---- Matches & balls (M2) ----
  app.get('/api/matches', (_req, res) => {
    const card = service.scorecard;
    res.json({
      matches: [{
        id: MATCH_ID, teamA: card?.teamA, teamB: card?.teamB, status: 'live',
        cycle: service.cycle, lastSeq: service.lastSeq,
        scorecard: card, predictionWindow: card?.predictionWindow,
        commentaryStats: service.commentary.stats, llmStats: { ...llmStats },
      }],
    });
  });

  app.get('/api/matches/:id/balls', async (req, res) => {
    if (!matchOr404(req, res)) return;
    const sinceRaw = req.query.since;
    const since = sinceRaw === undefined ? 0 : Number(sinceRaw);
    if (!Number.isFinite(since) || since < 0) return res.status(400).json({ error: 'since must be a non-negative number' });
    const fromMemory = service.ballsSince(Math.floor(since));
    if (fromMemory) return res.json({ balls: fromMemory });
    const rows = await prisma.ball.findMany({
      where: { matchId: MATCH_ID, seq: { gt: Math.floor(since) } },
      orderBy: { seq: 'asc' }, take: 2000,
    });
    return res.json({ balls: rows.map(ballToDTO) });
  });

  // ---- Predictions & leaderboard (M4) ----
  app.post('/api/matches/:id/predictions', requireAuth, async (req, res) => {
    if (!matchOr404(req, res)) return;
    const parsed = predictionSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid input: innings (1-2), over (1-20), bucket 0-5 | 6-10 | 11+' });
    const result = await service.createPrediction(req.user!.id, parsed.data.innings, parsed.data.over, parsed.data.bucket);
    if (!result.ok) return res.status(result.status).json({ error: result.error });
    return res.status(201).json({ prediction: result.prediction, window: service.scorecard?.predictionWindow });
  });

  app.get('/api/matches/:id/leaderboard', (req, res) => {
    if (!matchOr404(req, res)) return;
    return res.json({ leaderboard: service.leaderboardCache.slice(0, 100) });
  });

  app.get('/api/matches/:id/predictions/me', requireAuth, async (req, res) => {
    if (!matchOr404(req, res)) return;
    const predictions = await prisma.prediction.findMany({
      where: { matchId: MATCH_ID, userId: req.user!.id },
      orderBy: { createdAt: 'desc' }, take: 50,
    });
    return res.json({ predictions });
  });

  // ---- Chat (M5) ----
  app.get('/api/matches/:id/chat', (req, res) => {
    if (!matchOr404(req, res)) return;
    // In-memory last-50 cache (seeded at boot, appended on post).
    return res.json({ messages: service.chatCache });
  });

  app.post('/api/matches/:id/chat', requireAuth, async (req, res) => {
    if (!matchOr404(req, res)) return;
    const parsed = chatSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid input: text required (max 500 chars)' });
    const allowed = await bus.rateLimit(`chat:${req.user!.id}`, 5, 10000);
    if (!allowed) return res.status(429).json({ error: 'rate limit: max 5 messages per 10 seconds' });
    if (await isAbusive(parsed.data.text, llm)) {
      return res.status(422).json({ error: 'message blocked by moderation' });
    }
    const message = await prisma.chatMessage.create({
      data: { matchId: MATCH_ID, userId: req.user!.id, userName: req.user!.name, text: parsed.data.text },
    });
    const payload = { type: 'chat', matchId: MATCH_ID, id: message.id, userId: message.userId, name: message.userName, text: message.text, createdAt: message.createdAt.toISOString() };
    service.pushChat({ id: payload.id, userId: payload.userId, name: payload.name, text: payload.text, createdAt: payload.createdAt });
    await bus.publish(EVENTS_CHANNEL, payload);
    return res.status(201).json({ message: payload });
  });

  // ---- Ask the match (M6) ----
  app.post('/api/matches/:id/ask', async (req, res) => {
    if (!matchOr404(req, res)) return;
    const parsed = askSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid input: question required' });
    const key = `ask:${req.ip ?? 'unknown'}`;
    if (!(await bus.rateLimit(key, 20, 60000))) return res.status(429).json({ error: 'rate limit: too many questions, wait a minute' });
    const { intent, player } = await mapIntent(parsed.data.question, llm);
    const answer = answerIntent(intent, player, service.scorecard!, service.cycleBalls);
    return res.json({ answer, intent });
  });

  // ---- Simulate (admin only) ----
  app.post('/api/matches/:id/simulate', requireAuth, async (req, res) => {
    if (!matchOr404(req, res)) return;
    if (req.user!.role !== 'admin') return res.status(403).json({ error: 'admin only' });
    const parsed = simulateSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: 'invalid input: count 1-50' });
    const count = parsed.data.count ?? 1;
    const balls = [];
    for (let i = 0; i < count; i++) balls.push(await service.advanceBall());
    return res.json({ balls, scorecard: service.scorecard });
  });

  // ---- Admin DB diagnostic (measure before shortcut) ----
  // Admin-only, no secrets, no query text / user data. Proves whether auth
  // latency is DB/pool queueing (pg_stat_activity wait events, longest
  // query age, ungranted locks) vs app CPU, and whether simulator /
  // commentary writes are occupying the pool (connection_limit=5).
  app.get('/api/admin/db-health', requireAuth, async (req, res) => {
    if (req.user!.role !== 'admin') return res.status(403).json({ error: 'admin only' });
    const timed = async <T,>(fn: () => Promise<T>): Promise<{ ms: number; value?: T; error?: string }> => {
      const started = Date.now();
      try {
        const value = await Promise.race([
          fn(),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('diagnostic query timeout 5s')), 5000)),
        ]);
        return { ms: Date.now() - started, value };
      } catch (err) {
        return { ms: Date.now() - started, error: err instanceof Error ? err.message : String(err) };
      }
    };
    const num = (v: unknown) => (typeof v === 'bigint' ? Number(v) : v);
    const select1 = await timed(() => prisma.$queryRawUnsafe('SELECT 1 AS ok'));
    const userCount = await timed(() => prisma.user.count());
    const userLookup = await timed(() => prisma.user.findUnique({ where: { email: req.user!.email }, select: { id: true } }));
    const isPostgres = config.databaseUrl.startsWith('postgres');
    let activity: unknown = null;
    let locks: unknown = null;
    if (isPostgres) {
      const act = await timed(() => prisma.$queryRawUnsafe<any[]>(`
        SELECT state, wait_event_type, wait_event, count(*)::int AS n,
               max(extract(epoch FROM (now() - query_start)))::float AS longest_query_age_s,
               max(extract(epoch FROM (now() - xact_start)))::float AS longest_xact_age_s
        FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()
        GROUP BY state, wait_event_type, wait_event ORDER BY n DESC`));
      activity = act.error ? { error: act.error, ms: act.ms } : { ms: act.ms, rows: (act.value ?? []).map((r: any) => ({ state: r.state, waitEventType: r.wait_event_type, waitEvent: r.wait_event, n: num(r.n), longestQueryAgeS: r.longest_query_age_s, longestXactAgeS: r.longest_xact_age_s })) };
      const lk = await timed(() => prisma.$queryRawUnsafe<any[]>(
        'SELECT count(*)::int AS ungranted FROM pg_locks WHERE NOT granted'));
      locks = lk.error ? { error: lk.error, ms: lk.ms } : { ms: lk.ms, ungranted: num(lk.value?.[0]?.ungranted ?? 0) };
    }
    return res.json({
      postgres: isPostgres,
      select1Ms: select1.ms, select1Error: select1.error ?? null,
      userCountMs: userCount.ms, userCount: userCount.value ?? null, userCountError: userCount.error ?? null,
      userLookupMs: userLookup.ms, userLookupFound: !!userLookup.value, userLookupError: userLookup.error ?? null,
      activity, locks,
      simulator: {
        lastSeq: service.lastSeq, cycle: service.cycle,
        lastBallInsertMs: service.lastBallInsertMs,
        lastCommentaryFlushMs: service.lastCommentaryFlushMs,
        commentaryQueueDepth: service.commentaryQueueDepth,
        pendingPredictions: service.pendingPredictions,
        pendingPredictionInserts: service.pendingPredictionInserts,
        userIndexSize: service.userIndex.size,
      },
    });
  });

  app.use('/api', (_req, res) => res.status(404).json({ error: 'not found' }));

  // ---- Built frontend (one service, one origin) ----
  const here = path.dirname(fileURLToPath(import.meta.url));
  const clientDir = [path.join(here, '../client'), path.join(process.cwd(), 'dist/client')]
    .find((d) => fs.existsSync(path.join(d, 'index.html')));
  if (clientDir) {
    app.use(express.static(clientDir, { maxAge: '1h', index: false }));
    app.get('/', (_req, res) => res.sendFile(path.join(clientDir, 'index.html')));
    app.get('/*splat', (_req, res) => res.sendFile(path.join(clientDir, 'index.html')));
  }

  // Error handler: never leak internals.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    console.error('[api] error:', err instanceof Error ? err.message : err);
    if (!res.headersSent) res.status(500).json({ error: 'internal error' });
  });

  return app;
}
