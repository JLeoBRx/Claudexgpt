import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../src/config/env.js';
import { App, type AppOptions } from '../../src/app.js';
import { createLogger } from '../../src/lib/logger.js';
import { Redactor } from '../../src/lib/redact.js';
import { createTestDatabase, dropTestDatabase } from './db.js';

export const TEST_ADMIN_PASSWORD = 'test-password-123';

export interface TestContext {
  app: App;
  dataDir: string;
  dbName: string;
  dbUrl: string;
  env: Record<string, string>;
  cleanup(): Promise<void>;
}

/** Fresh database + data dir + App per test file. */
export async function createTestApp(
  envOverrides: Record<string, string> = {},
  opts: AppOptions & { reuseDb?: { name: string; url: string }; dataDir?: string } = {},
): Promise<TestContext> {
  const db = opts.reuseDb ?? (await createTestDatabase());
  const dataDir = opts.dataDir ?? (await fs.mkdtemp(path.join(os.tmpdir(), 'aicc-test-')));
  const env: Record<string, string> = {
    NODE_ENV: 'test',
    DATABASE_URL: db.url,
    AICC_DATA_DIR: dataDir,
    AICC_ADMIN_USER: 'admin',
    AICC_ADMIN_PASSWORD: TEST_ADMIN_PASSWORD,
    AICC_ENABLE_SIMULATED_PROVIDER: 'true',
    AICC_LOG_LEVEL: process.env.AICC_TEST_LOG_LEVEL ?? 'silent',
    AICC_LEASE_SECONDS: '10',
    AICC_POLL_INTERVAL_MS: '50',
    ...envOverrides,
  };
  const config = loadConfig(env);
  const redactor = new Redactor(config.secretValues);
  const logger = createLogger({ level: env.AICC_LOG_LEVEL ?? 'silent', redactor });
  const app = await App.create(config, { logger, crossProcessEvents: false, ...opts });
  let cleaned = false;
  return {
    app,
    dataDir,
    dbName: db.name,
    dbUrl: db.url,
    env,
    async cleanup() {
      if (cleaned) return;
      cleaned = true;
      await app.close().catch(() => {});
      if (!opts.reuseDb) await dropTestDatabase(db.name).catch(() => {});
      if (!opts.dataDir) await fs.rm(dataDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
