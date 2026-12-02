/**
 * Secret redaction applied to logs AND to everything persisted (events, errors, messages).
 * Two layers: (1) exact values of loaded secrets, (2) generic credential patterns.
 */

export const REDACTED = '[REDACTED]';

interface Rule {
  re: RegExp;
  replace: (match: string, ...groups: string[]) => string;
}

const RULES: Rule[] = [
  // Private key blocks
  { re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, replace: () => REDACTED },
  // Anthropic keys / OAuth tokens
  { re: /sk-ant-[A-Za-z0-9_-]{8,}/g, replace: () => REDACTED },
  // OpenAI keys (classic, project, service account, admin)
  { re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_-]{16,}/g, replace: () => REDACTED },
  // GitHub tokens
  { re: /\b(?:ghp|gho|ghu|ghs|github_pat)_[A-Za-z0-9_]{16,}/g, replace: () => REDACTED },
  // Slack tokens
  { re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, replace: () => REDACTED },
  // AWS access key ids
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replace: () => REDACTED },
  // Authorization: Bearer <token>
  { re: /(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, replace: (_m, prefix) => `${prefix}${REDACTED}` },
  // key=value / "key": "value" assignments with secret-looking keys
  {
    re: /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd)["']?\s*[:=]\s*["']?)([^\s"',;&]{6,})/gi,
    replace: (_m, prefix) => `${prefix}${REDACTED}`,
  },
  // Connection strings with inline passwords
  { re: /([a-z][a-z0-9+.-]*:\/\/[^:/\s@]+:)([^@\s]+)(@)/gi, replace: (_m, p1, _p2, p3) => `${p1}${REDACTED}${p3}` },
];

const SECRET_KEY_RE =
  /^(?:.*[_-])?(?:api[_-]?key|apikey|secret|password|passwd|token|access[_-]?token|refresh[_-]?token|authorization|cookie|credentials?|private[_-]?key)$/i;

export class Redactor {
  private exact: string[];

  constructor(secretValues: string[] = []) {
    this.exact = [];
    for (const s of secretValues) this.addSecret(s);
  }

  addSecret(value: string | undefined): void {
    if (!value || value.length < 4 || this.exact.includes(value)) return;
    this.exact.push(value);
    // Longest first so overlapping secrets are fully removed.
    this.exact.sort((a, b) => b.length - a.length);
  }

  redactString(input: string): string {
    let out = input;
    for (const s of this.exact) {
      if (out.includes(s)) out = out.split(s).join(REDACTED);
    }
    for (const rule of RULES) {
      rule.re.lastIndex = 0;
      out = out.replace(rule.re, (match: string, ...rest: unknown[]) => {
        const groups = rest.filter((x): x is string => typeof x === 'string');
        return rule.replace(match, ...groups);
      });
    }
    return out;
  }

  /** Deep-redact any JSON-like value. Values under secret-looking keys are blanked entirely. */
  redact<T>(value: T, depth = 0): T {
    if (depth > 16) return value;
    if (typeof value === 'string') return this.redactString(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.redact(v, depth + 1)) as T;
    if (value && typeof value === 'object') {
      if (value instanceof Date) return value;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] =
          SECRET_KEY_RE.test(k) && (typeof v === 'string' || typeof v === 'number') && String(v).length > 0
            ? REDACTED
            : this.redact(v, depth + 1);
      }
      return out as T;
    }
    return value;
  }
}

/** Field paths blanked by pino before serialization (defense in depth; strings are also redacted). */
export const PINO_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'res.headers["set-cookie"]',
  '*.apiKey',
  '*.api_key',
  '*.password',
  '*.token',
  '*.secret',
  '*.authorization',
  'headers.authorization',
  'env',
];
