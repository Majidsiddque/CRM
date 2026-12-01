import { readFile } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import type { Request, Response } from 'express';
import type pg from 'pg';

function requireOps(req: Request, res: Response): boolean {
  const token = process.env.OPS_TOKEN;
  if (!token || req.header('x-ops-token') !== token) {
    res.status(401).json({ error: 'valid x-ops-token required' });
    return false;
  }
  return true;
}

function parseCsv(source: string): Record<string, string>[] {
  const lines = source.trim().split(/\r?\n/);
  const fields = (line: string) => [...line.matchAll(/(?:^|,)\s*(?:"((?:[^"]|"")*)"|([^,]*))/g)]
    .map((match) => (match[1] ?? match[2] ?? '').replace(/""/g, ''));
  const headers = fields(lines.shift() ?? '');
  return lines.filter(Boolean).map((line) => Object.fromEntries(fields(line).map((value, i) => [headers[i] ?? '', value])));
}

export function opsApi(pool: pg.Pool): express.Router {
  const router = express.Router();
  router.get('/api/ops/punches', async (req, res) => {
    if (!requireOps(req, res)) return;
    const serial = String(req.query.serial ?? '').slice(0, 100);
    const param = serial || null;
    try {
      const [raw, punches, processed] = await Promise.all([
        pool.query(`select id, received_at, device_serial, method, octet_length(body)::int as body_size from raw_punches where ($1::text is null or device_serial=$1) order by received_at desc limit 100`, [param]),
        pool.query(`select device_serial, employee_pin, device_time, corrected_time, clock_offset_seconds, clock_flag, lag_seconds, batch_size from punches where ($1::text is null or device_serial=$1) order by received_at desc limit 100`, [param]),
        pool.query(`select p.raw_punch_id, p.duplicates, r.device_serial from processed_raw_punches p join raw_punches r on r.id=p.raw_punch_id where ($1::text is null or r.device_serial=$1) order by p.processed_at desc limit 100`, [param]),
      ]);
      res.json({ raw: raw.rows, punches: punches.rows, processed: processed.rows });
    } catch (error) { res.status(500).json({ error: (error as Error).message }); }
  });
  router.get('/api/ops/storage', async (req, res) => {
    if (!requireOps(req, res)) return;
    try {
      const result = await pool.query('select used_bytes from storage_usage where id=1');
      res.json({ usedBytes: Number(result.rows[0]?.used_bytes ?? 0), limitBytes: Number(process.env.STORAGE_LIMIT_BYTES ?? 524288000) });
    } catch (error) { res.status(500).json({ error: (error as Error).message }); }
  });
  router.get('/api/videos', async (req, res) => {
    if (!requireOps(req, res)) return;
    try {
      const result = await pool.query('select id, object_key, size_bytes, created_at from video_objects order by created_at desc limit 100');
      res.json({ rows: result.rows });
    } catch (error) { res.status(500).json({ error: (error as Error).message }); }
  });
  router.get('/api/ops/registrations', (req, res) => {
    if (!requireOps(req, res)) return;
    void readFile(path.resolve('REGISTRATIONS_TRACKER.csv'), 'utf8')
      .then((csv) => res.json({ rows: parseCsv(csv) }))
      .catch(() => res.status(404).json({ error: 'registration tracker not found' }));
  });
  router.get('/api/ops/status', (req, res) => {
    if (!requireOps(req, res)) return;
    void readFile(path.resolve('docs/experiment-status.json'), 'utf8')
      .then((status) => res.type('application/json').send(status))
      .catch(() => res.status(404).json({ error: 'experiment status not found' }));
  });
  router.get('/api/ops/jobs', async (req, res) => {
    if (!requireOps(req, res)) return;
    try {
      const result = await pool.query('select id, kind, status, attempts, run_at, last_error from jobs order by created_at desc limit 100');
      res.json({ rows: result.rows, maxAttempts: Number(process.env.JOB_MAX_ATTEMPTS ?? 5) });
    } catch (error) { res.status(500).json({ error: (error as Error).message }); }
  });
  router.get('/api/ops/payments', async (req, res) => {
    if (!requireOps(req, res)) return;
    let client: pg.PoolClient | undefined;
    try {
      // Inspect each tenant through its own RLS context; the ordinary CRM route stays unchanged.
      const institutes = await pool.query('select id from institutes order by id');
      client = await pool.connect();
      const rows: Record<string, unknown>[] = [];
      for (const institute of institutes.rows as { id: string }[]) {
        await client.query('begin');
        try {
          await client.query("select set_config('app.institute_id', $1, true)", [institute.id]);
          const result = await client.query('select razorpay_payment_id, amount_paise, currency, status, created_at from payments order by created_at desc limit 100');
          rows.push(...result.rows);
        } finally { await client.query('rollback'); }
      }
      rows.sort((a, b) => new Date(String(b.created_at)).getTime() - new Date(String(a.created_at)).getTime());
      res.json({ rows: rows.slice(0, 100) });
    } catch (error) { res.status(500).json({ error: (error as Error).message }); }
    finally { client?.release(); }
  });
  return router;
}
