import { createHash, randomUUID } from 'node:crypto';

export const newId = (): string => randomUUID();

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Injectable clock so cooldowns/backoff can be tested deterministically. */
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };

export class ManualClock implements Clock {
  constructor(private current: Date = new Date()) {}
  now(): Date {
    return new Date(this.current.getTime());
  }
  set(d: Date): void {
    this.current = new Date(d.getTime());
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export interface BackoffOptions {
  baseMs?: number;
  maxMs?: number;
  /** Minimum wait requested by the provider (Retry-After / resetsAt). */
  minMs?: number;
  random?: () => number;
}

/**
 * Exponential backoff with "full-ish" jitter: base·2^attempt scaled by U(0.5, 1], capped,
 * and never below the provider-requested minimum (plus a small jitter so callers don't stampede).
 */
export function computeBackoffMs(attempt: number, opts: BackoffOptions = {}): number {
  const base = opts.baseMs ?? 2_000;
  const max = opts.maxMs ?? 120_000;
  const rnd = opts.random ?? Math.random;
  const exp = Math.min(max, base * 2 ** Math.max(0, attempt));
  const jittered = Math.round(exp * (0.5 + rnd() * 0.5));
  if (opts.minMs !== undefined && opts.minMs > 0) {
    const extra = Math.round(Math.min(5_000, opts.minMs * 0.1) * rnd());
    return Math.max(jittered, opts.minMs + extra);
  }
  return jittered;
}

export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 40))}\n…[truncated ${text.length - max + 40} chars]`;
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function normalizeQuestion(q: string): string {
  return q
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function slugify(name: string): string {
  const s = normalizeQuestion(name).replace(/\s+/g, '-').slice(0, 60);
  return s.length > 0 ? s : 'project';
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === 'string') return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** Application-level errors mapped to HTTP status by the API layer. */
export class AppError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: string,
  ) {
    super(message);
    this.name = 'AppError';
  }
}
export const notFound = (what: string) => new AppError(`${what} not found`, 404, 'not_found');
export const badRequest = (msg: string) => new AppError(msg, 400, 'bad_request');
export const conflict = (msg: string) => new AppError(msg, 409, 'conflict');
export const forbidden = (msg: string) => new AppError(msg, 403, 'forbidden');
