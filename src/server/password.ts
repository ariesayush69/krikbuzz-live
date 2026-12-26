import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';
import { Algorithm, hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';

const scryptAsync = promisify(scrypt) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/**
 * Password hashing: argon2id at the OWASP minimum (m=19 MiB, t=2, p=1)
 * for every new hash. @node-rs/argon2 ships prebuilt native binaries
 * (no node-gyp build on Render) and runs async off the event loop, so
 * WebSocket broadcast / the simulator never block on hashing. Measured
 * locally: hash ~39ms, verify ~27ms on a full core.
 *
 * Existing stored formats keep verifying so no live user is locked out:
 *   - argon2id PHC strings ($argon2id$v=19$m=19456,t=2,p=1$...)
 *   - scrypt$N$r$p$salt$hash (N=8192 and N=4096 eras)
 *   - legacy bcrypt $2a$/$2b$/$2y$ via bcryptjs (kept only for this)
 * On successful login an old-format hash is rehashed to argon2id in the
 * background (see app.ts) — see needsRehash().
 *
 * Concurrency cap: at most 2 hash/verify operations at once. Each
 * argon2id op allocates ~19 MiB and burns CPU; on Render Free (0.1 CPU,
 * 512 MiB) an auth burst must not starve ball broadcast. Extra callers
 * queue in memory (FIFO) instead of spawning unbounded native work.
 */
export const ARGON2_PARAMS = { memoryCost: 19456, timeCost: 2, parallelism: 1 } as const;

const MAX_CONCURRENT_HASH_OPS = 2;
let activeHashOps = 0;
const hashWaiters: Array<() => void> = [];

async function withHashSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeHashOps >= MAX_CONCURRENT_HASH_OPS) {
    await new Promise<void>((resolve) => hashWaiters.push(resolve));
  } else {
    activeHashOps += 1;
  }
  try {
    return await fn();
  } finally {
    const next = hashWaiters.shift();
    if (next) next(); // hand the slot directly to the next waiter
    else activeHashOps -= 1;
  }
}

export async function hashPassword(password: string): Promise<string> {
  return withHashSlot(() => argon2Hash(password, { algorithm: Algorithm.Argon2id, ...ARGON2_PARAMS }));
}

/** True when a stored hash is not current-strength argon2id and should be
 *  upgraded after a successful login. */
export function needsRehash(stored: string): boolean {
  if (!stored.startsWith('$argon2id$')) return true;
  const m = /\$m=(\d+),t=(\d+),p=(\d+)\$/.exec(stored);
  if (!m) return true;
  return Number(m[1]) < ARGON2_PARAMS.memoryCost
    || Number(m[2]) < ARGON2_PARAMS.timeCost
    || Number(m[3]) < ARGON2_PARAMS.parallelism;
}

const SCRYPT_MAXMEM = 64 * 1024 * 1024;

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith('$argon2')) {
    return withHashSlot(() => argon2Verify(stored, password).catch(() => false));
  }
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 6) return false;
    const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N <= 1 || r <= 0 || p <= 0) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!salt.length || !expected.length) return false;
    return withHashSlot(async () => {
      try {
        const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM });
        return actual.length === expected.length && timingSafeEqual(actual, expected);
      } catch {
        return false;
      }
    });
  }
  if (/^\$2[aby]\$/.test(stored)) {
    return withHashSlot(() => bcrypt.compare(password, stored).catch(() => false));
  }
  return false;
}

// Kept for tests that need a legacy scrypt hash fixture.
export async function hashPasswordLegacyScrypt(password: string, N = 8192): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, 32, { N, r: 8, p: 1, maxmem: SCRYPT_MAXMEM });
  return `scrypt$${N}$8$1$${salt.toString('base64')}$${hash.toString('base64')}`;
}
