import { randomBytes, scrypt as scryptCb, timingSafeEqual, type ScryptOptions } from 'node:crypto';

const scrypt = (password: string, salt: Buffer, keylen: number, opts: ScryptOptions): Promise<Buffer> =>
  new Promise((resolve, reject) =>
    scryptCb(password, salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))),
  );

const N = 2 ** 15;
const R = 8;
const P = 1;
const KEYLEN = 64;

/**
 * Format: scrypt:N:r:p:saltB64:hashB64 — no '$', which Docker Compose would interpolate inside .env
 * files (the legacy '$'-separated form is still accepted when verifying).
 */
export async function hashPassword(password: string): Promise<string> {
  if (password.length < 10) throw new Error('password must have at least 10 characters');
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEYLEN, { N, r: R, p: P, maxmem: 128 * N * R * 2 });
  return ['scrypt', N, R, P, salt.toString('base64'), key.toString('base64')].join(':');
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  const trimmed = encoded.trim();
  const parts = trimmed.split(trimmed.includes(':') ? ':' : '$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, nS, rS, pS, saltB64, hashB64] = parts as [string, string, string, string, string, string];
  const n = Number(nS);
  const r = Number(rS);
  const p = Number(pS);
  if (!Number.isInteger(n) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
  const expected = Buffer.from(hashB64, 'base64');
  const key = await scrypt(password, Buffer.from(saltB64, 'base64'), expected.length, { N: n, r, p, maxmem: 128 * n * r * 2 });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}
