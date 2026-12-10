import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { createPresignedPost } from '@aws-sdk/s3-presigned-post';
import express from 'express';
import type { Router } from 'express';
import type pg from 'pg';
import { requireOps } from './auth/middleware.js';
import { scanForVirus } from './virusScan.js';

const MAX_VIDEO_BYTES = 50 * 1024 * 1024;
const ALLOWED_VIDEO_TYPES = new Set(['video/mp4', 'video/webm']);
const uploadLimit = () => Number(process.env.MAX_UPLOAD_BYTES ?? MAX_VIDEO_BYTES);

function matchesContentType(body: Uint8Array, mime: string): boolean {
  if (mime === 'video/mp4') return body.byteLength >= 12 && Buffer.from(body).subarray(4, 8).toString('ascii') === 'ftyp';
  if (mime === 'video/webm') return body.byteLength >= 4 && Buffer.from(body).subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
  return false;
}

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
  r.post('/api/videos/upload-link', (req, res, next) => requireOps(req, res) ? next() : undefined,
    express.json({ limit: '8kb' }), async (req, res) => {
      const { contentType, sizeBytes } = (req.body ?? {}) as { contentType?: unknown; sizeBytes?: unknown };
      if (typeof contentType !== 'string' || !ALLOWED_VIDEO_TYPES.has(contentType)) {
        res.status(415).json({ error: 'contentType must be video/mp4 or video/webm' }); return;
      }
      if (!Number.isSafeInteger(sizeBytes) || Number(sizeBytes) <= 0 || Number(sizeBytes) > uploadLimit()) {
        res.status(413).json({ error: 'sizeBytes must be positive and within the file size limit', maxBytes: uploadLimit() }); return;
      }
      const id = randomUUID();
      const key = `videos/${id}`;
      const client = await pool.connect();
      try {
        await client.query('begin');
        await client.query('select pg_advisory_xact_lock(804211)');
        await client.query(
          `update storage_usage set used_bytes =
             (select coalesce(sum(size_bytes),0) from video_objects) +
             (select coalesce(sum(size_bytes),0) from pending_video_uploads where expires_at > now())
           where id=1`,
        );
        const used = Number((await client.query('select used_bytes from storage_usage where id=1 for update')).rows[0]?.used_bytes ?? 0);
        const quota = Number(process.env.STORAGE_LIMIT_BYTES ?? 524288000);
        if (used + Number(sizeBytes) > quota) {
          await client.query('rollback');
          res.status(413).json({ error: 'storage limit reached', usedBytes: used, limitBytes: quota }); return;
        }
        await client.query(
          `insert into pending_video_uploads (id, object_key, size_bytes, content_type, expires_at)
           values ($1,$2,$3,$4,now()+interval '10 minutes')`, [id, key, sizeBytes, contentType],
        );
        await client.query('update storage_usage set used_bytes=used_bytes+$1 where id=1', [sizeBytes]);
        await client.query('commit');
        const cfg = config();
        const post = await createPresignedPost(cfg.client, {
          Bucket: cfg.bucket,
          Key: key,
          Expires: 600,
          Conditions: [
            ['content-length-range', 1, Number(sizeBytes)],
            ['eq', '$Content-Type', contentType],
          ],
          Fields: { 'Content-Type': contentType },
        });
        res.status(201).json({ uploadId: id, uploadUrl: post.url, formFields: post.fields, expiresInSeconds: 600 });
      } catch (error) {
        await client.query('rollback').catch(() => undefined);
        res.status(503).json({ error: (error as Error).message });
      } finally { client.release(); }
    });

  r.post('/api/videos/:id/complete', (req, res, next) => requireOps(req, res) ? next() : undefined, async (req, res) => {
    const client = await pool.connect();
    let objectKey = '';
    try {
      await client.query('begin');
      const pending = await client.query(
        `select object_key, size_bytes, content_type from pending_video_uploads
         where id=$1 and expires_at > now() for update`, [req.params.id],
      );
      if (!pending.rowCount) { await client.query('rollback'); res.status(404).json({ error: 'upload reservation is missing or expired' }); return; }
      const upload = pending.rows[0] as { object_key: string; size_bytes: string; content_type: string };
      objectKey = upload.object_key;
      const cfg = config();
      const head = await cfg.client.send(new HeadObjectCommand({ Bucket: cfg.bucket, Key: objectKey }));
      if (Number(head.ContentLength) !== Number(upload.size_bytes) || head.ContentType !== upload.content_type) {
        throw new Error('uploaded file size or type does not match its reservation');
      }
      const downloaded = await cfg.client.send(new GetObjectCommand({ Bucket: cfg.bucket, Key: objectKey }));
      if (!downloaded.Body) throw new Error('uploaded file could not be read for scanning');
      const body = Buffer.from(await downloaded.Body.transformToByteArray());
      if (!matchesContentType(body, upload.content_type)) throw new Error('file signature does not match its declared video type');
      await scanForVirus(body);
      const saved = await client.query(
        `insert into video_objects (object_key, size_bytes, content_type) values ($1,$2,$3) returning id`,
        [objectKey, body.length, upload.content_type],
      );
      await client.query('delete from pending_video_uploads where id=$1', [req.params.id]);
      await client.query('commit');
      res.status(201).json({ id: saved.rows[0]?.id, sizeBytes: body.length, playUrl: await signedUrl(objectKey, 300), expiresInSeconds: 300 });
    } catch (error) {
      await client.query('rollback').catch(() => undefined);
      if (objectKey) await config().client.send(new DeleteObjectCommand({ Bucket: config().bucket, Key: objectKey })).catch(() => undefined);
      res.status(422).json({ error: (error as Error).message });
    } finally { client.release(); }
  });

  r.post('/api/videos', (req, res, next) => requireOps(req, res) ? next() : undefined,
    express.raw({ type: () => true, limit: uploadLimit(), inflate: false }), async (req, res) => {
    let c: pg.PoolClient | undefined;
    try {
      const mime = req.header('content-type') ?? '';
      if (!ALLOWED_VIDEO_TYPES.has(mime)) { res.status(415).json({ error: 'content-type must be video/mp4 or video/webm' }); return; }
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      if (!body.length) { res.status(400).json({ error: 'video body is required' }); return; }
      if (!matchesContentType(body, mime)) { res.status(415).json({ error: 'file signature does not match declared video type' }); return; }
      await scanForVirus(body);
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

export async function releaseExpiredVideoUploads(pool: pg.Pool): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock(804211)');
    const expired = await client.query(
      'select id, object_key from pending_video_uploads where expires_at <= now() for update',
    );
    if (expired.rowCount) {
      const cfg = config();
      for (const row of expired.rows as Array<{ id: string; object_key: string }>) {
        await cfg.client.send(new DeleteObjectCommand({ Bucket: cfg.bucket, Key: row.object_key }));
        await client.query('delete from pending_video_uploads where id=$1', [row.id]);
      }
    }
    await client.query(
      `update storage_usage set used_bytes =
       (select coalesce(sum(size_bytes),0) from video_objects) +
       (select coalesce(sum(size_bytes),0) from pending_video_uploads where expires_at > now()) where id=1`,
    );
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => undefined);
    throw error;
  } finally { client.release(); }
}
