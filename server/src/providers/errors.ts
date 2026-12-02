import type { ErrorCategory, HealthState } from '../domain/types.js';
import type { ClassifiedError } from './types.js';

/**
 * Central error taxonomy (ADR-0007). Evidence order: structured provider fields → HTTP status/code
 * → Node system errors → conservative text patterns. Task failures never reach this module.
 */
export const CATEGORY_POLICY: Record<ErrorCategory, { retryable: boolean; fallback: boolean; needsHuman: boolean; providerState: HealthState | null }> = {
  rate_limit: { retryable: true, fallback: true, needsHuman: false, providerState: 'rate_limited' },
  usage_limit: { retryable: false, fallback: true, needsHuman: false, providerState: 'usage_limited' },
  quota_exhausted: { retryable: false, fallback: true, needsHuman: true, providerState: 'quota_exhausted' },
  overloaded: { retryable: true, fallback: true, needsHuman: false, providerState: 'degraded' },
  server_error: { retryable: true, fallback: true, needsHuman: false, providerState: 'degraded' },
  network: { retryable: true, fallback: true, needsHuman: false, providerState: 'degraded' },
  auth: { retryable: false, fallback: true, needsHuman: true, providerState: 'auth_error' },
  invalid_request: { retryable: false, fallback: true, needsHuman: false, providerState: null },
  timeout: { retryable: false, fallback: true, needsHuman: false, providerState: null },
  budget_exceeded: { retryable: false, fallback: false, needsHuman: true, providerState: null },
  policy_denied: { retryable: false, fallback: false, needsHuman: false, providerState: null },
  task_failure: { retryable: false, fallback: false, needsHuman: false, providerState: null },
  cancelled: { retryable: false, fallback: false, needsHuman: false, providerState: null },
  unknown: { retryable: true, fallback: true, needsHuman: false, providerState: 'degraded' },
};

export function makeError(
  category: ErrorCategory,
  message: string,
  source: ClassifiedError['source'],
  extra: Partial<Omit<ClassifiedError, 'category' | 'message' | 'source'>> = {},
): ClassifiedError {
  const p = CATEGORY_POLICY[category];
  return {
    category,
    message,
    source,
    retryable: p.retryable,
    fallback: p.fallback,
    needsHuman: p.needsHuman,
    providerState: p.providerState,
    ...extra,
  };
}

const QUOTA_CODES = new Set([
  'insufficient_quota',
  'credit_balance_exhausted',
  'organization_spend_limit_exceeded',
  'project_spend_limit_exceeded',
  'organization_usage_limit_exceeded',
  'billing_hard_limit_reached',
  'billing_not_active',
]);

/** HTTP error (OpenAI SDK APIError, Anthropic api_error_status, etc.). */
export function classifyHttp(input: {
  status: number | null | undefined;
  code?: string | null;
  type?: string | null;
  message: string;
  retryAfterMs?: number | null;
}): ClassifiedError {
  const { status, message } = input;
  const code = input.code ?? null;
  const type = input.type ?? null;
  const extra = { httpStatus: status ?? null, code, retryAfterMs: input.retryAfterMs ?? null };
  if ((code && QUOTA_CODES.has(code)) || type === 'insufficient_quota') return makeError('quota_exhausted', message, 'http', extra);
  if (status === 401 || code === 'invalid_api_key' || type === 'authentication_error') return makeError('auth', message, 'http', extra);
  if (status === 403) return makeError('auth', message, 'http', extra);
  if (status === 429) {
    // A text hint may still reveal a quota/usage problem behind a 429.
    const fromText = classifyText(message);
    if (fromText && (fromText.category === 'quota_exhausted' || fromText.category === 'usage_limit')) return { ...fromText, ...extra, source: 'http' };
    return makeError('rate_limit', message, 'http', extra);
  }
  if (status === 529 || code === 'server_is_overloaded' || type === 'overloaded_error') return makeError('overloaded', message, 'http', extra);
  if (status === 503) return makeError('overloaded', message, 'http', extra);
  if (status === 408) return makeError('timeout', message, 'http', extra);
  if (status !== null && status !== undefined && status >= 500) return makeError('server_error', message, 'http', extra);
  if (status === 400 || status === 404 || status === 413 || status === 422) return makeError('invalid_request', message, 'http', extra);
  return classifyText(message) ?? makeError('unknown', message, 'http', extra);
}

const NETWORK_CODES = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'UND_ERR_HEADERS_TIMEOUT', 'ECONNABORTED']);

export function classifySystemError(err: unknown): ClassifiedError | null {
  const e = err as { code?: unknown; cause?: { code?: unknown }; name?: unknown; message?: unknown };
  const code = typeof e?.code === 'string' ? e.code : typeof e?.cause?.code === 'string' ? e.cause.code : null;
  const message = typeof e?.message === 'string' ? e.message : String(err);
  if (code && NETWORK_CODES.has(code)) return makeError('network', message, 'system', { code });
  if (code === 'ENOENT') return makeError('unknown', `executable not found: ${message}`, 'system', { code, providerState: 'unavailable', needsHuman: true });
  if (e?.name === 'APIConnectionError' || e?.name === 'APIConnectionTimeoutError') return makeError('network', message, 'system', { code });
  return null;
}

interface TextRule {
  re: RegExp;
  category: ErrorCategory;
}

