import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

const pool = new pg.Pool({
  connectionString: getTestDatabaseUrl(),
});
let api: Server;
let s3: Server;
let base = '';
let s3Base = '';
const objects = new Map<string, Buffer>();
let rejectPutAttempts = 0;
const oldEnv = {
  endpoint: process.env.S3_ENDPOINT,
  bucket: process.env.S3_BUCKET,
  region: process.env.S3_REGION,
  access: process.env.S3_ACCESS_KEY_ID,
  secret: process.env.S3_SECRET_ACCESS_KEY,
  ops: process.env.OPS_TOKEN,
  limit: process.env.STORAGE_LIMIT_BYTES,
};
const token = 'storage-test-ops-token';
const validMp4 = new Uint8Array([0, 0, 0, 12, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

beforeAll(async () => {
  s3 = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (req.method === 'PUT') {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
      req.on('end', () => {
        if (rejectPutAttempts > 0) {
          rejectPutAttempts--;
          res.writeHead(503).end('temporarily unavailable');
          return;
        }
        objects.set(path, Buffer.concat(chunks));
        res.writeHead(200).end();
      });
      return;
    }
    if (req.method === 'GET') {
      const query = new URL(req.url ?? '/', 'http://localhost').searchParams;
      const date = query.get('X-Amz-Date') ?? '';
      const expires = Number(query.get('X-Amz-Expires') ?? 0);
      const issued = Date.parse(`${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${date.slice(9, 11)}:${date.slice(11, 13)}:${date.slice(13, 15)}Z`);
      if (!issued || Date.now() > issued + expires * 1000) {
        res.writeHead(403).end('expired');
        return;
      }
      const value = objects.get(path);
      if (!value) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'video/mp4' }).end(value);
      return;
    }
    res.writeHead(405).end();
  });
  await new Promise<void>((resolve) => s3.listen(0, '127.0.0.1', resolve));
  s3Base = `http://127.0.0.1:${(s3.address() as AddressInfo).port}`;
  process.env.S3_ENDPOINT = s3Base;
  process.env.S3_BUCKET = 'crm-videos';
  process.env.S3_REGION = 'ap-southeast-2';
  process.env.S3_ACCESS_KEY_ID = 'test-access';
  process.env.S3_SECRET_ACCESS_KEY = 'test-secret';
  process.env.OPS_TOKEN = token;
  api = createServer(createApp(pool));
  await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => api.close(() => resolve()));
  await new Promise<void>((resolve) => s3.close(() => resolve()));
  await pool.end();
  for (const [name, value] of Object.entries(oldEnv)) {
    const key = { endpoint: 'S3_ENDPOINT', bucket: 'S3_BUCKET', region: 'S3_REGION', access: 'S3_ACCESS_KEY_ID', secret: 'S3_SECRET_ACCESS_KEY', ops: 'OPS_TOKEN', limit: 'STORAGE_LIMIT_BYTES' }[name as keyof typeof oldEnv];
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});

async function usedBytes() {
  const result = await pool.query(
    `select greatest((select used_bytes from storage_usage where id=1),
      (select coalesce(sum(size_bytes),0) from video_objects)) as used_bytes`,
  );
  return Number(result.rows[0]?.used_bytes ?? 0);
}

