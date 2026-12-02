import type { Queryable } from '../db/pool.js';
import { camelize } from './records.js';

export const toSnake = (k: string): string => k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);

/**
 * Builds "col = $n" fragments from a camelCase patch. Only allowlisted columns are accepted, so
 * API input can never inject column names. jsonb columns are JSON-encoded explicitly (pg would
 * otherwise serialize JS arrays as Postgres array literals).
 */
export function buildSet(
  patch: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  jsonCols: ReadonlySet<string>,
  startIndex = 1,
): { fragments: string[]; values: unknown[] } {
  const fragments: string[] = [];
  const values: unknown[] = [];
  let i = startIndex;
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    const col = toSnake(key);
    if (!allowed.has(col)) throw new Error(`Column not updatable: ${col}`);
    fragments.push(`${col} = $${i++}`);
    values.push(jsonCols.has(col) && value !== null ? JSON.stringify(value) : value);
  }
  return { fragments, values };
}

export abstract class BaseRepository {
  constructor(protected readonly db: Queryable) {}

  protected async one<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    const res = await this.db.query(sql, params);
    const row = res.rows[0] as Record<string, unknown> | undefined;
    return row ? camelize<T>(row) : null;
  }

  protected async many<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.db.query(sql, params);
    return (res.rows as Record<string, unknown>[]).map((r) => camelize<T>(r));
  }

  protected async exec(sql: string, params: unknown[] = []): Promise<number> {
    const res = await this.db.query(sql, params);
    return res.rowCount ?? 0;
  }
}

export const json = (v: unknown): string => JSON.stringify(v ?? null);
