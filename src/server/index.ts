import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { prisma } from './db.js';
import { config } from './config.js';
import { createBus } from './bus.js';
import { createLlm } from './llm.js';
import { MatchService } from './service.js';
import { createApp } from './app.js';
import { Hub } from './hub.js';

async function main() {
  const bus = createBus();
  const llm = createLlm();
  const service = new MatchService(prisma, bus, llm);
  // Rebuild state from DB (current cycle only) and seed admin before listening,
  // so the first ball after a cold start goes out immediately.
  await service.init();
  const app = createApp(prisma, bus, service, llm);
  const server = http.createServer(app);
  const hub = new Hub(server, prisma, bus, service);
  server.listen(config.port, () => {
    console.log(`Krikbuzz Live on :${config.port} (llm=${llm ? llm.name : 'template-only'}, redis=${config.redisUrl ? 'on' : 'in-memory'}, lastSeq=${service.lastSeq}, cycle=${service.cycle})`);
  });
  const stop = service.startSimulator(randomUUID());
  const shutdown = () => { stop(); hub.close(); server.close(() => process.exit(0)); };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((err) => { console.error('fatal:', err); process.exit(1); });