/** Ordered: most specific first ("not your usage limit" must win over "usage limit"). */
const TEXT_RULES: TextRule[] = [
  { re: /not your usage limit|temporarily limiting requests/i, category: 'rate_limit' },
  { re: /insufficient[_ ]quota|exceeded your current quota|credit[_ ]balance|billing[_ ](hard[_ ]limit|not[_ ]active|error)|spend(ing)?[_ ]limit|out of credits|check your plan and billing/i, category: 'quota_exhausted' },
  { re: /you'?ve hit your (session|weekly|opus|sonnet|usage|5-hour|five[- ]hour)? ?limit|usage limit (reached|exceeded|hit)|claude ai usage limit|reached your usage limit|plan'?s? usage limit|limit will reset|upgrade to (pro|plus|max)/i, category: 'usage_limit' },
  { re: /\b401\b|unauthori[sz]ed|invalid[_ -](x-)?api[_ -]?key|incorrect api key|authentication[_ ](failed|error)|not logged in|please run \/login|login (expired|reached its time limit)|missing bearer|oauth token (has )?expired|invalid_api_key|account (is )?on hold|\b403\b.{0,40}forbidden/i, category: 'auth' },
  { re: /\b429\b|rate[_ -]?limit|too many requests|slow[_ ]down/i, category: 'rate_limit' },
  { re: /\b529\b|overloaded|server_is_overloaded|over capacity|\b503\b|service unavailable/i, category: 'overloaded' },
  { re: /ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network (error|is unreachable)|fetch failed|connection (reset|refused|closed|error)|stream disconnected before completion|getaddrinfo/i, category: 'network' },
  { re: /\b50[0-24]\b|internal server error|bad gateway|gateway time-?out|server[_ ]error|upstream (error|connect)/i, category: 'server_error' },
  { re: /context[_ ]length|maximum context|prompt is too long|too many tokens|model[_ ]not[_ ]found|does not exist|invalid_request|\b400\b|unsupported (model|parameter)/i, category: 'invalid_request' },
  { re: /timed? ?out|deadline exceeded/i, category: 'timeout' },
];

export function classifyText(text: string, now: Date = new Date()): ClassifiedError | null {
  if (!text) return null;
  for (const rule of TEXT_RULES) {
    if (rule.re.test(text)) {
      const hint = parseResetHint(text, now);
      return makeError(rule.category, text, 'text', {
        ...(hint.resetsAt ? { resetsAt: hint.resetsAt } : {}),
        ...(hint.retryAfterMs !== null ? { retryAfterMs: hint.retryAfterMs } : {}),
      });
    }
  }
  return null;
}

/**
 * Best-effort extraction of "when can I retry" from provider text:
 * "try again in 2h 10m", "retry after 30 seconds", "resets 3:45pm", ISO timestamps, epoch seconds.
 */
export function parseResetHint(text: string, now: Date = new Date()): { resetsAt: Date | null; retryAfterMs: number | null } {
  const iso = text.match(/\b(20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\b/);
  if (iso?.[1]) {
    const d = new Date(iso[1]);
    if (!Number.isNaN(d.getTime()) && d.getTime() > now.getTime()) return { resetsAt: d, retryAfterMs: d.getTime() - now.getTime() };
  }
  const dur = text.match(/(?:try again|retry|resets?|available) (?:in|after) ((?:\d+\s*(?:d|days?|h|hours?|hrs?|m|min(?:ute)?s?|s|sec(?:ond)?s?)\s*,?\s*(?:and\s*)?)+)/i);
  if (dur?.[1]) {
    const ms = parseDuration(dur[1]);
    if (ms > 0) return { resetsAt: new Date(now.getTime() + ms), retryAfterMs: ms };
  }
  const clock = text.match(/resets?(?: at)? (?:(mon|tue|wed|thu|fri|sat|sun)\w*\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (clock?.[2]) {
    let hour = Number(clock[2]) % 12;
    if (clock[4]?.toLowerCase() === 'pm') hour += 12;
    const minute = clock[3] ? Number(clock[3]) : 0;
    const target = new Date(now.getTime());
    target.setHours(hour, minute, 0, 0);
    if (clock[1]) {
      const days = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
      const wanted = days.indexOf(clock[1].slice(0, 3).toLowerCase());
      let delta = (wanted - target.getDay() + 7) % 7;
      if (delta === 0 && target.getTime() <= now.getTime()) delta = 7;
      target.setDate(target.getDate() + delta);
    } else if (target.getTime() <= now.getTime()) {
      target.setDate(target.getDate() + 1);
    }
    return { resetsAt: target, retryAfterMs: target.getTime() - now.getTime() };
  }
  return { resetsAt: null, retryAfterMs: null };
}

export function parseDuration(text: string): number {
  let ms = 0;
  const re = /(\d+(?:\.\d+)?)\s*(d|days?|h|hours?|hrs?|m|min(?:ute)?s?|s|sec(?:ond)?s?)\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[1]);
    const unit = (m[2] ?? '').toLowerCase();
    if (unit.startsWith('d')) ms += n * 86_400_000;
    else if (unit.startsWith('h')) ms += n * 3_600_000;
    else if (unit.startsWith('m')) ms += n * 60_000;
    else ms += n * 1000;
  }
  return Math.round(ms);
}

/** OpenAI-style reset header values: "1s", "6m0s", "20ms", "1h2m3.5s". */
export function parseHeaderDuration(value: string | null | undefined): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+(\.\d+)?$/.test(v)) return Math.round(Number(v) * 1000); // Retry-After in seconds
  let ms = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(v)) !== null) {
    matched = true;
    const n = Number(m[1]);
    if (m[2] === 'ms') ms += n;
    else if (m[2] === 'h') ms += n * 3_600_000;
    else if (m[2] === 'm') ms += n * 60_000;
    else ms += n * 1000;
  }
  return matched ? Math.round(ms) : null;
}
