import { createHmac, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { asInstitute } from '../src/db/tenant.js';
import { reconcileMessageStatusFromEvents } from '../src/messaging/repositories/messageRepository.js';
import { META_WHATSAPP_PROVIDER } from '../src/messaging/webhooks/payloadParser.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const APP_SECRET = 'integration_meta_app_secret_test';
const VERIFY_TOKEN = 'integration_meta_verify_token_test';

const pool = new pg.Pool({
  connectionString: getTestDatabaseUrl(),
});

let api: Server;
let base = '';
let phoneA = '';
let phoneB = '';
let inactivePhoneA = '';

const oldSecret = process.env.META_APP_SECRET;
const oldVerify = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;

function signMeta(raw: string, secret = APP_SECRET): string {
  return 'sha256=' + createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex');
}

function postWebhook(raw: string, signature?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (signature !== undefined) {
    headers['X-Hub-Signature-256'] = signature;
  }
  return fetch(`${base}/api/webhooks/whatsapp`, {
    method: 'POST',
    headers,
    body: raw,
  });
}

function makeWebhookEnvelope(
  phoneNumberId: string,
  valueExtras: Record<string, unknown>,
  wabaId = 'waba_integration',
): string {
  return JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: wabaId,
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '15550109999',
                phone_number_id: phoneNumberId,
              },
              ...valueExtras,
            },
          },
        ],
      },
    ],
  });
}

beforeAll(async () => {
  process.env.META_APP_SECRET = APP_SECRET;
  process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = VERIFY_TOKEN;

  phoneA = `pn_a_${randomUUID().slice(0, 10)}`;
  phoneB = `pn_b_${randomUUID().slice(0, 10)}`;
  inactivePhoneA = `pn_inact_${randomUUID().slice(0, 10)}`;

  await asInstitute(pool, A, async (c) => {
    await c.query(
      `INSERT INTO public.whatsapp_accounts (institute_id, waba_id, phone_number_id, is_active)
       VALUES ($1, 'waba_a', $2, true), ($1, 'waba_a', $3, false)`,
      [A, phoneA, inactivePhoneA],
    );
    await c.query('commit');
  });

  await asInstitute(pool, B, async (c) => {
    await c.query(
      `INSERT INTO public.whatsapp_accounts (institute_id, waba_id, phone_number_id, is_active)
       VALUES ($1, 'waba_b', $2, true)`,
      [B, phoneB],
    );
    await c.query('commit');
  });

  api = createApp(pool).listen(0, '127.0.0.1');
  await new Promise<void>((r) => api.once('listening', r));
  base = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => api.close(r));
  await pool.end();
  if (oldSecret === undefined) delete process.env.META_APP_SECRET;
  else process.env.META_APP_SECRET = oldSecret;
  if (oldVerify === undefined) delete process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  else process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = oldVerify;
});

