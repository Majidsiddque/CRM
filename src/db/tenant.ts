import type pg from 'pg';
import type { PoolClient } from 'pg';

/**
 * Runs a callback inside a PostgreSQL transaction with transaction-local
 * `app.institute_id` set for Row-Level Security.
 *
 * Preserves explicit commit semantics: callers that write data must call
 * `await c.query('commit')`; otherwise the transaction rolls back in `finally`.
 */
export async function asInstitute<T>(
  pool: pg.Pool,
  instituteId: string,
  fn: (c: PoolClient) => Promise<T>,
): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    await c.query("select set_config('app.institute_id', $1, true)", [instituteId]);
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => undefined);
    c.release();
  }
}
