import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

let server: Server;
let base = '';
const oldOpsToken = process.env.OPS_TOKEN;

beforeAll(async () => {
  server = createServer(createApp({} as pg.Pool));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('failed-jobs operations page', () => {
  it('serves the console without exposing failed-job data', async () => {
    const response = await fetch(`${base}/ops/jobs/failed`);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/html');
    expect(await response.text()).toContain('Failed jobs');
  });

  it('keeps failed-job inspection protected by the ops token', async () => {
    process.env.OPS_TOKEN = 'page-test-ops-token';
    try {
      const response = await fetch(`${base}/api/jobs/failed`);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ error: 'valid x-ops-token required' });
    } finally {
      if (oldOpsToken === undefined) delete process.env.OPS_TOKEN;
      else process.env.OPS_TOKEN = oldOpsToken;
    }
  });
});
