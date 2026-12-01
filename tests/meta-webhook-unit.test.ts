import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  canTransitionStatus,
  deriveStatusFromEvents,
  resolveNextStatus,
} from '../src/messaging/statusMachine.js';
import {
  META_WHATSAPP_PROVIDER,
  parseMetaWebhookPayload,
} from '../src/messaging/webhooks/payloadParser.js';
import {
  verifyMetaVerifyToken,
  verifyMetaWebhookSignature,
} from '../src/messaging/webhooks/signature.js';
import { metaWebhookRoutes } from '../src/messaging/webhooks/metaWebhook.js';

const APP_SECRET = 'unit_test_meta_app_secret_xyz';
const VERIFY_TOKEN = 'unit_test_verify_token_abc';

function signMeta(raw: string, secret = APP_SECRET): string {
  return 'sha256=' + createHmac('sha256', secret).update(Buffer.from(raw, 'utf8')).digest('hex');
}

describe('Meta webhook signature & verify token unit tests', () => {
  it('accepts valid verify token and rejects invalid or empty tokens', () => {
    expect(verifyMetaVerifyToken(VERIFY_TOKEN, VERIFY_TOKEN)).toBe(true);
    expect(verifyMetaVerifyToken('wrong', VERIFY_TOKEN)).toBe(false);
    expect(verifyMetaVerifyToken(undefined, VERIFY_TOKEN)).toBe(false);
    expect(verifyMetaVerifyToken(VERIFY_TOKEN, '')).toBe(false);
  });

  it('accepts valid X-Hub-Signature-256 and rejects missing, invalid, malformed, or tampered bodies', () => {
    const raw = Buffer.from('{"object":"whatsapp_business_account","entry":[]}', 'utf8');
    const validSig = signMeta(raw.toString('utf8'));

    expect(verifyMetaWebhookSignature(raw, validSig, APP_SECRET)).toBe(true);
    expect(verifyMetaWebhookSignature(raw, undefined, APP_SECRET)).toBe(false);
    expect(verifyMetaWebhookSignature(raw, signMeta(raw.toString('utf8'), 'wrong-secret'), APP_SECRET)).toBe(false);
    // Modified raw body
    const tampered = Buffer.from('{"object":"whatsapp_business_account","entry":[1]}', 'utf8');
    expect(verifyMetaWebhookSignature(tampered, validSig, APP_SECRET)).toBe(false);
    // Unsupported signature formats
    expect(verifyMetaWebhookSignature(raw, validSig.replace('sha256=', ''), APP_SECRET)).toBe(false);
    expect(verifyMetaWebhookSignature(raw, 'sha1=' + validSig.slice(7), APP_SECRET)).toBe(false);
    expect(verifyMetaWebhookSignature(raw, 'sha256=not-hex-at-all', APP_SECRET)).toBe(false);
    expect(verifyMetaWebhookSignature(raw, 'sha256=abcd', APP_SECRET)).toBe(false);
    // Missing app secret fails closed
    expect(verifyMetaWebhookSignature(raw, validSig, '')).toBe(false);
  });
});

