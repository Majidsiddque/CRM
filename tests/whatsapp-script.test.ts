import { describe, expect, it, vi } from 'vitest';
import {
  buildEndpointUrl,
  buildTemplatePayload,
  runCli,
  sendWhatsAppTestMessage,
  validateConfig,
} from '../scripts/send-whatsapp-test.mjs';

const FAKE_TOKEN = 'EAAG-test-access-token-secret-value-9999';
const FAKE_PHONE_ID = '106540352242922';
const FAKE_RECIPIENT = '919876543210';

function validEnv(overrides: Record<string, string | undefined> = {}): Record<string, string | undefined> {
  return {
    WHATSAPP_ACCESS_TOKEN: FAKE_TOKEN,
    WHATSAPP_PHONE_NUMBER_ID: FAKE_PHONE_ID,
    WHATSAPP_TEST_RECIPIENT: FAKE_RECIPIENT,
    WHATSAPP_GRAPH_API_VERSION: 'v27.0',
    WHATSAPP_TEST_TEMPLATE_NAME: 'hello_world',
    WHATSAPP_TEST_TEMPLATE_LANGUAGE: 'en_US',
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

describe('Meta WhatsApp Cloud API standalone sender (Phase 1)', () => {
  it('accepts valid environment configuration and builds the official Graph API request', () => {
    const config = validateConfig(validEnv({ WHATSAPP_TEST_RECIPIENT: `+${FAKE_RECIPIENT}` }));

    expect(config).toEqual({
      accessToken: FAKE_TOKEN,
      phoneNumberId: FAKE_PHONE_ID,
      recipient: FAKE_RECIPIENT,
      graphApiVersion: 'v27.0',
      templateName: 'hello_world',
      templateLanguage: 'en_US',
    });

    expect(buildEndpointUrl(config)).toBe(
      `https://graph.facebook.com/v27.0/${FAKE_PHONE_ID}/messages`,
    );

    expect(buildTemplatePayload(config)).toEqual({
      messaging_product: 'whatsapp',
      to: FAKE_RECIPIENT,
      type: 'template',
      template: {
        name: 'hello_world',
        language: {
          code: 'en_US',
        },
      },
    });
  });

  it('rejects a missing access token without making any network request', async () => {
    const fetchMock = vi.fn();

    await expect(
      sendWhatsAppTestMessage({
        env: validEnv({ WHATSAPP_ACCESS_TOKEN: '' }),
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/WHATSAPP_ACCESS_TOKEN/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a missing Phone Number ID without making any network request', async () => {
    const fetchMock = vi.fn();

    await expect(
      sendWhatsAppTestMessage({
        env: validEnv({ WHATSAPP_PHONE_NUMBER_ID: '' }),
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/WHATSAPP_PHONE_NUMBER_ID/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('rejects a missing recipient without making any network request', async () => {
    const fetchMock = vi.fn();

    await expect(
      sendWhatsAppTestMessage({
        env: validEnv({ WHATSAPP_TEST_RECIPIENT: '' }),
        fetchImpl: fetchMock,
      }),
    ).rejects.toThrow(/WHATSAPP_TEST_RECIPIENT/);

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    '0987654321',
    '12345',
    '+91 98765 43210',
    'not-a-number',
    '+1-555-0100',
    '1234567890123456',
  ])('rejects invalid recipient format (%s) and does not echo it in the error', async (badRecipient) => {
    const fetchMock = vi.fn();
    let message = '';

    try {
      await sendWhatsAppTestMessage({
        env: validEnv({ WHATSAPP_TEST_RECIPIENT: badRecipient }),
        fetchImpl: fetchMock,
      });
    } catch (err) {
      message = (err as Error).message;
    }

    expect(message).toMatch(/WHATSAPP_TEST_RECIPIENT/);
    expect(message).not.toContain(badRecipient);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('handles a successful Meta Cloud API response with wamid and prints acceptance details', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(200, {
        messaging_product: 'whatsapp',
        contacts: [{ input: FAKE_RECIPIENT, wa_id: FAKE_RECIPIENT }],
        messages: [{ id: 'wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSM0ExQjJDMwA=' }],
      }),
    );

    const out: string[] = [];
    const errOut: string[] = [];
    const code = await runCli({
      env: validEnv(),
      fetchImpl: fetchMock,
      stdout: (msg: string) => out.push(msg),
      stderr: (msg: string) => errOut.push(msg),
    });

    expect(code).toBe(0);
    expect(errOut).toEqual([]);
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

    const printed = out.join('\n');
    expect(printed).toContain('Provider: Meta WhatsApp Cloud API');
    expect(printed).toContain('HTTP status: 200');
    expect(printed).toContain('Messaging product: whatsapp');
    expect(printed).toContain('wamid.HBgMOTE5ODc2NTQzMjEwFQIAERgSM0ExQjJDMwA=');
    expect(printed).toContain(FAKE_RECIPIENT);
    expect(printed).toContain('does NOT confirm WhatsApp delivery');
    expect(printed).not.toContain(FAKE_TOKEN);
  });

  it('handles a Meta authentication error (code 190) without retrying', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(401, {
        error: {
          message: 'Error validating access token: Session has expired.',
          type: 'OAuthException',
          code: 190,
          error_subcode: 463,
        },
      }),
    );

    const result = await sendWhatsAppTestMessage({
      env: validEnv(),
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: 401,
      errorCode: 190,
      errorSubcode: 463,
    });
    expect(result.errorMessage).toContain('Session has expired');
    expect(result.guidance).toContain('WHATSAPP_ACCESS_TOKEN');
  });

  it('handles an invalid Phone Number ID error (code 100 / subcode 33)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(400, {
        error: {
          message: 'Unsupported post request. Object with ID does not exist.',
          type: 'GraphMethodException',
          code: 100,
          error_subcode: 33,
        },
      }),
    );

    const result = await sendWhatsAppTestMessage({
      env: validEnv(),
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: 400,
      errorCode: 100,
      errorSubcode: 33,
    });
    expect(result.guidance).toContain('WHATSAPP_PHONE_NUMBER_ID');
  });

  it('handles template rejection errors (code 132001)', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(404, {
        error: {
          message: 'Template name does not exist in the translation.',
          type: 'OAuthException',
          code: 132001,
        },
      }),
    );

    const result = await sendWhatsAppTestMessage({
      env: validEnv({ WHATSAPP_TEST_TEMPLATE_NAME: 'missing_template' }),
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: 404,
      errorCode: 132001,
      errorSubcode: null,
    });
    expect(result.guidance).toContain('WHATSAPP_TEST_TEMPLATE_NAME');
  });

  it('handles network failures cleanly and makes only one request', async () => {
    const fetchMock = vi.fn().mockRejectedValue(new TypeError('fetch failed: ECONNREFUSED'));

    const result = await sendWhatsAppTestMessage({
      env: validEnv(),
      fetchImpl: fetchMock,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: null,
      errorCode: 'NETWORK_ERROR',
    });
    expect(result.errorMessage).toContain('ECONNREFUSED');
  });

  it('aborts and reports a timeout error when the request exceeds timeoutMs', async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortError = new Error('The operation was aborted.');
          abortError.name = 'AbortError';
          reject(abortError);
        });
      });
    });

    const result = await sendWhatsAppTestMessage({
      env: validEnv(),
      fetchImpl: fetchMock,
      timeoutMs: 25,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: null,
      errorCode: 'TIMEOUT',
    });
    expect(result.errorMessage).toContain('timed out');
  });

  it('aborts and returns TIMEOUT when fetch headers resolve but response body never completes', async () => {
    let observedSignal: AbortSignal | undefined;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return {
        ok: true,
        status: 200,
        text: () => new Promise<string>(() => undefined),
      } as Response;
    });

    const result = await sendWhatsAppTestMessage({
      env: validEnv(),
      fetchImpl: fetchMock,
      timeoutMs: 25,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(observedSignal?.aborted).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      httpStatus: 200,
      errorCode: 'TIMEOUT',
    });
    expect(result.errorMessage).toContain('timed out');
  });

  it('redacts the access token and Authorization header from all error output', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      mockJsonResponse(401, {
        error: {
          message: `Invalid header Authorization: Bearer ${FAKE_TOKEN} for recipient ${FAKE_RECIPIENT}`,
          code: 190,
        },
      }),
    );

    const out: string[] = [];
    const errOut: string[] = [];
    const code = await runCli({
      env: validEnv(),
      fetchImpl: fetchMock,
      stdout: (msg: string) => out.push(msg),
      stderr: (msg: string) => errOut.push(msg),
    });

    expect(code).toBe(1);
    expect(out).toEqual([]);
    const combined = errOut.join('\n');
    expect(combined).not.toContain(FAKE_TOKEN);
    expect(combined).not.toContain(FAKE_RECIPIENT);
    expect(combined).toContain('[REDACTED]');
  });
});
