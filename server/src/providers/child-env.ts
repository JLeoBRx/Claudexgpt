import fs from 'node:fs';
import path from 'node:path';

/**
 * Minimal, explicit environment for agent subprocesses (ADR-0008): no DATABASE_URL, no admin
 * secrets, no other provider's keys. Only locale/path/proxy/CA variables are inherited.
 */
const PASSTHROUGH = [
  'PATH',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'https_proxy',
  'http_proxy',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'REQUESTS_CA_BUNDLE',
  'CODEX_CA_CERTIFICATE',
  'NODE_USE_ENV_PROXY',
];

export function buildChildEnv(opts: { home: string; extra?: Record<string, string | undefined>; source?: NodeJS.ProcessEnv }): Record<string, string> {
  const source = opts.source ?? process.env;
  const env: Record<string, string> = {};
  for (const k of PASSTHROUGH) {
    const v = source[k];
    if (typeof v === 'string' && v.length > 0) env[k] = v;
  }
  fs.mkdirSync(opts.home, { recursive: true });
  const tmp = path.join(opts.home, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  env['HOME'] = opts.home;
  env['TMPDIR'] = tmp;
  env['TERM'] = env['TERM'] ?? 'dumb';
  env['LANG'] = env['LANG'] ?? 'C.UTF-8';
  for (const [k, v] of Object.entries(opts.extra ?? {})) if (typeof v === 'string' && v.length > 0) env[k] = v;
  return env;
}

/** Isolated HOME per provider under the data dir (keeps agents away from the operator's real HOME). */
export function agentHome(dataDir: string, provider: string): string {
  return path.join(dataDir, 'agent-home', provider);
}
