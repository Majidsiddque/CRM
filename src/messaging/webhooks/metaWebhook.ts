import express from 'express';
import type { Router } from 'express';
import type pg from 'pg';
import { asInstitute } from '../../db/tenant.js';
import {
  insertInboundMessage,
  recordStatusEvent,
} from '../repositories/messageRepository.js';
import { resolveInstituteByPhoneNumberId } from '../repositories/whatsappAccountRepository.js';
import {
  parseMetaWebhookPayload,
  type ParsedInboundMessage,
  type ParsedStatusEvent,
} from './payloadParser.js';
import { verifyMetaVerifyToken, verifyMetaWebhookSignature } from './signature.js';

export interface MetaWebhookDeps {
  getVerifyToken?: () => string;
  getAppSecret?: () => string;
  resolveInstitute?: (pool: pg.Pool, phoneNumberId: string) => Promise<string | null>;
  logWarn?: (message: string) => void;
  logError?: (message: string) => void;
}

interface PhoneBatch {
  inbound: ParsedInboundMessage[];
  statuses: ParsedStatusEvent[];
}

function queryParam(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Router factory for Meta WhatsApp Cloud API webhooks.
 *
 * IMPORTANT: Must be mounted BEFORE `express.json()` so `POST /api/webhooks/whatsapp`
 * captures the exact raw HTTP body bytes for `X-Hub-Signature-256` verification.
 */
export function metaWebhookRoutes(pool: pg.Pool, deps: MetaWebhookDeps = {}): Router {
  const router = express.Router();
  const getVerifyToken = deps.getVerifyToken ?? (() => process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN ?? '');
  const getAppSecret = deps.getAppSecret ?? (() => process.env.META_APP_SECRET ?? '');
  const resolveInstitute = deps.resolveInstitute ?? resolveInstituteByPhoneNumberId;
  const logWarn = deps.logWarn ?? ((msg: string) => console.warn(msg));
  const logError = deps.logError ?? ((msg: string) => console.error(msg));

  // GET /api/webhooks/whatsapp — Meta webhook subscription handshake.
  router.get('/api/webhooks/whatsapp', (req, res) => {
    const expectedToken = getVerifyToken();
    const mode = queryParam(req.query['hub.mode']);
    const verifyToken = queryParam(req.query['hub.verify_token']);
    const challenge = queryParam(req.query['hub.challenge']);

    if (
      !expectedToken ||
      mode !== 'subscribe' ||
      !challenge ||
      !verifyMetaVerifyToken(verifyToken, expectedToken)
    ) {
      res.status(403).json({ error: 'webhook verification failed' });
      return;
    }

    res.status(200).type('text/plain').send(challenge);
  });

  // POST /api/webhooks/whatsapp — Verified Meta webhook notifications.
  router.post(
    '/api/webhooks/whatsapp',
    express.raw({ type: '*/*', limit: '1mb' }),
    async (req, res) => {
      const appSecret = getAppSecret();
      if (!appSecret) {
        res.status(500).json({ error: 'webhook secret not configured' });
        return;
      }

      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const signature = req.header('x-hub-signature-256');
      if (!verifyMetaWebhookSignature(raw, signature, appSecret)) {
        res.status(401).json({ error: 'invalid signature' });
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString('utf8'));
      } catch {
        res.status(400).json({ error: 'invalid JSON' });
        return;
      }

      const parsed = parseMetaWebhookPayload(payload);
      const batches = new Map<string, PhoneBatch>();

      for (const msg of parsed.inboundMessages) {
        let batch = batches.get(msg.phoneNumberId);
        if (!batch) {
          batch = { inbound: [], statuses: [] };
          batches.set(msg.phoneNumberId, batch);
        }
        batch.inbound.push(msg);
      }

      for (const st of parsed.statusEvents) {
        let batch = batches.get(st.phoneNumberId);
        if (!batch) {
          batch = { inbound: [], statuses: [] };
          batches.set(st.phoneNumberId, batch);
        }
        batch.statuses.push(st);
      }

      let processed = 0;
      let duplicates = 0;
      let ignored = parsed.ignoredCount;

      try {
        for (const [phoneNumberId, batch] of batches.entries()) {
          const instituteId = await resolveInstitute(pool, phoneNumberId);
          if (!instituteId) {
            logWarn(`whatsapp webhook ignored for unknown or inactive phone_number_id=${phoneNumberId}`);
            ignored += batch.inbound.length + batch.statuses.length;
            continue;
          }

          await asInstitute(pool, instituteId, async (c) => {
            for (const msg of batch.inbound) {
              const r = await insertInboundMessage(c, instituteId, msg);
              if (r.inserted) processed += 1;
              else duplicates += 1;
            }
            for (const st of batch.statuses) {
              const r = await recordStatusEvent(c, instituteId, st);
              if (r.inserted) processed += 1;
              else duplicates += 1;
            }
            await c.query('commit');
          });
        }

        res.status(200).json({ status: 'ok', processed, duplicates, ignored });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'unknown error';
        logError(`whatsapp webhook persistence error: ${msg}`);
        res.status(500).json({ error: 'internal error' });
      }
    },
  );

  return router;
}
