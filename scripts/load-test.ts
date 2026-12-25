/**
 * Load test: N WebSocket clients against a given URL for D seconds.
 * Reports missed balls and p50/p95/max latency (receive time - server
 * timestamp on each ball message).
 *
 * Usage:
 *   npx tsx scripts/load-test.ts [baseUrl] [clients] [seconds]
 *   npm run load-test -- https://your-app.onrender.com 50 120
 */
import WebSocket from 'ws';

const base = (process.argv[2] || 'http://localhost:3000').replace(/\/$/, '');
const clientCount = Number(process.argv[3] || 50);
const seconds = Number(process.argv[4] || 120);
const wsBase = base.replace(/^http/, 'ws');

interface ClientStat { seqs: Set<number>; latencies: number[]; errors: number; }
const stats: ClientStat[] = [];
const sockets: WebSocket[] = [];

async function main() {
  console.log(`Load test: ${clientCount} clients -> ${wsBase}/ws?matchId=demo for ${seconds}s`);
  await Promise.all(Array.from({ length: clientCount }, () => new Promise<void>((resolve) => {
    const stat: ClientStat = { seqs: new Set(), latencies: [], errors: 0 };
    stats.push(stat);
    const ws = new WebSocket(`${wsBase}/ws?matchId=demo`);
    sockets.push(ws);
    ws.on('message', (data) => {
      try {
        const msg = JSON.parse(data.toString());
        if (msg.type === 'ball' && typeof msg.seq === 'number') {
          stat.seqs.add(msg.seq);
          const sent = Date.parse(msg.timestamp);
          if (Number.isFinite(sent)) stat.latencies.push(Date.now() - sent);
        }
        if (msg.type === 'snapshot' && Array.isArray(msg.recentBalls)) {
          for (const b of msg.recentBalls) stat.seqs.add(b.seq);
        }
      } catch { stat.errors += 1; }
    });
    ws.on('error', () => { stat.errors += 1; resolve(); });
    ws.on('open', () => resolve());
  })));
  console.log('All clients connected. Collecting…');
  await new Promise((r) => setTimeout(r, seconds * 1000));
  for (const ws of sockets) ws.close();

  const allSeqs = new Set<number>();
  for (const s of stats) for (const seq of s.seqs) allSeqs.add(seq);
  const sorted = [...allSeqs].sort((a, b) => a - b);
  // Balls every client should have seen: those after the latest join point.
  // Use the intersection window: min last seq..max first seq is messy, so
  // report per-client missed within [global min+clients warmup, global max].
  const maxSeq = sorted[sorted.length - 1] ?? 0;
  const minSeq = sorted[0] ?? 0;
  let totalMissed = 0;
  const latencies: number[] = [];
  for (const s of stats) {
    const mine = [...s.seqs].sort((a, b) => a - b);
    if (mine.length) {
      for (let seq = mine[0]; seq <= maxSeq; seq++) if (!s.seqs.has(seq)) totalMissed += 1;
    }
    latencies.push(...s.latencies);
  }
  latencies.sort((a, b) => a - b);
  const pct = (p: number) => latencies.length ? latencies[Math.min(latencies.length - 1, Math.floor(p * latencies.length))] : 0;
  console.log(JSON.stringify({
    clients: clientCount, seconds, seqRange: [minSeq, maxSeq],
    ballsObserved: sorted.length, totalMissedAcrossClients: totalMissed,
    latencyMs: { p50: pct(0.5), p95: pct(0.95), max: latencies[latencies.length - 1] ?? 0, samples: latencies.length },
    errors: stats.reduce((sum, s) => sum + s.errors, 0),
  }, null, 2));
  if (totalMissed > 0) process.exitCode = 1;
}

main().catch((err) => { console.error(err); process.exit(1); });
