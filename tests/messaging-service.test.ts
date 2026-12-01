import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { asInstitute } from '../src/db/tenant.js';
import {
  createFakeMessagingAdapter,
  FAKE_MESSAGING_PROVIDER,
} from '../src/messaging/adapters/fakeAdapter.js';
import { createWhatsAppCloudAdapter } from '../src/messaging/adapters/whatsappCloudAdapter.js';
import {
  createMessagingService,
  MessagingValidationError,
} from '../src/messaging/messagingService.js';
import { recordStatusEvent } from '../src/messaging/repositories/messageRepository.js';
import type { MessagingAdapter, MessagingChannel } from '../src/messaging/types.js';
import { META_WHATSAPP_PROVIDER } from '../src/messaging/webhooks/payloadParser.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({
  connectionString: getTestDatabaseUrl(),
});

afterAll(async () => {
  await pool.end();
});

describe('Standard Messaging Service (Phase 2C)', () => {
  it('sends a valid WhatsApp message via mocked Meta adapter, keeps status queued, and isolates by institute', async () => {
    const wamid = `wamid.svc.wa.${randomUUID()}`;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ messaging_product: 'whatsapp', messages: [{ id: wamid }] }),
    } as Response);

    const waAdapter = createWhatsAppCloudAdapter({
      env: {
        WHATSAPP_ACCESS_TOKEN: 'EAAG-mock-token',
        WHATSAPP_PHONE_NUMBER_ID: '106540352242922',
        WHATSAPP_GRAPH_API_VERSION: 'v27.0',
      },
      fetchImpl: fetchMock,
    });

    const service = createMessagingService(pool, { adapters: { whatsapp: waAdapter } });
    const res = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '+919876543210',
      template: 'hello_world',
    });

    expect(res).toEqual({
      messageId: expect.any(String),
      channel: 'whatsapp',
      provider: META_WHATSAPP_PROVIDER,
      providerMessageId: wamid,
      status: 'queued',
      accepted: true,
      error: null,
    });

    // Visible under Institute A with status = queued (acceptance != delivery)
    const rowsA = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        'SELECT provider_message_id, current_status, recipient FROM public.messages WHERE id = $1',
        [res.messageId],
      );
      return r.rows;
    });
    expect(rowsA).toEqual([
      { provider_message_id: wamid, current_status: 'queued', recipient: '919876543210' },
    ]);

    // Exactly one `queued` audit event exists; HTTP 200 acceptance does NOT create a false `sent` event
    const eventsA = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        `SELECT status, message_id, provider_message_id
           FROM public.message_status_events
          WHERE message_id = $1 OR provider_message_id = $2
          ORDER BY received_at ASC`,
        [res.messageId, wamid],
      );
      return r.rows;
    });
    expect(eventsA).toEqual([
      { status: 'queued', message_id: res.messageId, provider_message_id: null },
    ]);

    // Invisible under Institute B (both messages and status events)
    const rowsB = await asInstitute(pool, B, async (c) => {
      const r = await c.query('SELECT id FROM public.messages WHERE id = $1', [res.messageId]);
      return r.rows;
    });
    expect(rowsB).toHaveLength(0);

    const eventsB = await asInstitute(pool, B, async (c) => {
      const r = await c.query(
        'SELECT id FROM public.message_status_events WHERE message_id = $1',
        [res.messageId],
      );
      return r.rows;
    });
    expect(eventsB).toHaveLength(0);
  });

  it('supports both fake WhatsApp and fake SMS sends with zero network calls', async () => {
    const fake = createFakeMessagingAdapter({ idPrefix: `fk_${randomUUID().slice(0, 6)}` });
    const service = createMessagingService(pool, {
      adapters: { whatsapp: fake, sms: fake },
    });

    const wa = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'fee_reminder',
      values: { name: 'Asha' },
    });
    const sms = await service.sendMessage({
      instituteId: B,
      channel: 'sms',
      recipient: '919876543211',
      template: 'otp_login',
      values: ['123456'],
    });

    expect(wa).toMatchObject({
      channel: 'whatsapp',
      provider: FAKE_MESSAGING_PROVIDER,
      status: 'queued',
      accepted: true,
      error: null,
    });
    expect(sms).toMatchObject({
      channel: 'sms',
      provider: FAKE_MESSAGING_PROVIDER,
      status: 'queued',
      accepted: true,
      error: null,
    });
    expect(fake.sentRequests).toHaveLength(2);
  });

  it('returns SMS_PROVIDER_NOT_CONFIGURED for default real SMS channel and marks message failed', async () => {
    const service = createMessagingService(pool);
    const res = await service.sendMessage({
      instituteId: A,
      channel: 'sms',
      recipient: '919876543210',
      template: 'fee_reminder',
    });

    expect(res).toMatchObject({
      channel: 'sms',
      provider: 'unconfigured_sms',
      providerMessageId: null,
      status: 'failed',
      accepted: false,
      error: { code: 'SMS_PROVIDER_NOT_CONFIGURED', retryable: false },
    });

    const dbRow = await asInstitute(pool, A, async (c) => {
      const r = await c.query('SELECT current_status FROM public.messages WHERE id = $1', [
        res.messageId,
      ]);
      return r.rows[0];
    });
    expect(dbRow).toEqual({ current_status: 'failed' });

    const auditEvents = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        `SELECT status, error_code FROM public.message_status_events
          WHERE message_id = $1
          ORDER BY received_at ASC`,
        [res.messageId],
      );
      return r.rows;
    });
    expect(auditEvents).toEqual([
      { status: 'queued', error_code: null },
      { status: 'failed', error_code: 'SMS_PROVIDER_NOT_CONFIGURED' },
    ]);
  });

  it('records queued and failed audit events on missing Meta credentials and Meta API failure', async () => {
    // 1. Missing credentials
    const missingCredsAdapter = createWhatsAppCloudAdapter({
      env: { WHATSAPP_ACCESS_TOKEN: '', WHATSAPP_PHONE_NUMBER_ID: '106540352242922' },
      fetchImpl: vi.fn(),
    });
    const svc1 = createMessagingService(pool, { adapters: { whatsapp: missingCredsAdapter } });
    const res1 = await svc1.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });
    expect(res1.status).toBe('failed');
    expect(res1.error?.code).toBe('WHATSAPP_CONFIG_ERROR');

    const events1 = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        `SELECT status, error_code FROM public.message_status_events
          WHERE message_id = $1
          ORDER BY received_at ASC`,
        [res1.messageId],
      );
      return r.rows;
    });
    expect(events1).toEqual([
      { status: 'queued', error_code: null },
      { status: 'failed', error_code: 'WHATSAPP_CONFIG_ERROR' },
    ]);

    // 2. Meta API rejection (HTTP 401 / code 190)
    const errorFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () =>
        JSON.stringify({ error: { code: 190, message: 'Session has expired.' } }),
    } as Response);
    const metaFailAdapter = createWhatsAppCloudAdapter({
      env: {
        WHATSAPP_ACCESS_TOKEN: 'EAAG-expired-token',
        WHATSAPP_PHONE_NUMBER_ID: '106540352242922',
      },
      fetchImpl: errorFetch,
    });
    const svc2 = createMessagingService(pool, { adapters: { whatsapp: metaFailAdapter } });
    const res2 = await svc2.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });
    expect(res2.status).toBe('failed');
    expect(res2.error?.code).toBe('190');

    const events2 = await asInstitute(pool, A, async (c) => {
      const r = await c.query(
        `SELECT status, error_code, error_message FROM public.message_status_events
          WHERE message_id = $1
          ORDER BY received_at ASC`,
        [res2.messageId],
      );
      return r.rows;
    });
    expect(events2).toEqual([
      { status: 'queued', error_code: null, error_message: null },
      { status: 'failed', error_code: '190', error_message: 'Session has expired.' },
    ]);
  });

  it('preserves full end-to-end audit history across queued -> sent -> delivered -> read and webhook failed details', async () => {
    const wamid = `wamid.lifecycle.${randomUUID()}`;
    const fake = createFakeMessagingAdapter({ provider: META_WHATSAPP_PROVIDER });
    fake.setNextProviderMessageId(wamid);
    const service = createMessagingService(pool, { adapters: { whatsapp: fake } });

    const sentMsg = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });
    expect(sentMsg.status).toBe('queued');

    // Simulate verified Meta webhooks: sent, delivered, read, duplicate sent, and a failed event with error details
    await asInstitute(pool, A, async (c) => {
      for (const [status, ts, err] of [
        ['sent', '1700020010', null],
        ['sent', '1700020010', null], // duplicate
        ['delivered', '1700020020', null],
        ['read', '1700020030', null],
        [
          'failed',
          '1700020040',
          { code: '131026', title: 'Undeliverable', msg: 'Recipient not on WhatsApp' },
        ],
      ] as const) {
        await recordStatusEvent(c, A, {
          provider: META_WHATSAPP_PROVIDER,
          wabaId: 'waba_life',
          phoneNumberId: '106540352242922',
          providerMessageId: wamid,
          status,
          providerTimestampUnix: ts,
          providerTimestamp: new Date(Number(ts) * 1000),
          dedupeKey: `${META_WHATSAPP_PROVIDER}:${wamid}:${status}:${ts}`,
          errorCode: err?.code ?? null,
          errorTitle: err?.title ?? null,
          errorMessage: err?.msg ?? null,
          rawPayload: { id: wamid, status, timestamp: ts },
        });
      }
      await c.query('commit');
    });

    const summary = await asInstitute(pool, A, async (c) => {
      const msg = await c.query('SELECT current_status FROM public.messages WHERE id = $1', [
        sentMsg.messageId,
      ]);
      const allEvents = await c.query(
        `SELECT status, error_code, error_title, error_message
           FROM public.message_status_events
          WHERE message_id = $1 OR provider_message_id = $2
          ORDER BY CASE WHEN message_id IS NOT NULL THEN 0 ELSE 1 END, provider_timestamp ASC`,
        [sentMsg.messageId, wamid],
      );
      return {
        currentStatus: msg.rows[0]?.current_status,
        events: allEvents.rows,
      };
    });

    // `read` is never downgraded by a late failed event, yet all 5 unique events are preserved!
    expect(summary.currentStatus).toBe('read');
    expect(summary.events).toEqual([
      { status: 'queued', error_code: null, error_title: null, error_message: null },
      { status: 'sent', error_code: null, error_title: null, error_message: null },
      { status: 'delivered', error_code: null, error_title: null, error_message: null },
      { status: 'read', error_code: null, error_title: null, error_message: null },
      {
        status: 'failed',
        error_code: '131026',
        error_title: 'Undeliverable',
        error_message: 'Recipient not on WhatsApp',
      },
    ]);
  });

  it('rejects missing recipient, missing template, and invalid channel before DB or adapter calls', async () => {
    const fake = createFakeMessagingAdapter();
    const service = createMessagingService(pool, { adapters: { whatsapp: fake, sms: fake } });

    await expect(
      service.sendMessage({
        instituteId: A,
        channel: 'whatsapp',
        recipient: '',
        template: 'hello_world',
      }),
    ).rejects.toBeInstanceOf(MessagingValidationError);

    await expect(
      service.sendMessage({
        instituteId: A,
        channel: 'whatsapp',
        recipient: '919876543210',
        template: '',
      }),
    ).rejects.toBeInstanceOf(MessagingValidationError);

    await expect(
      service.sendMessage({
        instituteId: A,
        channel: 'email' as MessagingChannel,
        recipient: '919876543210',
        template: 'hello_world',
      }),
    ).rejects.toBeInstanceOf(MessagingValidationError);

    expect(fake.sentRequests).toHaveLength(0);
  });

  it('handles duplicate provider_message_id cleanly without crashing', async () => {
    const duplicateWamid = `wamid.dup.${randomUUID()}`;
    const fake = createFakeMessagingAdapter();
    const service = createMessagingService(pool, { adapters: { whatsapp: fake } });

    fake.setNextProviderMessageId(duplicateWamid);
    const first = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });
    expect(first.accepted).toBe(true);
    expect(first.providerMessageId).toBe(duplicateWamid);

    fake.setNextProviderMessageId(duplicateWamid);
    const second = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });
    expect(second).toMatchObject({
      accepted: false,
      providerMessageId: null,
      status: 'failed',
      error: { code: 'DUPLICATE_PROVIDER_MESSAGE_ID', retryable: false },
    });
  });

  it('reconciles early webhook status events that arrive before send response is persisted', async () => {
    const raceWamid = `wamid.race.${randomUUID()}`;

    // Custom adapter that simulates Meta delivering webhook status callbacks
    // WHILE the outbound HTTP send is still in flight (before Transaction 2 runs).
    const racingAdapter: MessagingAdapter = {
      provider: META_WHATSAPP_PROVIDER,
      channels: ['whatsapp'],
      async send() {
        await asInstitute(pool, A, async (c) => {
          await recordStatusEvent(c, A, {
            provider: META_WHATSAPP_PROVIDER,
            wabaId: 'waba_race',
            phoneNumberId: '106540352242922',
            providerMessageId: raceWamid,
            status: 'delivered',
            providerTimestampUnix: '1700010020',
            providerTimestamp: new Date(1700010020 * 1000),
            dedupeKey: `${META_WHATSAPP_PROVIDER}:${raceWamid}:delivered:1700010020`,
            errorCode: null,
            errorTitle: null,
            errorMessage: null,
            rawPayload: { id: raceWamid, status: 'delivered', timestamp: '1700010020' },
          });
          await recordStatusEvent(c, A, {
            provider: META_WHATSAPP_PROVIDER,
            wabaId: 'waba_race',
            phoneNumberId: '106540352242922',
            providerMessageId: raceWamid,
            status: 'sent',
            providerTimestampUnix: '1700010010',
            providerTimestamp: new Date(1700010010 * 1000),
            dedupeKey: `${META_WHATSAPP_PROVIDER}:${raceWamid}:sent:1700010010`,
            errorCode: null,
            errorTitle: null,
            errorMessage: null,
            rawPayload: { id: raceWamid, status: 'sent', timestamp: '1700010010' },
          });
          await c.query('commit');
        });

        return {
          provider: META_WHATSAPP_PROVIDER,
          phoneNumberId: '106540352242922',
          providerMessageId: raceWamid,
          accepted: true,
          error: null,
        };
      },
    };

    const service = createMessagingService(pool, { adapters: { whatsapp: racingAdapter } });
    const res = await service.sendMessage({
      instituteId: A,
      channel: 'whatsapp',
      recipient: '919876543210',
      template: 'hello_world',
    });

    // Status is reconciled immediately from preserved orphan events!
    expect(res).toMatchObject({
      provider: META_WHATSAPP_PROVIDER,
      providerMessageId: raceWamid,
      status: 'delivered',
      accepted: true,
      error: null,
    });

    const dbCheck = await asInstitute(pool, A, async (c) => {
      const msg = await c.query('SELECT current_status FROM public.messages WHERE id = $1', [
        res.messageId,
      ]);
      const events = await c.query(
        `SELECT status FROM public.message_status_events
          WHERE provider_message_id = $1
          ORDER BY provider_timestamp ASC`,
        [raceWamid],
      );
      return {
        currentStatus: msg.rows[0]?.current_status,
        events: events.rows.map((r: { status: string }) => r.status),
      };
    });

    expect(dbCheck.currentStatus).toBe('delivered');
    expect(dbCheck.events).toEqual(['sent', 'delivered']);
  });
});
