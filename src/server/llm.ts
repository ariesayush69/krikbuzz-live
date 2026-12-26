import { config } from './config.js';

/** Small provider interface over Gemini (configured) / Groq (optional) via
 *  fetch. Keys come only from env (GEMINI_API_KEY / GROQ_API_KEY) and are
 *  never logged. Returns null on any failure so callers fall back. */
export type LlmPurpose = 'commentary' | 'ask' | 'moderation';
export interface LlmProvider {
  readonly name: string;
  complete(system: string, user: string, timeoutMs?: number, purpose?: LlmPurpose, maxTokens?: number): Promise<string | null>;
}

class FetchLlm implements LlmProvider {
  readonly name: string;
  private model: string;
  constructor(private provider: string, private apiKey: string, model: string) {
    this.name = provider;
    this.model = model;
  }
  async complete(system: string, user: string, timeoutMs = 4000, _purpose?: LlmPurpose, maxTokens = 200): Promise<string | null> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      if (this.provider === 'groq') {
        const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
          method: 'POST', signal: ctrl.signal,
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
          body: JSON.stringify({
            model: this.model, temperature: 0.4, max_tokens: maxTokens,
            messages: [{ role: 'system', content: system }, { role: 'user', content: user }],
          }),
        });
        if (res.status === 429) { onRateLimited(); return null; }
        if (!res.ok) return null;
        const data: any = await res.json();
        return data?.choices?.[0]?.message?.content?.trim() ?? null;
      }
      // Gemini (default provider)
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${this.model}:generateContent`, {
        method: 'POST', signal: ctrl.signal,
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: 'user', parts: [{ text: user }] }],
          generationConfig: { temperature: 0.4, maxOutputTokens: maxTokens },
        }),
      });
      if (res.status === 429) { onRateLimited(); return null; }
      if (!res.ok) return null;
      const data: any = await res.json();
      return data?.candidates?.[0]?.content?.parts?.map((p: any) => p.text).join('').trim() ?? null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}

// --- Free-tier budget with priority + 429 circuit breaker ---
// Ask + moderation are priority: commentary may only spend budget above a
// reserve kept for them, so commentary falls back to templates first.
// On HTTP 429: no retries — a cooldown opens during which every caller uses
// its fallback (template / keyword / blocklist) without calling the API.
const callTimes: number[] = [];
const featureTimes: Record<LlmPurpose, number[]> = { commentary: [], ask: [], moderation: [] };
let cooldownUntil = 0;
export const llmStats = { calls: 0, rateLimited: 0, budgetSkips: 0, cooldownSkips: 0 };

function onRateLimited() {
  llmStats.rateLimited += 1;
  cooldownUntil = Date.now() + config.llm429CooldownMs;
  console.warn(`[llm] 429 rate limited; circuit-breaker cooldown ${config.llm429CooldownMs}ms, fallbacks active (total 429s=${llmStats.rateLimited})`);
}

const FEATURE_CAPS: Record<LlmPurpose, { perMin: number; daily: number }> = {
  commentary: { perMin: config.commentaryLlmPerMin, daily: config.commentaryLlmDaily },
  ask: { perMin: config.askLlmPerMin, daily: config.askLlmDaily },
  moderation: { perMin: config.moderationLlmPerMin, daily: config.moderationLlmDaily },
};

function budgetAllows(purpose: LlmPurpose): boolean {
  const now = Date.now();
  if (now < cooldownUntil) { llmStats.cooldownSkips += 1; return false; }
  while (callTimes.length && now - callTimes[0] > 86400000) callTimes.shift();
  for (const k of Object.keys(featureTimes) as LlmPurpose[]) {
    while (featureTimes[k].length && now - featureTimes[k][0] > 86400000) featureTimes[k].shift();
  }
  const globalMinute = callTimes.filter((t) => now - t < 60000).length;
  const featureMinute = featureTimes[purpose].filter((t) => now - t < 60000).length;
  const caps = FEATURE_CAPS[purpose];
  // Priority reserve: commentary only spends global budget that remains after
  // keeping room for ask + moderation this minute / today.
  const reserveMinute = purpose === 'commentary' ? Math.min(config.askLlmPerMin, 2) : 0;
  const reserveDaily = purpose === 'commentary' ? 50 : 0;
  if (featureMinute >= caps.perMin || featureTimes[purpose].length >= caps.daily) { llmStats.budgetSkips += 1; return false; }
  if (globalMinute >= config.llmRpmLimit - reserveMinute || callTimes.length >= config.llmDailyLimit - reserveDaily) { llmStats.budgetSkips += 1; return false; }
  callTimes.push(now);
  featureTimes[purpose].push(now);
  llmStats.calls += 1;
  return true;
}

export function createLlm(): LlmProvider | null {
  let provider = config.llmProvider;
  if (!provider) provider = config.geminiApiKey ? 'gemini' : config.groqApiKey ? 'groq' : '';
  const apiKey = provider === 'groq' ? config.groqApiKey : config.geminiApiKey;
  const model = provider === 'groq' ? config.groqModel : config.geminiModel;
  if (!provider || !apiKey) return null;
  const inner = new FetchLlm(provider, apiKey, model);
  return {
    name: inner.name,
    async complete(system, user, timeoutMs, purpose = 'commentary', maxTokens) {
      if (!budgetAllows(purpose)) return null;
      return inner.complete(system, user, timeoutMs, purpose, maxTokens);
    },
  };
}
