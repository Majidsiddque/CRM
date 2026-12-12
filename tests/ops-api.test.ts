import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const secret = 'response-secret-must-not-leak';
const queries: string[] = [];
const query = async (sql: string) => {
  queries.push(sql);
  if (sql.includes('from institutes')) return { rows: [{ id: 'inst1' }] };
    if (sql.includes('octet_length(body)')) return { rows: [{ id: 1, received_at: '2026-01-01', device_serial: 'M1', method: 'POST', body_size: 4 }] };
    if (sql.includes('from punches')) return { rows: [{ employee_pin: '123', device_time: '2026-01-01', corrected_time: '2026-01-01', clock_offset_seconds: 0, clock_flag: 'ok', lag_seconds: 3, batch_size: 1 }] };
    if (sql.includes('processed_raw_punches')) return { rows: [{ raw_punch_id: 1, duplicates: 2 }] };
    if (sql.includes('storage_usage')) return { rows: [{ used_bytes: '42' }] };
    if (sql.includes('video_objects')) return { rows: [{ id: 'v1', object_key: 'videos/object', size_bytes: 4, created_at: '2026-01-01' }] };
    if (sql.includes('from jobs')) return { rows: [{ id: 'j1', kind: 'demo', status: 'queued', attempts: 0, run_at: '2026-01-01', last_error: null }] };
    if (sql.includes('from payments')) return { rows: [{ razorpay_payment_id: 'pay_1', amount_paise: 100, currency: 'INR', status: 'captured', created_at: '2026-01-01' }] };
  return { rows: [] };
};
const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;
let server: Server;
let base = '';
const oldToken = process.env.OPS_TOKEN;

beforeAll(async () => {
  process.env.OPS_TOKEN = 'ops-api-test-token';
  server = createServer(createApp(pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  if (oldToken === undefined) delete process.env.OPS_TOKEN;
  else process.env.OPS_TOKEN = oldToken;
});

const endpoints = ['/api/ops/punches', '/api/ops/storage', '/api/videos', '/api/ops/registrations', '/api/ops/status', '/api/ops/jobs', '/api/ops/payments', '/api/ops/enquiries'];
describe('operator read-only endpoints', () => {
  it('serves the new dashboard page', async () => {
    const response = await fetch(base + '/ops');
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('Experiments &amp; Ops');
    expect(html).not.toMatch(/localStorage|sessionStorage|<script[^>]+src=/i);
  });

  it('requires the ops token on every new read endpoint', async () => {
    const responses = await Promise.all(endpoints.map((url) => fetch(base + url)));
    expect(responses.map((response) => response.status)).toEqual(endpoints.map(() => 401));
  });

  it('returns only operational metadata and never raw bodies, headers, payloads, or signed URLs', async () => {
    for (const endpoint of endpoints) {
      queries.length = 0;
      const response = await fetch(base + endpoint, { headers: { 'x-ops-token': 'ops-api-test-token' } });
      expect(response.status, endpoint).toBe(200);
      const body = await response.text();
      expect(body, endpoint).not.toContain(secret);
      if (endpoint === '/api/ops/storage') expect(JSON.parse(body)).toEqual({ usedBytes: 42, limitBytes: 524288000 });
      if (endpoint === '/api/ops/punches') expect(body).toContain('body_size');
      if (endpoint === '/api/ops/registrations') expect(JSON.parse(body).rows).toHaveLength(4);
      if (endpoint === '/api/ops/status') expect(JSON.parse(body).experiments).toHaveLength(4);
      if (endpoint === '/api/ops/punches') expect(queries.join(' ')).not.toMatch(/select[^;]*headers|select[^;]*,\s*body\b/i);
      if (endpoint === '/api/videos') expect(queries.join(' ')).not.toMatch(/select[^;]*(content_type|signed_url)/i);
      if (endpoint === '/api/ops/jobs') expect(queries.join(' ')).not.toMatch(/select[^;]*payload/i);
    }
  });

  it('uses parameterized SQL for device serial filtering', async () => {
    await fetch(base + '/api/ops/punches?serial=M1', { headers: { 'x-ops-token': 'ops-api-test-token' } });
    expect(queries.some((sql) => sql.includes('device_serial=$1'))).toBe(true);
  });
});
