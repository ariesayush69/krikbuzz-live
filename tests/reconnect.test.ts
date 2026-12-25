import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { makeWorld } from './helpers.js';

let world: Awaited<ReturnType<typeof makeWorld>>;
let server: http.Server;
let hub: any;
let port = 0;

function connect(since?: number): Promise<{ ws: WebSocket; balls: any[]; messages: any[] }> {
  return new Promise((resolve, reject) => {
    const q = since === undefined ? '' : `&since=${since}`;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?matchId=demo${q}`);
    const balls: any[] = [];
    const messages: any[] = [];
    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString());
      messages.push(msg);
      if (msg.type === 'ball') balls.push(msg);
    });
    ws.on('open', () => resolve({ ws, balls, messages }));
    ws.on('error', reject);
  });
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  world = await makeWorld();
  const { Hub } = await import('../src/server/hub.js');
  server = http.createServer(world.app);
  hub = new Hub(server, world.prisma, world.bus, world.service);
  await new Promise<void>((r) => server.listen(0, r));
  port = (server.address() as any).port;
  for (let i = 0; i < 5; i++) await world.service.advanceBall();
});

afterAll(async () => {
  hub.close();
  await new Promise<void>((r) => server.close(() => r()));
  await world.prisma.$disconnect();
});

describe('websocket realtime + reconnect replay (M3)', () => {
  it('snapshot when no since, then live balls in order', async () => {
    const c = await connect();
    await wait(150);
    expect(c.messages.some((m) => m.type === 'snapshot')).toBe(true);
    await world.service.advanceBall();
    await world.service.advanceBall();
    await wait(200);
    const seqs = c.balls.map((b) => b.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(new Set(seqs).size).toBe(seqs.length);
    c.ws.close();
  });

  it('disconnect, miss balls, reconnect: every seq once, in order, no gaps', async () => {
    const first = await connect(world.service.lastSeq);
    await wait(150);
    await world.service.advanceBall();
    await wait(200);
    const seenBefore = first.balls.map((b) => b.seq);
    const lastSeen = Math.max(...seenBefore);
    first.ws.close();
    await wait(100);
    // miss 4 balls while disconnected
    for (let i = 0; i < 4; i++) await world.service.advanceBall();
    const missedUpTo = world.service.lastSeq;
    const second = await connect(lastSeen);
    await wait(400);
    // one more live ball after reconnect
    await world.service.advanceBall();
    await wait(250);
    const seqs = second.balls.map((b) => b.seq);
    const expected: number[] = [];
    for (let s = lastSeen + 1; s <= missedUpTo + 1; s++) expected.push(s);
    expect(seqs).toEqual(expected); // exact: no gaps, no duplicates, in order
    second.ws.close();
  });

  it('seq never resets across service restart (rebuild from DB)', async () => {
    const seqBefore = world.service.lastSeq;
    const { MatchService } = await import('../src/server/service.js');
    const revived = new MatchService(world.prisma, world.bus, null);
    await revived.init();
    expect(revived.lastSeq).toBe(seqBefore);
    const ball = await revived.advanceBall();
    expect(ball.seq).toBe(seqBefore + 1);
  });
});
