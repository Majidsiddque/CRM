import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { registerApplicationJobs } from '../src/application-jobs.js';
import { enqueueJob, registerJob, runOneJob } from '../src/jobs.js';
import { recordOutboxEvent, runOneOutboxEvent } from '../src/outbox.js';

const pool = new pg.Pool({
  connectionString: getTestDatabaseUrl(),
});
let api: Server;
let base = '';
const opsToken = 'jobs-test-ops-token';
const oldToken = process.env.OPS_TOKEN;
const oldLimit = process.env.JOB_MAX_ATTEMPTS;

beforeAll(async () => {
  process.env.OPS_TOKEN = opsToken;
  process.env.JOB_MAX_ATTEMPTS = '3';
  api = createServer(createApp(pool));
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await pool.end();
  if (oldToken === undefined) delete process.env.OPS_TOKEN; else process.env.OPS_TOKEN = oldToken;
  if (oldLimit === undefined) delete process.env.JOB_MAX_ATTEMPTS; else process.env.JOB_MAX_ATTEMPTS = oldLimit;
});

describe('background job queue', () => {
  it('relays committed outbox events exactly once into the durable jobs table', async () => {
    const kind = `outbox-${randomUUID()}`;
    const key = `event-${randomUUID()}`;
    registerJob(kind, async () => undefined);
    const client = await pool.connect();
    try {
      await client.query('begin');
      await recordOutboxEvent(client, key, kind, { durable: true });
      await client.query('commit');
    } finally {
      client.release();
    }
    expect(await runOneOutboxEvent(pool, key)).toBe(true);
    expect(await runOneOutboxEvent(pool, key)).toBe(false);
    const rows = await pool.query(
      `select o.published_at, j.outbox_event_id, j.payload
       from outbox_events o join jobs j on j.outbox_event_id=o.id where o.event_key=$1`,
      [key],
    );
    expect(rows.rowCount).toBe(1);
    expect(rows.rows[0]?.published_at).toBeInstanceOf(Date);
    expect(rows.rows[0]?.payload).toEqual({ durable: true });
  });

  it('adds a trace code to every HTTP response', async () => {
    const response = await fetch(`${base}/health`);
    expect(response.headers.get('x-trace-id')).toMatch(/^[0-9a-f-]{36}$/i);
  });

  it('registers useful application handlers', async () => {
    registerApplicationJobs(pool);
    const kind = 'storage.reconcile_quota';
    await pool.query("update jobs set status='succeeded' where kind=$1 and status='queued'", [kind]);
    const before = await pool.query(
      `select (select used_bytes from storage_usage where id=1)::text as used,
              (select coalesce(sum(size_bytes), 0)::text from video_objects) as actual`,
    );
    const job = await enqueueJob(pool, kind, {}) as { id: string };
    expect(await runOneJob(pool, kind)).toBe(true);
    const status = await pool.query('select status from jobs where id=$1', [job.id]);
    expect(status.rows[0]?.status).toBe('succeeded');
    const after = await pool.query(
      `select (select used_bytes from storage_usage where id=1)::text as used,
              (select coalesce(sum(size_bytes), 0)::text from video_objects) as actual`,
    );
    expect(after.rows[0]?.used).toBe(after.rows[0]?.actual);
    expect(Number(before.rows[0]?.actual)).toBe(Number(after.rows[0]?.actual));
  });

  it('reprocesses one raw punch through the registered attendance handler', async () => {
    registerApplicationJobs(pool);
    const serial = `JOB-${randomUUID()}`;
    const time = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const raw = await pool.query(
      `insert into raw_punches (device_serial, method, url, headers, body)
       values ($1, 'POST', '/iclock/cdata?table=ATTLOG', '{}'::jsonb, $2) returning id`,
      [serial, Buffer.from(`job-pin\t${time}\t0\t1\t0\t0\t0\n`)],
    );
    const rawPunchId = String(raw.rows[0]?.id);
    const job = await enqueueJob(pool, 'attendance.reprocess_raw_punch', { rawPunchId }) as { id: string };

    expect(await runOneJob(pool, 'attendance.reprocess_raw_punch')).toBe(true);
    const status = await pool.query('select status from jobs where id=$1', [job.id]);
    const punches = await pool.query('select device_serial from punches where raw_punch_id=$1', [rawPunchId]);
    expect(status.rows[0]?.status).toBe('succeeded');
    expect(punches.rows).toEqual([{ device_serial: serial }]);
  });

  it('applies growing retry delays, records final failure, and protects replay controls', async () => {
    const kind = `retry-${randomUUID()}`;
    registerJob(kind, async () => { throw new Error('intentional test failure'); });
    const job = await enqueueJob(pool, kind, { test: true }) as { id: string };

    expect(await runOneJob(pool, kind)).toBe(true);
    let row = (await pool.query('select status, attempts, run_at from jobs where id=$1', [job.id])).rows[0] as { status: string; attempts: number; run_at: Date };
    expect(row.status).toBe('queued');
    expect(row.attempts).toBe(1);
    expect(new Date(row.run_at).getTime() - Date.now()).toBeGreaterThan(3500);
    expect(new Date(row.run_at).getTime() - Date.now()).toBeLessThan(6500);

    await pool.query('update jobs set run_at=now() where id=$1', [job.id]);
    expect(await runOneJob(pool, kind)).toBe(true);
    row = (await pool.query('select status, attempts, run_at from jobs where id=$1', [job.id])).rows[0] as typeof row;
    expect(row.status).toBe('queued');
    expect(row.attempts).toBe(2);
    expect(new Date(row.run_at).getTime() - Date.now()).toBeGreaterThan(8500);
    expect(new Date(row.run_at).getTime() - Date.now()).toBeLessThan(11500);

    await pool.query('update jobs set run_at=now() where id=$1', [job.id]);
    expect(await runOneJob(pool, kind)).toBe(true);
    row = (await pool.query('select status, attempts from jobs where id=$1', [job.id])).rows[0] as { status: string; attempts: number };
    expect(row).toEqual({ status: 'failed', attempts: 3 });
    const failed = await pool.query('select job_id, attempts, error from failed_jobs where job_id=$1', [job.id]);
    expect(failed.rows[0]).toMatchObject({ job_id: job.id, attempts: 3, error: 'intentional test failure' });

    expect((await fetch(`${base}/api/jobs/failed`)).status).toBe(401);
    const headers = { 'x-ops-token': opsToken };
    const listed = await fetch(`${base}/api/jobs/failed`, { headers });
    expect(listed.status).toBe(200);
    expect((await listed.json() as { rows: Array<{ job_id: string }> }).rows.some((item) => item.job_id === job.id)).toBe(true);

    const replay = await fetch(`${base}/api/jobs/failed/${job.id}/replay`, { method: 'POST', headers });
    expect(replay.status).toBe(200);
    const replayed = await pool.query('select status, attempts from jobs where id=$1', [job.id]);
    expect(replayed.rows[0]).toEqual({ status: 'queued', attempts: 0 });
    const marker = await pool.query('select replayed_at from failed_jobs where job_id=$1', [job.id]);
    expect(marker.rows[0].replayed_at).toBeInstanceOf(Date);
  });

  it('recovers a job abandoned mid-run by a crash or restart, but not one still within its lease', async () => {
    const kind = `abandoned-${randomUUID()}`;
    let runs = 0;
    registerJob(kind, async () => { runs += 1; });
    const job = await enqueueJob(pool, kind, { restart: true }) as { id: string };

    // Simulate a worker that claimed the job and then died before finishing.
    await pool.query("update jobs set status='running', attempts=1, updated_at=now() where id=$1", [job.id]);
    expect(await runOneJob(pool, kind)).toBe(false); // still leased: must not run twice
    expect(runs).toBe(0);

    await pool.query("update jobs set updated_at=now() - interval '1 hour' where id=$1", [job.id]);
    expect(await runOneJob(pool, kind)).toBe(true);
    expect(runs).toBe(1);
    const result = await pool.query('select status, attempts from jobs where id=$1', [job.id]);
    expect(result.rows[0]).toEqual({ status: 'succeeded', attempts: 2 });
  });

  it('runs a registered job successfully', async () => {
    const kind = `success-${randomUUID()}`;
    let received: unknown;
    registerJob(kind, async (payload) => { received = payload; });
    const job = await enqueueJob(pool, kind, { hello: 'world' }) as { id: string };
    expect(await runOneJob(pool, kind)).toBe(true);
    expect(received).toEqual({ hello: 'world' });
    const result = await pool.query('select status, attempts from jobs where id=$1', [job.id]);
    expect(result.rows[0]).toEqual({ status: 'succeeded', attempts: 1 });
  });
});
