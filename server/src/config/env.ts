import path from 'node:path';
import os from 'node:os';
import { z } from 'zod';

/**
 * Environment configuration. Secrets live ONLY here (process env / .env file) and are never
 * persisted. The database stores references (env var names), see ADR-0008.
 */

const bool = z
  .enum(['true', 'false', '1', '0', 'yes', 'no', ''])
  .optional()
  .transform((v) => v === 'true' || v === '1' || v === 'yes');

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

const intWithDefault = (def: number, min = 0) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().min(min));

const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  AICC_HOST: z.string().default('127.0.0.1'),
  AICC_PORT: intWithDefault(8787, 1),
  AICC_PUBLIC_ORIGIN: optionalString,
  AICC_ADMIN_USER: z.string().default('admin'),
  AICC_ADMIN_PASSWORD_HASH: optionalString,
  /** Plain-text admin password — accepted only outside production (dev convenience). */
  AICC_ADMIN_PASSWORD: optionalString,
  AICC_SESSION_TTL_HOURS: intWithDefault(12, 1),
  AICC_DATA_DIR: z.string().default('./data'),
  AICC_WORKSPACES_DIR: optionalString,
  AICC_WEB_DIST: optionalString,
  AICC_WORKER_ID: optionalString,
  AICC_WORKER_CONCURRENCY: intWithDefault(3, 1),
  AICC_LEASE_SECONDS: intWithDefault(120, 10),
  AICC_POLL_INTERVAL_MS: intWithDefault(2000, 50),
  AICC_TASK_TIMEOUT_MS: intWithDefault(30 * 60 * 1000, 1000),
  AICC_MAX_INLINE_RETRY_WAIT_MS: intWithDefault(90_000, 0),
  AICC_ENABLE_SIMULATED_PROVIDER: bool,
  AICC_LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  AICC_LOG_PRETTY: bool,

  // --- Claude (Claude Code via Agent SDK) ---
  CLAUDE_AUTH_MODE: z.enum(['api_key', 'claude_login']).default('api_key'),
  ANTHROPIC_API_KEY: optionalString,
  CLAUDE_MODEL: optionalString,
  CLAUDE_CODE_EXECUTABLE: optionalString,
  CLAUDE_MAX_TURNS: intWithDefault(40, 1),

  // --- OpenAI API (ChatGPT agent) ---
  OPENAI_API_KEY: optionalString,
  OPENAI_MODEL: z.string().default('gpt-6.2-sol'),
  OPENAI_BASE_URL: optionalString,
  OPENAI_ORG_ID: optionalString,
  OPENAI_PROJECT_ID: optionalString,
  OPENAI_MAX_TOOL_ROUNDS: intWithDefault(12, 1),

  // --- Codex (Codex CLI via Codex SDK) ---
  CODEX_AUTH_MODE: z.enum(['api_key', 'chatgpt_login']).default('api_key'),
  CODEX_API_KEY: optionalString,
  CODEX_MODEL: optionalString,
  CODEX_HOME: optionalString,
  CODEX_PATH: optionalString,

  // --- Research ---
  AICC_RESEARCH_TTL_DAYS: intWithDefault(30, 1),
  AICC_RESEARCH_MIN_RELIABILITY: z
    .string()
    .optional()
    .transform((v) => (v ? Number.parseFloat(v) : 0.5))
    .pipe(z.number().min(0).max(1)),
  BRAVE_SEARCH_API_KEY: optionalString,
});

export type Env = z.infer<typeof EnvSchema>;

/** Names of env vars whose values are secrets (used for redaction and status reporting). */
export const SECRET_ENV_NAMES = [
  'ANTHROPIC_API_KEY',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'BRAVE_SEARCH_API_KEY',
  'AICC_ADMIN_PASSWORD',
  'AICC_ADMIN_PASSWORD_HASH',
] as const;

export interface AppConfig {
  env: Env;
  isProduction: boolean;
  dataDir: string;
  workspacesDir: string;
  codexHome: string;
  workerId: string;
  /** Actual secret values currently loaded (for exact-match redaction). Never serialize. */
  secretValues: string[];
}

export class ConfigError extends Error {
  constructor(public readonly issues: string[]) {
    super(`Invalid configuration:\n - ${issues.join('\n - ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(source);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`));
  }
  const env = parsed.data;
  const issues: string[] = [];
  const isProduction = env.NODE_ENV === 'production';

  if (isProduction && env.AICC_ADMIN_PASSWORD) {
    issues.push('AICC_ADMIN_PASSWORD (plain text) is not allowed in production; use AICC_ADMIN_PASSWORD_HASH');
  }
  if (isProduction && !env.AICC_ADMIN_PASSWORD_HASH) {
    issues.push('AICC_ADMIN_PASSWORD_HASH is required in production (generate with `aicc hash-password`)');
  }
  if (isProduction && env.AICC_ENABLE_SIMULATED_PROVIDER) {
    issues.push('AICC_ENABLE_SIMULATED_PROVIDER must be false in production (ADR-0009)');
  }
  if (issues.length > 0) throw new ConfigError(issues);

  const dataDir = path.resolve(env.AICC_DATA_DIR);
  const secretValues = SECRET_ENV_NAMES.map((n) => source[n])
    .filter((v): v is string => typeof v === 'string' && v.trim().length >= 6)
    .map((v) => v.trim());
  // The DB password is a secret too.
  const dbPassword = extractDbPassword(env.DATABASE_URL);
  if (dbPassword && dbPassword.length >= 4) secretValues.push(dbPassword);

  return {
    env,
    isProduction,
    dataDir,
    workspacesDir: path.resolve(env.AICC_WORKSPACES_DIR ?? path.join(dataDir, 'workspaces')),
    codexHome: path.resolve(env.CODEX_HOME ?? path.join(dataDir, 'codex-home')),
    workerId: env.AICC_WORKER_ID ?? `${os.hostname()}-${process.pid}`,
    secretValues,
  };
}

function extractDbPassword(url: string): string | undefined {
  try {
    const u = new URL(url);
    return u.password ? decodeURIComponent(u.password) : undefined;
  } catch {
    return undefined;
  }
}

/** Credential presence report — never includes values. */
export function credentialStatus(config: AppConfig, envName: string | null | undefined): 'configured' | 'missing' | 'not_required' {
  if (!envName) return 'not_required';
  const value = (config.env as Record<string, unknown>)[envName];
  return typeof value === 'string' && value.length > 0 ? 'configured' : 'missing';
}

/** Read a secret by env-var reference. Only adapters call this, right before spawning/calling a provider. */
export function readSecret(config: AppConfig, envName: string | null | undefined): string | undefined {
  if (!envName) return undefined;
  const value = (config.env as Record<string, unknown>)[envName];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
