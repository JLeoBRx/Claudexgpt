import { pino, type Logger } from 'pino';
import { PINO_REDACT_PATHS, type Redactor } from './redact.js';

export type { Logger };

/**
 * Structured JSON logger. Every log line passes through the Redactor (exact secret values and
 * credential patterns) in addition to pino's path-based redaction.
 */
export function createLogger(opts: { level: string; pretty?: boolean; redactor: Redactor; name?: string }): Logger {
  const { redactor } = opts;
  return pino({
    name: opts.name ?? 'aicc',
    level: opts.level,
    redact: { paths: PINO_REDACT_PATHS, censor: '[REDACTED]' },
    hooks: {
      logMethod(args, method) {
        const redacted = args.map((a) => (typeof a === 'string' ? redactor.redactString(a) : redactor.redact(a)));
        return method.apply(this, redacted as Parameters<typeof method>);
      },
    },
    serializers: {
      err: (err: unknown) => {
        if (!(err instanceof Error)) return redactor.redact(err);
        return redactor.redact({
          type: err.name,
          message: err.message,
          stack: err.stack,
          ...(typeof (err as { code?: unknown }).code !== 'undefined' ? { code: (err as { code?: unknown }).code } : {}),
        });
      },
    },
    ...(opts.pretty ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'SYS:standard' } } } : {}),
  });
}
