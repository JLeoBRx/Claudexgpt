import pg from 'pg';

const { Pool, types } = pg;

// Return NUMERIC as JS numbers (costs are small decimals) and BIGINT ids as numbers.
types.setTypeParser(1700, (v: string) => Number.parseFloat(v));
types.setTypeParser(20, (v: string) => Number.parseInt(v, 10));

export type DbPool = pg.Pool;
export type DbClient = pg.PoolClient;
/** Anything that can run a query: the pool or a client inside a transaction. */
export type Queryable = Pick<pg.Pool, 'query'> | Pick<pg.PoolClient, 'query'>;

export function createPool(connectionString: string, opts: { max?: number; applicationName?: string } = {}): DbPool {
  const pool = new Pool({
    connectionString,
    max: opts.max ?? 10,
    application_name: opts.applicationName ?? 'aicc',
    idleTimeoutMillis: 30_000,
  });
  // Without a listener an idle-client error would crash the process.
  pool.on('error', () => {});
  return pool;
}

export async function withTransaction<T>(pool: DbPool, fn: (client: DbClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
