import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import bcrypt from 'bcryptjs';

const scryptAsync = promisify(scrypt) as (
  password: string, salt: Buffer, keylen: number, options: { N: number; r: number; p: number; maxmem: number },
) => Promise<Buffer>;

/**
 * Password hashing tuned for Render Free (0.1 CPU).
 *
 * New hashes use Node's native scrypt (libuv threadpool, so it never blocks
 * the event loop / simulator / broadcast). Params N=4096, r=8, p=1 use
 * ~4 MiB and measured ~15ms on a full local core (N=8192 verified at
 * 25-47ms locally, i.e. an estimated 250-470ms at 0.1-CPU quota) (vs ~137ms for pure-JS
 * bcryptjs cost 10, which also blocks the event loop for its whole run and
 * took 31.4s for one live signup under 0.1-CPU throttling). Trade-off:
 * N=4096 is below OWASP's ideal scrypt work factor for a dedicated server;
 * it is a deliberate choice so auth stays well under 1s on the free tier.
 * Raise N if the service moves to a paid instance — the stored format is
 * self-describing, so old hashes keep verifying.
 *
 * Format: scrypt$N$r$p$saltBase64$hashBase64
 * Legacy bcrypt hashes ($2a$/$2b$/$2y$) still verify via bcryptjs, which is
 * kept as a dependency only for that fallback.
 */
const PARAMS = { N: 4096, r: 8, p: 1 };
const KEYLEN = 32;
const MAXMEM = 64 * 1024 * 1024;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const hash = await scryptAsync(password, salt, KEYLEN, { ...PARAMS, maxmem: MAXMEM });
  return `scrypt$${PARAMS.N}$${PARAMS.r}$${PARAMS.p}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 6) return false;
    const N = Number(parts[1]); const r = Number(parts[2]); const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p) || N <= 1 || r <= 0 || p <= 0) return false;
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');
    if (!salt.length || !expected.length) return false;
    try {
      const actual = await scryptAsync(password, salt, expected.length, { N, r, p, maxmem: MAXMEM });
      return actual.length === expected.length && timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
  if (/^\$2[aby]\$/.test(stored)) {
    return bcrypt.compare(password, stored).catch(() => false);
  }
  return false;
}
