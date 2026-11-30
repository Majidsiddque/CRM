import { describe, expect, it, vi } from 'vitest';
import {
  buildWhatsAppTemplatePayload,
  createWhatsAppCloudAdapter,
} from '../src/messaging/adapters/whatsappCloudAdapter.js';
import { META_WHATSAPP_PROVIDER } from '../src/messaging/webhooks/payloadParser.js';

const FAKE_TOKEN = 'EAAG-adapter-secret-access-token-8888';
const FAKE_PHONE_ID = '106540352242922';
const FAKE_RECIPIENT = '919876543210';

function validEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    WHATSAPP_ACCESS_TOKEN: FAKE_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: FAKE_PHONE_ID,
    WHATSAPP_GRAPH_API_VERSION: 'v27.0',
    ...overrides,
  };
}

function mockJsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as Response;
}

describe('Meta WhatsApp Cloud API adapter (mocked fetch)', () => {
  it('sends a valid template message and returns API acceptance with wamid', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(200, {
        messaging_product: 'whatsapp',
        contacts: [{ input: FAKE_RECIPIENT, wa_id: FAKE_RECIPIENT }],
        messages: [{ id: 'wamid.adapter.ok.1' }],
      }),
    );

    const adapter = createWhatsAppCloudAdapter({ env: validEnv(), fetchImpl: fetchMock });
    const result = await adapter.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(calledUrl).toBe(`https://graph.facebook.com/v27.0/${FAKE_PHONE_ID}/messages`);
    expect(calledInit.method).toBe('POST');
    expect(calledInit.headers).toEqual({
      Authorization: `Bearer ${FAKE_TOKEN}`,
      'Content-Type': 'application/json',
    });
    expect(JSON.parse(String(calledInit.body))).toEqual({
      messaging_product: 'whatsapp',
      to: FAKE_RECIPIENT,
      type: 'template',
      template: {
        name: 'hello_world',
        language: { code: 'en_US' },
      },
    });

    expect(result).toEqual({
      provider: META_WHATSAPP_PROVIDER,
      phoneNumberId: FAKE_PHONE_ID,
      providerMessageId: 'wamid.adapter.ok.1',
      accepted: true,
      error: null,
    });
  });

  it('serializes template parameter values into validated body components when provided', () => {
    const withRecord = buildWhatsAppTemplatePayload({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'fee_reminder',
      language: 'en_US',
      values: { student: 'Asha', amount: '5000' },
    });
    expect(withRecord).toEqual({
      messaging_product: 'whatsapp',
      to: FAKE_RECIPIENT,
      type: 'template',
      template: {
        name: 'fee_reminder',
        language: { code: 'en_US' },
        components: [
          {
            type: 'body',
            parameters: [
              { type: 'text', text: 'Asha' },
              { type: 'text', text: '5000' },
            ],
          },
        ],
      },
    });
  });

  it('returns WHATSAPP_CONFIG_ERROR when access token is missing without calling fetch', async () => {
    const fetchMock = vi.fn();
    const adapter = createWhatsAppCloudAdapter({
      env: validEnv({ WHATSAPP_ACCESS_TOKEN: '' }),
      fetchImpl: fetchMock,
    });

    const result = await adapter.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });

    expect(fetchMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      provider: META_WHATSAPP_PROVIDER,
      providerMessageId: null,
      accepted: false,
      error: { code: 'WHATSAPP_CONFIG_ERROR', retryable: false },
    });
  });

  it('returns standardized error on Meta API rejection and redacts secrets', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(401, {
        error: {
          message: `Token expired for Authorization: Bearer ${FAKE_TOKEN} to ${FAKE_RECIPIENT}`,
          code: 190,
          error_subcode: 463,
        },
      }),
    );

    const adapter = createWhatsAppCloudAdapter({ env: validEnv(), fetchImpl: fetchMock });
    const result = await adapter.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result.accepted).toBe(false);
    expect(result.providerMessageId).toBeNull();
    expect(result.error).toMatchObject({
      code: '190',
      retryable: false,
      httpStatus: 401,
      providerSubcode: 463,
    });
    expect(result.error?.message).not.toContain(FAKE_TOKEN);
    expect(result.error?.message).not.toContain(FAKE_RECIPIENT);
    expect(result.error?.message).toContain('[REDACTED]');
  });

  it('handles network failures without retrying and redacts secrets', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValue(new TypeError(`ECONNREFUSED with Bearer ${FAKE_TOKEN}`));

    const adapter = createWhatsAppCloudAdapter({ env: validEnv(), fetchImpl: fetchMock });
    const result = await adapter.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      accepted: false,
      providerMessageId: null,
      error: { code: 'NETWORK_ERROR', retryable: true, httpStatus: null },
    });
    expect(result.error?.message).not.toContain(FAKE_TOKEN);
  });

  it('aborts on request timeout and response-body timeout without retrying', async () => {
    const hangingFetch = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('aborted');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });

    const adapter1 = createWhatsAppCloudAdapter({
      env: validEnv(),
      fetchImpl: hangingFetch,
      timeoutMs: 25,
    });
    const r1 = await adapter1.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });
    expect(hangingFetch).toHaveBeenCalledTimes(1);
    expect(r1).toMatchObject({
      accepted: false,
      error: { code: 'TIMEOUT', retryable: true, httpStatus: null },
    });

    const hangingBodyFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      text: () => new Promise<string>(() => undefined),
    }) as Response);

    const adapter2 = createWhatsAppCloudAdapter({
      env: validEnv(),
      fetchImpl: hangingBodyFetch,
      timeoutMs: 25,
    });
    const r2 = await adapter2.send({
      channel: 'whatsapp',
      recipient: FAKE_RECIPIENT,
      template: 'hello_world',
      language: 'en_US',
    });
    expect(hangingBodyFetch).toHaveBeenCalledTimes(1);
    expect(r2).toMatchObject({
      accepted: false,
      error: { code: 'TIMEOUT', retryable: true, httpStatus: 200 },
    });
  });
});
