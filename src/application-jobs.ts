import type pg from 'pg';
import { processRawPunch } from './attendance.js';
import { registerJob } from './jobs.js';

interface RawPunchJobPayload {
  rawPunchId?: unknown;
}

export function registerApplicationJobs(pool: pg.Pool): void {
  registerJob('attendance.reprocess_raw_punch', async (payload) => {
    const rawPunchId = (payload as RawPunchJobPayload | null)?.rawPunchId;
    if (typeof rawPunchId !== 'string' && typeof rawPunchId !== 'number') {
      throw new Error('rawPunchId must be a numeric raw_punches id');
    }
    if (!/^\d+$/.test(String(rawPunchId))) {
      throw new Error('rawPunchId must be a numeric raw_punches id');
    }
    const result = await processRawPunch(pool, rawPunchId);
    if (!result) throw new Error(`raw punch ${rawPunchId} was not found`);
  });

  registerJob('storage.reconcile_quota', async () => {
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(804211)');
      const result = await client.query(
        `update storage_usage
            set used_bytes = (select coalesce(sum(size_bytes), 0)::bigint from video_objects)
          where id = 1
          returning used_bytes`,
      );
      if (result.rowCount !== 1) throw new Error('storage quota ledger row is missing');
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}
