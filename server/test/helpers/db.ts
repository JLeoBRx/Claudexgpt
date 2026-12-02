import pg from 'pg';
import { randomBytes } from 'node:crypto';

export const TEST_DATABASE_URL =
  process.env.TEST_DATABASE_URL ?? 'postgres://aicc:aicc_dev_password@127.0.0.1:54329/aicc_test';
export const TEMPLATE_DB = 'aicc_tpl';

export function urlFor(dbName: string): string {
  const u = new URL(TEST_DATABASE_URL);
  u.pathname = `/${dbName}`;
  return u.toString();
}

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ connectionString: TEST_DATABASE_URL });
  await c.connect();
  try {
    return await fn(c);
  } finally {
    await c.end();
  }
}

/** Creates an isolated database cloned from the migrated template. */
export async function createTestDatabase(): Promise<{ name: string; url: string }> {
  const name = `aicc_t_${randomBytes(6).toString('hex')}`;
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      await admin((c) => c.query(`CREATE DATABASE ${name} TEMPLATE ${TEMPLATE_DB}`));
      return { name, url: urlFor(name) };
    } catch (err) {
      // concurrent clones of the same template can collide briefly
      if (!/being accessed by other users/.test((err as Error).message) || attempt === 19) throw err;
      await new Promise((r) => setTimeout(r, 100 + Math.random() * 300));
    }
  }
  throw new Error('unreachable');
}

export async function dropTestDatabase(name: string): Promise<void> {
  await admin((c) => c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
}

export async function recreateTemplate(migrate: (url: string) => Promise<void>): Promise<void> {
  await admin(async (c) => {
    await c.query(`DROP DATABASE IF EXISTS ${TEMPLATE_DB} WITH (FORCE)`);
    await c.query(`CREATE DATABASE ${TEMPLATE_DB}`);
  });
  await migrate(urlFor(TEMPLATE_DB));
  // Clean up databases left by interrupted runs.
  await admin(async (c) => {
    const res = await c.query<{ datname: string }>(`SELECT datname FROM pg_database WHERE datname LIKE 'aicc\\_t\\_%'`);
    for (const r of res.rows) await c.query(`DROP DATABASE IF EXISTS ${r.datname} WITH (FORCE)`).catch(() => {});
  });
}
