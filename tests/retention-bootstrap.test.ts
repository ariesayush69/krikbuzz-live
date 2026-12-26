import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import './helpers.js'; // env (test.db, no LLM)

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let prisma: any; let bus: any; let service: any; let app: any;
let server: http.Server; let hub: any; let port = 0;

async function seedBall(seq: number, cycle: number) {
  return prisma.ball.create({
    data: {
      matchId: 'demo', seq, cycle, innings: 1, over: 1, ball: 1, legal: true,
      striker: 'A One', nonStriker: 'B Two', bowler: 'C Three',
      batterRuns: 1, extras: 0, runs: 1, commentary: `line ${seq}`,
      commentarySource: seq % 2 ? 'llm' : 'template',
    },
  });
}

beforeAll(async () => {
  const { PrismaClient } = await import('@prisma/client');
  const { createBus } = await import('../src/server/bus.js');
  const { MatchService } = await import('../src/server/service.js');
  const { createApp } = await import('../src/server/app.js');
  const { Hub } = await import('../src/server/hub.js');
  prisma = new PrismaClient();
  await prisma.chatMessage.deleteMany();
  await prisma.prediction.deleteMany();
  await prisma.ball.deleteMany();
  await prisma.user.deleteMany();
  await prisma.match.deleteMany();
  bus = createBus();
  service = new MatchService(prisma, bus, null, { idleGraceMs: 400, ballRetention: 20, chatRetention: 5 });
  await service.init();
  app = createApp(prisma, bus, service, null);
  server = http.createServer(app);
  hub = new Hub(server, prisma, bus, service);
  await new Promise<void>((r) => server.listen(0, r));
  port = (server.address() as any).port;
});

afterAll(async () => {
  hub.close();
  await new Promise<void>((r) => server.close(() => r()));
  await prisma.$disconnect();
});

describe('idle pause + wake (free-tier survival)', () => {
  it('pauses after grace with no viewer; new viewer wakes with ball <3s', async () => {
    const stop = service.startSimulator('test-owner');
    await wait(300);
    const seqWhileViewed = service.lastSeq;
    expect(seqWhileViewed).toBeGreaterThan(0);
    // No viewers: after 400ms grace the simulator must pause (no DB writes).
    await wait(1500);
    expect(service.simulatorPaused).toBe(true);
    const pausedSeq = service.lastSeq;
    await wait(800);
    expect(service.lastSeq).toBe(pausedSeq); // frozen while idle
    // New viewer wakes it: next ball within 3s.
    const wokeAt = Date.now();
    service.noteViewer();
    while (service.lastSeq === pausedSeq && Date.now() - wokeAt < 3000) await wait(25);
    expect(service.lastSeq).toBe(pausedSeq + 1);
    expect(Date.now() - wokeAt).toBeLessThan(3000);
    expect(service.simulatorPaused).toBe(false);
    stop();
  });
});

describe('retention (last N balls, chat cap)', () => {
  it('deletes only old balls; current cycle + unscored cycles protected; leaderboard intact', async () => {
    // Seed history: cycle 1 seq 100..149, current cycle 2 seq 150..159.
    for (let s = 100; s < 150; s++) await seedBall(s, 1);
    for (let s = 150; s < 160; s++) await seedBall(s, 2);
    service.cycle = 2;
    service.lastSeq = 159;
    service.cycleBalls = []; // seeded directly in DB; memory replay must miss
    await prisma.match.update({ where: { id: 'demo' }, data: { currentCycle: 2 } });
    const user = await prisma.user.create({ data: { email: 'fan@test.local', name: 'Fan', passwordHash: 'x', role: 'fan' } });
    await prisma.prediction.create({ data: { userId: user.id, matchId: 'demo', cycle: 1, innings: 1, over: 1, bucket: '6-10', points: 10, scored: true } });
    const unscored = await prisma.prediction.create({ data: { userId: user.id, matchId: 'demo', cycle: 1, innings: 1, over: 2, bucket: '0-5', scored: false } });
    for (let i = 0; i < 10; i++) {
      await prisma.chatMessage.create({ data: { matchId: 'demo', userId: user.id, userName: 'Fan', text: `msg ${i}` } });
    }
    // Unscored prediction in cycle 1 protects its balls.
    let result = await service.runRetention();
    expect(result.ballsDeleted).toBe(0);
    expect(result.chatDeleted).toBe(5); // chat capped at 5
    expect(await prisma.chatMessage.count()).toBe(5);
    // Once scored, old balls beyond retention (159-20=139) are deleted.
    await prisma.prediction.update({ where: { id: unscored.id }, data: { scored: true, points: 3 } });
    result = await service.runRetention();
    expect(result.ballsDeleted).toBeGreaterThanOrEqual(40); // idle-test balls + seq 100..139
    const remaining = await prisma.ball.findMany({ orderBy: { seq: 'asc' }, select: { seq: true, cycle: true } });
    expect(remaining[0].seq).toBe(140);
    expect(remaining.filter((b: any) => b.cycle === 2)).toHaveLength(10); // current cycle intact
    // Leaderboard data never deleted.
    await service.refreshLeaderboard();
    expect(service.leaderboardCache[0]).toMatchObject({ name: 'Fan', points: 13 });
    expect(await prisma.prediction.count()).toBe(2);
    expect(await prisma.user.count()).toBeGreaterThanOrEqual(1);
  });

  it('restart rebuild after retention: scorecard + seq continue, stats preserved', async () => {
    const { MatchService } = await import('../src/server/service.js');
    const revived = new MatchService(prisma, bus, null, { idleGraceMs: 400, ballRetention: 20, chatRetention: 5 });
    await revived.init();
    expect(revived.lastSeq).toBe(159);
    expect(revived.cycle).toBe(2);
    expect(revived.scorecard).not.toBeNull();
    // Retired commentary counts (20 llm + 20 template deleted) + retained.
    expect(revived.commentary.stats.llm).toBeGreaterThanOrEqual(20);
    expect(revived.commentary.stats.template).toBeGreaterThanOrEqual(20);
    const ball = await revived.advanceBall();
    expect(ball.seq).toBe(160); // seq never resets
    service = revived;
  });

  it('reconnect with since older than retention: snapshot fallback, ordered, no dup, no error', async () => {
    const messages: any[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo&since=1`);
    ws.on('message', (d) => messages.push(JSON.parse(d.toString())));
    await new Promise<void>((r) => ws.on('open', () => r()));
    await wait(600);
    expect(messages.some((m) => m.type === 'snapshot')).toBe(true);
    expect(messages.some((m) => m.type === 'error')).toBe(false);
    const seqs = messages.filter((m) => m.type === 'ball').map((m) => m.seq);
    expect(seqs.every((s: number) => s >= 140)).toBe(true);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    ws.close();
  });
});
