import 'dotenv/config';
const num = (v: string | undefined, d: number) => (v ? Number(v) : d);
export const config = {
  port: Number(process.env.PORT || 3000), // Render sets PORT
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || 'file:./dev.db',
  jwtSecret: process.env.JWT_SECRET || 'dev-only-secret-change-me',
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || '7d',
  adminEmail: process.env.ADMIN_EMAIL || 'admin@krikbuzz.local',
  adminPassword: process.env.ADMIN_PASSWORD || 'admin12345',
  adminName: process.env.ADMIN_NAME || 'Match Admin',
  redisUrl: process.env.REDIS_URL || '', // empty = in-memory adapter
  // Gemini is the configured provider: key ONLY from GEMINI_API_KEY (Render
  // env, never in code/git/logs), model from GEMINI_MODEL.
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
  llmProvider: (process.env.LLM_PROVIDER || '').toLowerCase(),
  // Free-tier budget: global caps above per-feature caps; ask/moderation have
  // priority over commentary (reserve). Sized for ~15 RPM / 500 RPD free tier.
  llmRpmLimit: num(process.env.LLM_RPM_LIMIT, 10),
  llmDailyLimit: num(process.env.LLM_DAILY_LIMIT, 450),
  commentaryLlmPerMin: num(process.env.COMMENTARY_LLM_PER_MIN, 3),
  commentaryLlmDaily: num(process.env.COMMENTARY_LLM_DAILY, 200),
  askLlmPerMin: num(process.env.ASK_LLM_PER_MIN, 5),
  askLlmDaily: num(process.env.ASK_LLM_DAILY, 150),
  moderationLlmPerMin: num(process.env.MODERATION_LLM_PER_MIN, 5),
  moderationLlmDaily: num(process.env.MODERATION_LLM_DAILY, 100),
  llm429CooldownMs: num(process.env.LLM_429_COOLDOWN_MS, 60000),
  commentaryBatchSize: num(process.env.COMMENTARY_BATCH_SIZE, 6),
  commentaryBatchMaxWaitMs: num(process.env.COMMENTARY_BATCH_MAX_WAIT_MS, 45000), // long-stop only; full 6-ball batches flush first
  simulatorIntervalMs: num(process.env.SIMULATOR_INTERVAL_MS, 2500),
  // Idle/retention (free-tier survival to 31 Jan): simulator pauses DB
  // writes after this long with no viewer so Neon can scale to zero;
  // only the last BALL_RETENTION balls are kept (seq never resets).
  idleGraceMs: num(process.env.IDLE_GRACE_MS, 600000),
  ballRetention: num(process.env.BALL_RETENTION, 20000),
  chatRetention: num(process.env.CHAT_RETENTION, 500),
};
