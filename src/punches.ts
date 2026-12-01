import express from 'express';
import type { Request, Response, Router } from 'express';
import type pg from 'pg';
import { processRawPunch } from './attendance.js';
import { logMachineDebug } from './machine-debug.js';
import { isProductionEnv } from './auth/config.js';
import { verifyConstantTimeToken } from './auth/middleware.js';

const SENSITIVE_HEADERS = new Set(['authorization', 'cookie', 'x-device-token', 'x-ops-token']);

function sanitizeHeadersForStorage(headers: Request['headers']): Record<string, string | string[] | undefined> {
  const clean: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!SENSITIVE_HEADERS.has(key.toLowerCase())) {
      clean[key] = value;
    }
  }
  return clean;
}

/**
 * Strips any `token` query parameter before persisting `raw_punches.url` so
 * physical device credentials never land in plaintext database rows.
 */
export function sanitizeUrlForStorage(originalUrl: string): string {
  try {
    const parsed = new URL(originalUrl, 'http://localhost');
    if (parsed.searchParams.has('token')) {
      parsed.searchParams.set('token', '[REDACTED]');
    }
    return parsed.pathname + (parsed.search ? parsed.search : '');
  } catch {
    return originalUrl.replace(/([?&]token=)[^&]*/gi, '$1[REDACTED]');
  }
}

/**
 * Authenticates physical attendance machines via ATTENDANCE_DEVICE_TOKEN
 * (`x-device-token` HTTP header ONLY) using constant-time comparison.
 *
 * Query-string tokens (`?token=`) are intentionally NOT accepted because URLs
 * can leak into ALB, proxy, and server access logs before reaching Express.
 * Fails closed in production when ATTENDANCE_DEVICE_TOKEN is not configured.
 */
function requireDeviceAuth(req: Request, res: Response): boolean {
  const expected = (process.env.ATTENDANCE_DEVICE_TOKEN ?? '').trim();
  if (!expected) {
    if (isProductionEnv()) {
      res.status(503).type('text/plain').send('DEVICE_AUTH_NOT_CONFIGURED');
      return false;
    }
    return true;
  }

  const provided = req.header('x-device-token');
  if (!verifyConstantTimeToken(provided, expected)) {
    res.status(401).type('text/plain').send('UNAUTHORIZED');
    return false;
  }
  return true;
}

// The device's serial number identifies it. ZKTeco/eSSL-style machines send it
// as ?SN=... ; our simulator and other devices may use an x-device-serial header.
function deviceSerial(req: Request): string | null {
  const q = req.query.SN ?? req.query.sn;
  const value = typeof q === 'string' ? q : req.header('x-device-serial');
  const trimmed = value?.trim().slice(0, 100);
  return trimmed ? trimmed : null;
}

export function machineRoutes(pool: pg.Pool): Router {
  const router = express.Router();

  // Handshake: the machine asks "what are my settings?" when it starts up.
  router.get('/iclock/cdata', (req, res) => {
    if (!requireDeviceAuth(req, res)) return;
    const sn = deviceSerial(req) ?? '';
    res
      .type('text/plain')
      .send(
        [
          `GET OPTION FROM: ${sn}`,
          'ATTLOGStamp=None',
          'OPERLOGStamp=9999',
          'ErrorDelay=30',
          'Delay=10',
          'TransTimes=00:00;14:00',
          'TransInterval=1',
          'TransFlag=TransData AttLog',
          'Realtime=1',
          'Encrypt=0',
          '',
        ].join('\n'),
      );
  });

  // The machine also polls "any commands for me?". We have none.
  router.get('/iclock/getrequest', (req, res) => {
    if (!requireDeviceAuth(req, res)) return;
    res.type('text/plain').send('OK');
  });

  // Receiving route. express.raw keeps the exact bytes (inflate: false so even a
  // compressed body is stored as sent). The machine only deletes its own copy of
  // the punches when it gets "OK" back, so we answer OK only after the insert
  // has succeeded, and 500 otherwise so the machine keeps and re-sends them.
  router.post(
    ['/iclock/cdata', '/machine/punches'],
    (req, res, next) => (requireDeviceAuth(req, res) ? next() : undefined),
    express.raw({ type: () => true, limit: '5mb', inflate: false }),
    async (req, res) => {
      const body = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const safeUrl = sanitizeUrlForStorage(req.originalUrl);
      const safeHeaders = sanitizeHeadersForStorage(req.headers);
      logMachineDebug({
        method: req.method,
        url: safeUrl,
        serial: deviceSerial(req),
        headers: safeHeaders,
      }, body);
      try {
        const saved = await pool.query(
          `insert into raw_punches
             (device_serial, method, url, source_ip, headers, body)
           values ($1, $2, $3, $4, $5::jsonb, $6)
           returning id`,
          [
            deviceSerial(req),
            req.method,
            safeUrl,
            req.socket.remoteAddress ?? null,
            JSON.stringify(safeHeaders),
            body,
          ],
        );
        // The raw copy is safe, so the machine gets OK even if turning it into
        // clean punches fails; `npm run machine:reprocess` retries those later.
        try {
          await processRawPunch(pool, (saved.rows[0] as { id: string }).id);
        } catch (e) {
          console.error('punch processing failed (raw is saved):', (e as Error).message);
        }
        res.type('text/plain').send('OK');
      } catch (e) {
        console.error('raw punch insert failed:', (e as Error).message);
        res.status(500).type('text/plain').send('ERROR');
      }
    },
  );

  return router;
}