describe('Meta WhatsApp webhook integration (Express + PostgreSQL RLS)', () => {
  it('completes GET verification handshake over Express and rejects invalid tokens', async () => {
    const ok = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=challenge_987`,
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toContain('text/plain');
    expect(await ok.text()).toBe('challenge_987');

    const bad = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge_987`,
    );
    expect(bad.status).toBe(403);
    expect(await bad.text()).not.toContain(VERIFY_TOKEN);
  });

  it('rejects unsigned, mis-signed, and tampered POST payloads with 401', async () => {
    const raw = makeWebhookEnvelope(phoneA, {
      messages: [
        {
          from: '919876543210',
          id: `wamid.bad.${randomUUID()}`,
          timestamp: '1700001000',
          type: 'text',
          text: { body: 'Should not persist' },
        },
      ],
    });

    expect((await postWebhook(raw)).status).toBe(401);
    expect((await postWebhook(raw, signMeta(raw, 'wrong_secret'))).status).toBe(401);
    expect((await postWebhook(raw.replace('Should not persist', 'Tampered'), signMeta(raw))).status).toBe(401);
  });

  it('persists incoming messages idempotently and isolates Institute A from Institute B', async () => {
    const msgIdA = `wamid.in.a.${randomUUID()}`;
    const raw = makeWebhookEnvelope(phoneA, {
      contacts: [{ wa_id: '919876543210', profile: { name: 'Riya Sharma' } }],
      messages: [
        {
          from: '919876543210',
          id: msgIdA,
          timestamp: '1700002000',
          type: 'text',
          text: { body: 'Please share fee structure' },
        },
      ],
    });

    const sig = signMeta(raw);
    const first = await postWebhook(raw, sig);
    const second = await postWebhook(raw, sig);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(await first.json()).toMatchObject({ status: 'ok', processed: 1, duplicates: 0 });
    expect(await second.json()).toMatchObject({ status: 'ok', processed: 0, duplicates: 1 });

    // Visible to Institute A
    const rowsA = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        `SELECT sender_wa_id, sender_name, message_type, text_body
           FROM public.inbound_messages
          WHERE provider_message_id = $1`,
        [msgIdA],
      );
      return r.rows;
    });
    expect(rowsA).toEqual([
      {
        sender_wa_id: '919876543210',
        sender_name: 'Riya Sharma',
        message_type: 'text',
        text_body: 'Please share fee structure',
      },
    ]);

    // Invisible to Institute B
    const rowsB = await asInstitute(pool, B, async (c) => {
      const r = await c.query(
        'SELECT id FROM public.inbound_messages WHERE provider_message_id = $1',
        [msgIdA],
      );
      return r.rows;
    });
    expect(rowsB).toHaveLength(0);

    // Missing institute context fails closed (0 rows)
    const noCtx = await pool.query(
      'SELECT id FROM public.inbound_messages WHERE provider_message_id = $1',
      [msgIdA],
    );
    expect(noCtx.rowCount).toBe(0);
  });

  it('tracks full status history and prevents out-of-order regression on messages.current_status', async () => {
    const wamid = `wamid.out.ooo.${randomUUID()}`;

    await asInstitute(pool, A, async (c) => {
      await c.query(
        `INSERT INTO public.messages
           (institute_id, channel, provider, provider_message_id, phone_number_id, recipient, template_name, template_language, current_status)
         VALUES ($1, 'whatsapp', $2, $3, $4, '919876543210', 'hello_world', 'en_US', 'queued')`,
        [A, META_WHATSAPP_PROVIDER, wamid, phoneA],
      );
      await c.query('commit');
    });

    // Out-of-order: `read` arrives BEFORE `delivered` and `sent`
    const readRaw = makeWebhookEnvelope(phoneA, {
      statuses: [{ id: wamid, status: 'read', timestamp: '1700003030' }],
    });
    const deliveredRaw = makeWebhookEnvelope(phoneA, {
      statuses: [{ id: wamid, status: 'delivered', timestamp: '1700003020' }],
    });
    const sentRaw = makeWebhookEnvelope(phoneA, {
      statuses: [{ id: wamid, status: 'sent', timestamp: '1700003010' }],
    });

    expect((await postWebhook(readRaw, signMeta(readRaw))).status).toBe(200);
    expect((await postWebhook(deliveredRaw, signMeta(deliveredRaw))).status).toBe(200);
    expect((await postWebhook(sentRaw, signMeta(sentRaw))).status).toBe(200);

    const state = await asInstitute(pool, A, async (c) => {
      const msg = await c.query(
        'SELECT current_status FROM public.messages WHERE provider_message_id = $1',
        [wamid],
      );
      const history = await c.query(
        `SELECT status FROM public.message_status_events
          WHERE provider_message_id = $1
          ORDER BY provider_timestamp ASC`,
        [wamid],
      );
      return {
        currentStatus: msg.rows[0]?.current_status,
        history: history.rows.map((r: { status: string }) => r.status),
      };
    });

    expect(state.currentStatus).toBe('read');
    expect(state.history).toEqual(['sent', 'delivered', 'read']);
  });

  it('stores orphan status events and derives current_status upon later correlation without mutating history', async () => {
    const orphanWamid = `wamid.orphan.cb.${randomUUID()}`;

    const raw = makeWebhookEnvelope(phoneB, {
      statuses: [
        { id: orphanWamid, status: 'delivered', timestamp: '1700004020' },
        { id: orphanWamid, status: 'sent', timestamp: '1700004010' },
      ],
    });
    const res = await postWebhook(raw, signMeta(raw));
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: 'ok', processed: 2, duplicates: 0 });

    // Later the outgoing message row is persisted and reconciled under Institute B
    const derived = await asInstitute(pool, B, async (c) => {
      await c.query(
        `INSERT INTO public.messages
           (institute_id, channel, provider, provider_message_id, phone_number_id, recipient, template_name, template_language, current_status)
         VALUES ($1, 'whatsapp', $2, $3, $4, '919876543211', 'hello_world', 'en_US', 'queued')`,
        [B, META_WHATSAPP_PROVIDER, orphanWamid, phoneB],
      );
      const next = await reconcileMessageStatusFromEvents(c, META_WHATSAPP_PROVIDER, orphanWamid);
      await c.query('commit');
      return next;
    });
    expect(derived).toBe('delivered');

    // Institute A must not see Institute B's orphan events
    const leakedToA = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        'SELECT id FROM public.message_status_events WHERE provider_message_id = $1',
        [orphanWamid],
      );
      return r.rowCount;
    });
    expect(leakedToA).toBe(0);
  });

  it('acknowledges unknown or inactive Phone Number ID with 200 and writes zero tenant records', async () => {
    const unknownMsgId = `wamid.unknown.${randomUUID()}`;
    const inactiveMsgId = `wamid.inactive.${randomUUID()}`;

    const unknownRaw = makeWebhookEnvelope('999999999999999', {
      messages: [
        {
          from: '919876543210',
          id: unknownMsgId,
          timestamp: '1700005000',
          type: 'text',
          text: { body: 'Unknown phone' },
        },
      ],
    });

    const inactiveRaw = makeWebhookEnvelope(inactivePhoneA, {
      messages: [
        {
          from: '919876543210',
          id: inactiveMsgId,
          timestamp: '1700005001',
          type: 'text',
          text: { body: 'Inactive phone' },
        },
      ],
    });

    const r1 = await postWebhook(unknownRaw, signMeta(unknownRaw));
    const r2 = await postWebhook(inactiveRaw, signMeta(inactiveRaw));

    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ status: 'ok', processed: 0, ignored: 1 });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ status: 'ok', processed: 0, ignored: 1 });

    const countA = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        'SELECT id FROM public.inbound_messages WHERE provider_message_id = ANY($1::text[])',
        [[unknownMsgId, inactiveMsgId]],
      );
      return r.rowCount;
    });
    expect(countA).toBe(0);
  });
});
