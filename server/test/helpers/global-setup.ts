import { createPool } from '../../src/db/pool.js';
import { runMigrations } from '../../src/db/migrate.js';
import { recreateTemplate } from './db.js';

export default async function setup(): Promise<void> {
  await recreateTemplate(async (url) => {
    const pool = createPool(url);
    try {
      await runMigrations(pool);
    } finally {
      await pool.end();
    }
  });
}
