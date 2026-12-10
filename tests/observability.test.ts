import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const oldEndpoint = process.env.ERROR_TRACKING_ENDPOINT;
const oldToken = process.env.ERROR_TRACKING_TOKEN;
let api: Server;
let collector: Server;
let base = '';
let received: Record<string, unknown> | undefined;

beforeAll(async () => {
  collector = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    req.on('end', () => { received = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>; res.writeHead(202).end(); });
  });
  await new Promise<void>((resolve) => collector.listen(0, '127.0.0.1', resolve));
  process.env.ERROR_TRACKING_ENDPOINT = `http://127.0.0.1:${(collector.address() as AddressInfo).port}`;
  process.env.ERROR_TRACKING_TOKEN = 'test-error-token';

  const unavailablePool = { query: async () => { throw new Error('synthetic database outage'); } };
  api = createServer(createApp(unavailablePool as never));
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await Promise.all([
    new Promise<void>((resolve) => api.close(() => resolve())),
    new Promise<void>((resolve) => collector.close(() => resolve())),
  ]);
  if (oldEndpoint === undefined) delete process.env.ERROR_TRACKING_ENDPOINT; else process.env.ERROR_TRACKING_ENDPOINT = oldEndpoint;
  if (oldToken === undefined) delete process.env.ERROR_TRACKING_TOKEN; else process.env.ERROR_TRACKING_TOKEN = oldToken;
});

describe('request tracing and external error reporting', () => {
  it('returns a trace code and sends 5xx events with that code to the configured collector', async () => {
    const response = await fetch(`${base}/ready`);
    const traceId = response.headers.get('x-trace-id');
    expect(response.status).toBe(503);
    expect(traceId).toMatch(/^[0-9a-f-]{36}$/i);
    for (let attempt = 0; attempt < 20 && !received; attempt++) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(received).toMatchObject({ service: 'crm-backend', event: 'http.request', trace_id: traceId, status: 503 });
  });
});