describe('Meta webhook GET verification & malformed JSON over router (no DB)', () => {
  let server: Server;
  let base = '';

  beforeAll(async () => {
    const app = express();
    const fakePool = {} as pg.Pool;
    app.use(
      metaWebhookRoutes(fakePool, {
        getVerifyToken: () => VERIFY_TOKEN,
        getAppSecret: () => APP_SECRET,
        resolveInstitute: async () => null,
        logWarn: () => undefined,
        logError: () => undefined,
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('returns HTTP 200 text/plain hub.challenge on valid GET verification', async () => {
    const res = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=1158201444`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(await res.text()).toBe('1158201444');
  });

  it('returns HTTP 403 on invalid verify token and never leaks expected token', async () => {
    const res = await fetch(
      `${base}/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=bad_token&hub.challenge=12345`,
    );
    expect(res.status).toBe(403);
    const body = await res.text();
    expect(body).not.toContain(VERIFY_TOKEN);
  });

  it.each([
    'hub.verify_token=' + VERIFY_TOKEN + '&hub.challenge=123',
    'hub.mode=subscribe&hub.challenge=123',
    'hub.mode=subscribe&hub.verify_token=' + VERIFY_TOKEN,
    'hub.mode=unsubscribe&hub.verify_token=' + VERIFY_TOKEN + '&hub.challenge=123',
    '',
  ])('returns HTTP 403 when query fields are missing or mode is wrong (%s)', async (qs) => {
    const res = await fetch(`${base}/api/webhooks/whatsapp?${qs}`);
    expect(res.status).toBe(403);
  });

  it('rejects malformed JSON with HTTP 400 after signature succeeds', async () => {
    const badJson = '{"object": "whatsapp_business_account",';
    const res = await fetch(`${base}/api/webhooks/whatsapp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Hub-Signature-256': signMeta(badJson),
      },
      body: badJson,
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid JSON' });
  });
});

describe('Meta webhook payload parser', () => {
  it('parses text, interactive button/list replies, legacy button, unknown types, and batched statuses', () => {
    const payload = {
      object: 'whatsapp_business_account',
      entry: [
        {
          id: 'waba_001',
          changes: [
            {
              field: 'messages',
              value: {
                messaging_product: 'whatsapp',
                metadata: {
                  display_phone_number: '15550100001',
                  phone_number_id: '106540352242922',
                },
                contacts: [{ wa_id: '919876543210', profile: { name: 'Asha Patel' } }],
                messages: [
                  {
                    from: '919876543210',
                    id: 'wamid.text.1',
                    timestamp: '1700000001',
                    type: 'text',
                    text: { body: 'Interested in Data Science' },
                    context: { id: 'wamid.outbound.0' },
                  },
                  {
                    from: '919876543210',
                    id: 'wamid.btn.2',
                    timestamp: '1700000002',
                    type: 'interactive',
                    interactive: {
                      type: 'button_reply',
                      button_reply: { id: 'btn_yes', title: 'Yes, call me' },
                    },
                  },
                  {
                    from: '919876543210',
                    id: 'wamid.list.3',
                    timestamp: '1700000003',
                    type: 'interactive',
                    interactive: {
                      type: 'list_reply',
                      list_reply: { id: 'course_ml', title: 'Machine Learning' },
                    },
                  },
                  {
                    from: '919876543210',
                    id: 'wamid.legacy.4',
                    timestamp: '1700000004',
                    type: 'button',
                    button: { payload: 'CONFIRM_VISIT', text: 'Confirm Visit' },
                  },
                  {
                    from: '919876543210',
                    id: 'wamid.sticker.5',
                    timestamp: '1700000005',
                    type: 'sticker',
                    sticker: { id: 'stk_1' },
                  },
                ],
                statuses: [
                  { id: 'wamid.out.1', status: 'sent', timestamp: '1700000010' },
                  { id: 'wamid.out.1', status: 'delivered', timestamp: '1700000020' },
                  { id: 'wamid.out.1', status: 'read', timestamp: '1700000030' },
                  {
                    id: 'wamid.out.2',
                    status: 'failed',
                    timestamp: '1700000040',
                    errors: [
                      {
                        code: 131026,
                        title: 'Message undeliverable',
                        message: 'Message undeliverable',
                        error_data: { details: 'Recipient phone number is not on WhatsApp' },
                      },
                    ],
                  },
                ],
              },
            },
            {
              field: 'account_alerts',
              value: { alert: 'ignored' },
            },
          ],
        },
      ],
    };

    const parsed = parseMetaWebhookPayload(payload);
    expect(parsed.ignoredCount).toBe(1);
    expect(parsed.inboundMessages).toHaveLength(5);
    expect(parsed.statusEvents).toHaveLength(4);

    expect(parsed.inboundMessages[0]).toMatchObject({
      provider: META_WHATSAPP_PROVIDER,
      wabaId: 'waba_001',
      phoneNumberId: '106540352242922',
      providerMessageId: 'wamid.text.1',
      senderWaId: '919876543210',
      senderName: 'Asha Patel',
      messageType: 'text',
      textBody: 'Interested in Data Science',
      replyToProviderMessageId: 'wamid.outbound.0',
    });

    expect(parsed.inboundMessages[1]).toMatchObject({
      messageType: 'interactive',
      interactiveType: 'button_reply',
      interactiveId: 'btn_yes',
      textBody: 'Yes, call me',
    });

    expect(parsed.inboundMessages[2]).toMatchObject({
      messageType: 'interactive',
      interactiveType: 'list_reply',
      interactiveId: 'course_ml',
      textBody: 'Machine Learning',
    });

    expect(parsed.inboundMessages[3]).toMatchObject({
      messageType: 'button',
      interactiveType: 'button',
      interactiveId: 'CONFIRM_VISIT',
      textBody: 'Confirm Visit',
    });

    expect(parsed.inboundMessages[4]).toMatchObject({
      messageType: 'sticker',
      textBody: null,
      interactiveType: null,
      interactiveId: null,
    });

    expect(parsed.statusEvents.map((s) => s.status)).toEqual([
      'sent',
      'delivered',
      'read',
      'failed',
    ]);
    expect(parsed.statusEvents[0]?.dedupeKey).toBe(
      `${META_WHATSAPP_PROVIDER}:wamid.out.1:sent:1700000010`,
    );
    expect(parsed.statusEvents[3]).toMatchObject({
      status: 'failed',
      errorCode: '131026',
      errorTitle: 'Message undeliverable',
      errorMessage: 'Recipient phone number is not on WhatsApp',
    });
  });

  it('produces identical dedupe keys for duplicate status notifications', () => {
    const make = () =>
      parseMetaWebhookPayload({
        object: 'whatsapp_business_account',
        entry: [
          {
            id: 'waba_1',
            changes: [
              {
                field: 'messages',
                value: {
                  metadata: { phone_number_id: '106540352242922' },
                  statuses: [{ id: 'wamid.dup.1', status: 'delivered', timestamp: '1700000100' }],
                },
              },
            ],
          },
        ],
      });

    expect(make().statusEvents[0]?.dedupeKey).toBe(make().statusEvents[0]?.dedupeKey);
  });
});

describe('Message status state machine', () => {
  it('allows forward progression and pre-read failure, and blocks regressions', () => {
    expect(canTransitionStatus('queued', 'sent')).toBe(true);
    expect(canTransitionStatus('sent', 'delivered')).toBe(true);
    expect(canTransitionStatus('delivered', 'read')).toBe(true);
    expect(canTransitionStatus('queued', 'failed')).toBe(true);
    expect(canTransitionStatus('sent', 'failed')).toBe(true);
    expect(canTransitionStatus('delivered', 'failed')).toBe(true);

    // Late callbacks must never regress successful milestones
    expect(resolveNextStatus('read', 'delivered')).toBe('read');
    expect(resolveNextStatus('read', 'sent')).toBe('read');
    expect(resolveNextStatus('delivered', 'sent')).toBe('delivered');
    // Failed is not a rank above read
    expect(resolveNextStatus('read', 'failed')).toBe('read');
    // Late sent does not overwrite failed
    expect(resolveNextStatus('failed', 'sent')).toBe('failed');
  });

  it('derives current status from out-of-order historical events', () => {
    const derived = deriveStatusFromEvents([
      { status: 'read', providerTimestamp: new Date(1700000030 * 1000) },
      { status: 'sent', providerTimestamp: new Date(1700000010 * 1000) },
      { status: 'delivered', providerTimestamp: new Date(1700000020 * 1000) },
    ]);
    expect(derived).toBe('read');
  });
});
