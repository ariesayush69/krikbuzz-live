import { Redis } from 'ioredis';
import { config } from './config.js';

/** Pub/sub + rate-limit + lock behind one interface: Redis when REDIS_URL is
 *  set (multi-instance), in-memory otherwise (single instance / local). */
export interface Bus {
  publish(channel: string, message: unknown): Promise<void>;
  subscribe(channel: string, handler: (message: any) => void): void;
  /** Sliding window: true if allowed (and records the hit). */
  rateLimit(key: string, limit: number, windowMs: number): Promise<boolean>;
  /** Try to acquire/renew a named lock. True if this owner holds it. */
  acquireLock(name: string, owner: string, ttlMs: number): Promise<boolean>;
  close(): Promise<void>;
}

class MemoryBus implements Bus {
  private handlers = new Map<string, Set<(m: any) => void>>();
  private hits = new Map<string, number[]>();
  private locks = new Map<string, { owner: string; expires: number }>();
  async publish(channel: string, message: unknown) {
    for (const h of this.handlers.get(channel) ?? []) { try { h(message); } catch { /* ignore */ } }
  }
  subscribe(channel: string, handler: (m: any) => void) {
    if (!this.handlers.has(channel)) this.handlers.set(channel, new Set());
    this.handlers.get(channel)!.add(handler);
  }
  async rateLimit(key: string, limit: number, windowMs: number) {
    const now = Date.now();
    const arr = (this.hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (arr.length >= limit) { this.hits.set(key, arr); return false; }
    arr.push(now); this.hits.set(key, arr); return true;
  }
  async acquireLock(name: string, owner: string, ttlMs: number) {
    const now = Date.now(); const cur = this.locks.get(name);
    if (!cur || cur.expires < now || cur.owner === owner) { this.locks.set(name, { owner, expires: now + ttlMs }); return true; }
    return false;
  }
  async close() {}
}

class RedisBus implements Bus {
  private pub: Redis; private sub: Redis;
  private handlers = new Map<string, Set<(m: any) => void>>();
  constructor(url: string) {
    this.pub = new Redis(url, { maxRetriesPerRequest: 3 });
    this.sub = new Redis(url, { maxRetriesPerRequest: 3 });
    this.sub.on('message', (channel, raw) => {
      let msg: any; try { msg = JSON.parse(raw); } catch { return; }
      for (const h of this.handlers.get(channel) ?? []) { try { h(msg); } catch { /* ignore */ } }
    });
  }
  async publish(channel: string, message: unknown) { await this.pub.publish(channel, JSON.stringify(message)); }
  subscribe(channel: string, handler: (m: any) => void) {
    if (!this.handlers.has(channel)) { this.handlers.set(channel, new Set()); void this.sub.subscribe(channel); }
    this.handlers.get(channel)!.add(handler);
  }
  async rateLimit(key: string, limit: number, windowMs: number) {
    const now = Date.now(); const k = `rl:${key}`;
    const res = await this.pub.multi()
      .zremrangebyscore(k, 0, now - windowMs)
      .zcard(k)
      .exec();
    const count = Number(res?.[1]?.[1] ?? 0);
    if (count >= limit) return false;
    await this.pub.multi().zadd(k, now, `${now}-${Math.random()}`).pexpire(k, windowMs).exec();
    return true;
  }
  async acquireLock(name: string, owner: string, ttlMs: number) {
    const k = `lock:${name}`;
    const set = await this.pub.set(k, owner, 'PX', ttlMs, 'NX');
    if (set === 'OK') return true;
    const cur = await this.pub.get(k);
    if (cur === owner) { await this.pub.pexpire(k, ttlMs); return true; }
    return false;
  }
  async close() { this.pub.disconnect(); this.sub.disconnect(); }
}

export function createBus(): Bus {
  return config.redisUrl ? new RedisBus(config.redisUrl) : new MemoryBus();
}
export const EVENTS_CHANNEL = 'krikbuzz:events';
