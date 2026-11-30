import { randomUUID } from 'node:crypto';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import express from 'express';
import type { Router } from 'express';
import type pg from 'pg';

function config() {
  const endpoint = process.env.S3_ENDPOINT;
  const bucket = process.env.S3_BUCKET;
  const region = process.env.S3_REGION ?? process.env.AWS_REGION ?? 'ap-southeast-2';
  const access = process.env.S3_ACCESS_KEY_ID;
  const secret = process.env.S3_SECRET_ACCESS_KEY;
  if (!bucket) throw new Error('object storage is not configured');
  const credentials = access && secret ? { accessKeyId: access, secretAccessKey: secret } : undefined;
  const client = new S3Client({
    region,
    ...(endpoint ? { endpoint, forcePathStyle: true } : {}),
    ...(credentials ? { credentials } : {}),
  });
  return { bucket, client };
}

function signedUrl(key: string, expires: number): Promise<string> {
  const c = config();
  return getSignedUrl(c.client, new GetObjectCommand({ Bucket: c.bucket, Key: key }), { expiresIn: expires });
}

export function videoRoutes(pool: pg.Pool): Router {
  const r = express.Router();
  const requireOps = (req: express.Request, res: express.Response): boolean => {
    const token = process.env.OPS_TOKEN;
    if (!token || req.header('x-ops-token') !== token) {
      res.status(401).json({ error: 'valid x-ops-token required' });
      return false;
    }
    return true;
  };
  r.post('/api/videos', (req, res, next) => requireOps(req, res) ? next() : undefined,
    express.raw({ type: () => true, limit: '50mb', inflate: false }), async (req, res) => {
    let c: pg.PoolClient | undefined;
    try {
      const mime = req.header('content-type') ?? '';
      if (!mime.startsWith('video/')) { res.status(415).json({ error: 'content-type must be video/*' }); return; }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!body.length) { res.status(400).json({ error: 'video body is required' }); return; }
      const max = Number(process.env.STORAGE_LIMIT_BYTES ?? 524288000);
      c = await pool.connect();
      await c.query('begin');
      await c.query('select pg_advisory_xact_lock(804211)');
      const usage = await c.query('select used_bytes from storage_usage where id = 1 for update');
      const used = Number(usage.rows[0]?.used_bytes ?? 0);
      if (used + body.length > max) {
        await c.query('rollback'); c.release(); c = undefined;
        res.status(413).json({ error: 'storage limit reached', usedBytes: used, limitBytes: max }); return;
      }
      const key = `videos/${randomUUID()}`;
      const cfg = config();
      await cfg.client.send(new PutObjectCommand({ Bucket: cfg.bucket, Key: key, Body: body, ContentType: mime }));
      const saved = await c.query('insert into video_objects (object_key, size_bytes, content_type) values ($1,$2,$3) returning id', [key, body.length, mime]);
      await c.query('update storage_usage set used_bytes = used_bytes + $1 where id = 1', [body.length]);
      await c.query('commit');
      c.release(); c = undefined;
      res.status(201).json({ id: saved.rows[0]?.id, key, sizeBytes: body.length, playUrl: await signedUrl(key, 300), expiresInSeconds: 300 });
    } catch (e) {
      await c?.query('rollback').catch(() => undefined);
      c?.release();
      res.status(500).json({ error: (e as Error).message });
    }
  });
  r.get('/api/videos/:id/play', (req, res, next) => requireOps(req, res) ? next() : undefined, async (req, res) => {
    const result = await pool.query('select object_key from video_objects where id = $1', [req.params.id]).catch(() => ({ rows: [] }));
    if (!result.rows[0]) { res.status(404).json({ error: 'video not found' }); return; }
    try { res.json({ url: await signedUrl(String(result.rows[0].object_key), 300), expiresInSeconds: 300 }); }
    catch (e) { res.status(503).json({ error: (e as Error).message }); }
  });
  return r;
}
