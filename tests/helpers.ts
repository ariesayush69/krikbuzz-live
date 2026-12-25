process.env.DATABASE_URL = 'file:./test.db';
process.env.JWT_SECRET = 'test-secret';
process.env.ADMIN_EMAIL = 'admin@test.local';
process.env.ADMIN_PASSWORD = 'admin-pass-123';
process.env.SIMULATOR_INTERVAL_MS = '2500';
delete process.env.GEMINI_API_KEY;
delete process.env.GROQ_API_KEY;
delete process.env.REDIS_URL;

export async function makeWorld() {
  const { PrismaClient } = await import('@prisma/client');
  const { createBus } = await import('../src/server/bus.js');
  const { MatchService } = await import('../src/server/service.js');
  const { createApp } = await import('../src/server/app.js');
  const prisma = new PrismaClient();
  await prisma.chatMessage.deleteMany();
  await prisma.prediction.deleteMany();
  await prisma.ball.deleteMany();
  await prisma.user.deleteMany();
  await prisma.match.deleteMany();
  const bus = createBus();
  const service = new MatchService(prisma, bus, null); // no LLM: fallbacks
  await service.init();
  const app = createApp(prisma, bus, service, null);
  return { prisma, bus, service, app };
}
