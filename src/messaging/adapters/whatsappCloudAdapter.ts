import { setTimeout, clearTimeout } from 'node:timers';
import {
  DEFAULT_WHATSAPP_TIMEOUT_MS,
  redactSecrets,
  resolveWhatsAppConfig,
} from '../config.js';
import type {
  AdapterSendRequest,
  AdapterSendResult,
  MessagingAdapter,
  TemplateValues,
} from '../types.js';
import { META_WHATSAPP_PROVIDER } from '../webhooks/payloadParser.js';

const GRAPH_API_BASE = 'https://graph.facebook.com';

export interface WhatsAppCloudAdapterOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

function readResponseTextWithAbort(response: Response, signal: AbortSignal): Promise<string> {
  if (signal.aborted) {
    const abortError = new Error('The operation was aborted.');
    abortError.name = 'AbortError';
    return Promise.reject(abortError);
  }

  return new Promise<string>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      const abortError = new Error('The operation was aborted.');
      abortError.name = 'AbortError';
      rejectPromise(abortError);
    };

    signal.addEventListener('abort', onAbort, { once: true });

    Promise.resolve(response.text()).then(
      (text) => {
        signal.removeEventListener('abort', onAbort);
        resolvePromise(text);
      },
      (err: unknown) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(err);
      },
    );
  });
}

function extractTemplateParameters(values?: TemplateValues): Array<{ type: 'text'; text: string }> {
  if (!values) return [];
  const rawList = Array.isArray(values)
    ? values
    : Object.values(values as Record<string, string>);
  return rawList.map((v) => ({ type: 'text' as const, text: String(v) }));
}

export function buildWhatsAppTemplatePayload(request: AdapterSendRequest): Record<string, unknown> {
  const parameters = extractTemplateParameters(request.values);
  const template: Record<string, unknown> = {
    name: request.template,
    language: { code: request.language },
  };
  if (parameters.length > 0) {
    template.components = [{ type: 'body', parameters }];
  }

  return {
    messaging_product: 'whatsapp',
    to: request.recipient,
    type: 'template',
    template,
  };
}

/**
 * Meta WhatsApp Business Platform — WhatsApp Cloud API adapter.
 * Uses Node.js built-in fetch, full-request AbortController timeout,
 * zero automatic retries, and secret redaction.
 */
export function createWhatsAppCloudAdapter(
  options: WhatsAppCloudAdapterOptions = {},
): MessagingAdapter {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_WHATSAPP_TIMEOUT_MS;

  return {
    provider: META_WHATSAPP_PROVIDER,
    channels: ['whatsapp'] as const,

    async send(request: AdapterSendRequest): Promise<AdapterSendResult> {
      const env = options.env ?? process.env;
      let config;
      try {
        config = resolveWhatsAppConfig(env, request.phoneNumberId);
      } catch (err) {
        return {
          provider: META_WHATSAPP_PROVIDER,
          phoneNumberId: request.phoneNumberId ?? null,
          providerMessageId: null,
          accepted: false,
          error: {
            code: 'WHATSAPP_CONFIG_ERROR',
            message: err instanceof Error ? err.message : 'WhatsApp configuration is invalid',
            retryable: false,
          },
        };
      }

      const secrets = [config.accessToken, request.recipient];
      const url = `${GRAPH_API_BASE}/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
      const payload = buildWhatsAppTemplatePayload(request);

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let response: Response;
      let rawText: string;
      try {
        try {
          response = await fetchImpl(url, {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${config.accessToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        } catch (err) {
          const isTimeout =
            controller.signal.aborted ||
            (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));

          if (isTimeout) {
            return {
              provider: META_WHATSAPP_PROVIDER,
              phoneNumberId: config.phoneNumberId,
              providerMessageId: null,
              accepted: false,
              error: {
                code: 'TIMEOUT',
                message: `Meta WhatsApp Cloud API request timed out after ${timeoutMs}ms`,
                retryable: true,
                httpStatus: null,
              },
            };
          }

          const rawMsg = err instanceof Error ? err.message : String(err);
          return {
            provider: META_WHATSAPP_PROVIDER,
            phoneNumberId: config.phoneNumberId,
            providerMessageId: null,
            accepted: false,
            error: {
              code: 'NETWORK_ERROR',
              message: redactSecrets(rawMsg, secrets),
              retryable: true,
              httpStatus: null,
            },
          };
        }

        try {
          rawText = await readResponseTextWithAbort(response, controller.signal);
        } catch (err) {
          const isTimeout =
            controller.signal.aborted ||
            (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'));

          if (isTimeout) {
            return {
              provider: META_WHATSAPP_PROVIDER,
              phoneNumberId: config.phoneNumberId,
              providerMessageId: null,
              accepted: false,
              error: {
                code: 'TIMEOUT',
                message: `Meta WhatsApp Cloud API response timed out after ${timeoutMs}ms`,
                retryable: true,
                httpStatus: response.status,
              },
            };
          }

          const rawMsg = err instanceof Error ? err.message : String(err);
          return {
            provider: META_WHATSAPP_PROVIDER,
            phoneNumberId: config.phoneNumberId,
            providerMessageId: null,
            accepted: false,
            error: {
              code: 'RESPONSE_READ_ERROR',
              message: redactSecrets(rawMsg, secrets),
              retryable: true,
              httpStatus: response.status,
            },
          };
        }
      } finally {
        clearTimeout(timer);
      }

      let parsed: Record<string, unknown> | null = null;
      if (rawText.trim() !== '') {
        try {
          parsed = JSON.parse(rawText) as Record<string, unknown>;
        } catch {
          return {
            provider: META_WHATSAPP_PROVIDER,
            phoneNumberId: config.phoneNumberId,
            providerMessageId: null,
            accepted: false,
            error: {
              code: 'INVALID_JSON',
              message: 'Meta WhatsApp Cloud API returned a non-JSON response',
              retryable: response.status >= 500,
              httpStatus: response.status,
            },
          };
        }
      }

      if (!response.ok) {
        const metaError = (parsed?.error ?? null) as {
          code?: number | string;
          error_subcode?: number;
          message?: string;
        } | null;

        const code =
          metaError?.code !== undefined ? String(metaError.code) : `HTTP_${response.status}`;
        const subcode = typeof metaError?.error_subcode === 'number' ? metaError.error_subcode : null;
        const message = redactSecrets(
          metaError?.message ?? `Meta WhatsApp Cloud API returned HTTP ${response.status}`,
          secrets,
        );

        return {
          provider: META_WHATSAPP_PROVIDER,
          phoneNumberId: config.phoneNumberId,
          providerMessageId: null,
          accepted: false,
          error: {
            code,
            message,
            retryable: response.status >= 500 || response.status === 429,
            httpStatus: response.status,
            providerSubcode: subcode,
          },
        };
      }

      const messages = Array.isArray(parsed?.messages)
        ? (parsed.messages as Array<{ id?: unknown }>)
        : [];
      const wamid = typeof messages[0]?.id === 'string' ? messages[0].id : null;

      if (!wamid) {
        return {
          provider: META_WHATSAPP_PROVIDER,
          phoneNumberId: config.phoneNumberId,
          providerMessageId: null,
          accepted: false,
          error: {
            code: 'MISSING_WAMID',
            message: 'Meta WhatsApp Cloud API returned HTTP 2xx without a message ID (wamid)',
            retryable: false,
            httpStatus: response.status,
          },
        };
      }

      return {
        provider: META_WHATSAPP_PROVIDER,
        phoneNumberId: config.phoneNumberId,
        providerMessageId: wamid,
        accepted: true,
        error: null,
      };
    },
  };
}