describe('video storage experiment', () => {
  it('mints a temporary upload POST with signed type and byte-range policy', async () => {
    const startingUsage = await usedBytes();
    let reservationId: string | undefined;
    process.env.STORAGE_LIMIT_BYTES = String(startingUsage + validMp4.byteLength);
    try {
      const response = await fetch(`${base}/api/videos/upload-link`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-ops-token': token },
        body: JSON.stringify({ contentType: 'video/mp4', sizeBytes: validMp4.byteLength }),
      });
      expect(response.status).toBe(201);
      const link = await response.json() as { uploadId: string; uploadUrl: string; formFields: Record<string, string>; expiresInSeconds: number };
      reservationId = link.uploadId;
      expect(link.expiresInSeconds).toBe(600);
      expect(new URL(link.uploadUrl).origin).toBe(s3Base);
      const policyValue = link.formFields.policy ?? link.formFields.Policy ?? '';
      const policy = JSON.parse(Buffer.from(policyValue, 'base64').toString('utf8')) as { conditions: unknown[] };
      expect(policy.conditions).toContainEqual(['content-length-range', 1, validMp4.byteLength]);
      expect(policy.conditions).toContainEqual(['eq', '$Content-Type', 'video/mp4']);
      expect(await usedBytes()).toBe(startingUsage + validMp4.byteLength);

      const invalidType = await fetch(`${base}/api/videos/upload-link`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': token },
        body: JSON.stringify({ contentType: 'text/plain', sizeBytes: validMp4.byteLength }),
      });
      expect(invalidType.status).toBe(415);
      const tooLarge = await fetch(`${base}/api/videos/upload-link`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-ops-token': token },
        body: JSON.stringify({ contentType: 'video/mp4', sizeBytes: 50 * 1024 * 1024 + 1 }),
      });
      expect(tooLarge.status).toBe(413);
    } finally {
      if (reservationId) await pool.query('delete from pending_video_uploads where id=$1', [reservationId]);
      await pool.query('update storage_usage set used_bytes=$1 where id=1', [startingUsage]);
      if (oldEnv.limit === undefined) delete process.env.STORAGE_LIMIT_BYTES; else process.env.STORAGE_LIMIT_BYTES = oldEnv.limit;
    }
  });

  it('rejects upload and playback-link minting without the ops token', async () => {
    const upload = await fetch(`${base}/api/videos`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: new Uint8Array([1]) });
    expect(upload.status).toBe(401);
    const play = await fetch(`${base}/api/videos/not-a-real-id/play`);
    expect(play.status).toBe(401);
  });

  it('rejects a declared video MIME type when the file signature does not match', async () => {
    const response = await fetch(`${base}/api/videos`, {
      method: 'POST', headers: { 'content-type': 'video/mp4', 'x-ops-token': token }, body: new Uint8Array([1, 2, 3, 4]),
    });
    expect(response.status).toBe(415);
  });

  it('uploads within quota, rejects the next upload, and serves an expiring signed link', async () => {
    const startingUsage = await usedBytes();
    const body = validMp4;
    process.env.STORAGE_LIMIT_BYTES = String(startingUsage + body.byteLength);
    try {
      const response = await fetch(`${base}/api/videos`, {
        method: 'POST', headers: { 'content-type': 'video/mp4', 'x-ops-token': token }, body,
      });
      expect(response.status).toBe(201);
      const saved = await response.json() as { id: string; key: string; playUrl: string; expiresInSeconds: number };
      expect(saved.expiresInSeconds).toBe(300);
      const direct = new URL(saved.playUrl);
      expect(direct.searchParams.get('X-Amz-Expires')).toBe('300');
      expect(direct.searchParams.get('X-Amz-Signature')).toMatch(/^[a-f0-9]{64}$/);

      const denied = await fetch(`${base}/api/videos`, {
        method: 'POST', headers: { 'content-type': 'video/mp4', 'x-ops-token': token }, body,
      });
      expect(denied.status).toBe(413);
      expect(await usedBytes()).toBe(startingUsage + body.byteLength);

      const minted = await fetch(`${base}/api/videos/${saved.id}/play`, { headers: { 'x-ops-token': token } });
      expect(minted.status).toBe(200);
      const play = await minted.json() as { url: string; expiresInSeconds: number };
      expect(play.expiresInSeconds).toBe(300);
      const played = await fetch(play.url);
      expect(played.status).toBe(200);
      expect(Buffer.from(await played.arrayBuffer())).toEqual(Buffer.from(body));

      const expired = new URL(play.url);
      const old = new Date(Date.now() - 10 * 60_000).toISOString().replace(/[:-]|\.\d{3}/g, '');
      expired.searchParams.set('X-Amz-Date', old);
      expect((await fetch(expired)).status).toBe(403);
    } finally {
      await pool.query('update storage_usage set used_bytes=$1 where id=1', [startingUsage]);
      if (oldEnv.limit === undefined) delete process.env.STORAGE_LIMIT_BYTES; else process.env.STORAGE_LIMIT_BYTES = oldEnv.limit;
    }
  });

  it('does not count an object when storage rejects the upload', async () => {
    const startingUsage = await usedBytes();
    process.env.STORAGE_LIMIT_BYTES = String(startingUsage + validMp4.byteLength);
    rejectPutAttempts = 10;
    try {
      const response = await fetch(`${base}/api/videos`, {
        method: 'POST', headers: { 'content-type': 'video/mp4', 'x-ops-token': token }, body: validMp4,
      });
      expect(response.status).toBe(500);
      expect(await usedBytes()).toBe(startingUsage);
    } finally {
      rejectPutAttempts = 0;
      if (oldEnv.limit === undefined) delete process.env.STORAGE_LIMIT_BYTES; else process.env.STORAGE_LIMIT_BYTES = oldEnv.limit;
    }
  });
});
