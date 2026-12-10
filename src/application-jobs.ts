import type pg from 'pg';
import { processRawPunch } from './attendance.js';
import { registerJob } from './jobs.js';
import { releaseExpiredVideoUploads } from './storage.js';

interface RawPunchJobPayload {
  rawPunchId?: unknown;
}

export function registerApplicationJobs(pool: pg.Pool): void {
  registerJob('payment.recorded', async (payload) => {
    process.stdout.write(`${JSON.stringify({
      timestamp: new Date().toISOString(), level: 'info', event: 'payment.recorded', payload,
    })}\n`);
  });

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
    await releaseExpiredVideoUploads(pool);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock(804211)');
      await client.query(
        `update storage_usage
            set used_bytes = (select coalesce(sum(size_bytes), 0)::bigint from video_objects) +
              (select coalesce(sum(size_bytes), 0)::bigint from pending_video_uploads where expires_at > now())
          where id = 1
          returning used_bytes`,
      );
      const ledger = await client.query('select 1 from storage_usage where id=1');
      if (!ledger.rowCount) throw new Error('storage quota ledger row is missing');
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  });
}
