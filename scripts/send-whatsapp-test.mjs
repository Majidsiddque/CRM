// Standalone Meta WhatsApp Cloud API sender (Phase 1 experiment).
//
// Sends a single template message directly to Meta's Graph API using Node.js
// built-in fetch. Requires no Express server, PostgreSQL, Docker, or SDK.
//
// Usage:
//   npm run whatsapp:test
//   node --env-file-if-exists=.env scripts/send-whatsapp-test.mjs

import { setTimeout, clearTimeout } from 'node:timers';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';

export const DEFAULT_GRAPH_API_VERSION = 'v27.0';
export const DEFAULT_TEMPLATE_NAME = 'hello_world';
export const DEFAULT_TEMPLATE_LANGUAGE = 'en_US';
export const DEFAULT_TIMEOUT_MS = 15_000;

const GRAPH_API_BASE = 'https://graph.facebook.com';
const GRAPH_VERSION_RE = /^v\d+\.\d+$/;
const PHONE_NUMBER_ID_RE = /^\d{5,20}$/;
// International E.164 number with country code (optional leading '+', 8 to 15 digits, cannot start with 0).
const RECIPIENT_RE = /^\+?[1-9]\d{7,14}$/;
const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
const TEMPLATE_LANGUAGE_RE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;

/**
 * Redacts sensitive values (such as access tokens or recipient numbers) from
 * diagnostic strings so secrets are never written to stdout or stderr.
 */
export function redactSecrets(text, secrets = []) {
  let output = String(text ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  output = output.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  return output;
}

/**
 * Validates and normalizes environment configuration before any network call.
 * Throws a safe Error without echoing credentials or recipient values.
 */
export function validateConfig(env = process.env) {
  const accessToken = (env.WHATSAPP_ACCESS_TOKEN ?? '').trim();
  if (!accessToken) {
    throw new Error(
      'Missing required environment variable WHATSAPP_ACCESS_TOKEN. Set a Meta WhatsApp Cloud API access token in .env.',
    );
  }
  if (/\s/.test(accessToken)) {
    throw new Error(
      'Invalid WHATSAPP_ACCESS_TOKEN format: access token must not contain whitespace.',
    );
  }

  const phoneNumberId = (env.WHATSAPP_PHONE_NUMBER_ID ?? '').trim();
  if (!phoneNumberId) {
    throw new Error(
      'Missing required environment variable WHATSAPP_PHONE_NUMBER_ID. Copy the numeric Phone Number ID from Meta WhatsApp API Setup.',
    );
  }
  if (!PHONE_NUMBER_ID_RE.test(phoneNumberId)) {
    throw new Error(
      'Invalid WHATSAPP_PHONE_NUMBER_ID format: expected a numeric Meta Phone Number ID (5 to 20 digits).',
    );
  }

  const rawRecipient = (env.WHATSAPP_TEST_RECIPIENT ?? '').trim();
  if (!rawRecipient) {
    throw new Error(
      'Missing required environment variable WHATSAPP_TEST_RECIPIENT. Set an international WhatsApp phone number with country code.',
    );
  }
  if (!RECIPIENT_RE.test(rawRecipient)) {
    throw new Error(
      'Invalid WHATSAPP_TEST_RECIPIENT format: expected an international phone number with country code (8 to 15 digits, optional leading "+", no spaces or hyphens).',
    );
  }
  const recipient = rawRecipient.startsWith('+') ? rawRecipient.slice(1) : rawRecipient;

  const graphApiVersion = (env.WHATSAPP_GRAPH_API_VERSION ?? '').trim() || DEFAULT_GRAPH_API_VERSION;
  if (!GRAPH_VERSION_RE.test(graphApiVersion)) {
    throw new Error(
      'Invalid WHATSAPP_GRAPH_API_VERSION format: expected a version such as v27.0.',
    );
  }

  const templateName = (env.WHATSAPP_TEST_TEMPLATE_NAME ?? '').trim() || DEFAULT_TEMPLATE_NAME;
  if (!TEMPLATE_NAME_RE.test(templateName)) {
    throw new Error(
      'Invalid WHATSAPP_TEST_TEMPLATE_NAME format: expected lowercase letters, digits, and underscores only.',
    );
  }

  const templateLanguage =
    (env.WHATSAPP_TEST_TEMPLATE_LANGUAGE ?? '').trim() || DEFAULT_TEMPLATE_LANGUAGE;
  if (!TEMPLATE_LANGUAGE_RE.test(templateLanguage)) {
    throw new Error(
      'Invalid WHATSAPP_TEST_TEMPLATE_LANGUAGE format: expected a Meta language code such as en_US.',
    );
  }

  return {
    accessToken,
    phoneNumberId,
    recipient,
    graphApiVersion,
    templateName,
    templateLanguage,
  };
}

export function buildEndpointUrl(config) {
  return `${GRAPH_API_BASE}/${config.graphApiVersion}/${config.phoneNumberId}/messages`;
}

export function buildTemplatePayload(config) {
  return {
    messaging_product: 'whatsapp',
    to: config.recipient,
    type: 'template',
    template: {
      name: config.templateName,
      language: {
        code: config.templateLanguage,
      },
    },
  };
}

export function getTroubleshootingGuidance(metaError, httpStatus) {
  const code = metaError?.code;
  const subcode = metaError?.error_subcode;

  if (httpStatus === 401 || code === 190) {
    return 'Check WHATSAPP_ACCESS_TOKEN. Temporary access tokens from Meta API Setup expire after 24 hours; generate a fresh token or use a System User access token.';
  }
  if (code === 100 && subcode === 33) {
    return 'Verify WHATSAPP_PHONE_NUMBER_ID matches the Phone Number ID in Meta WhatsApp API Setup and that your access token has permission for this WhatsApp Business Account.';
  }
  if (code === 100) {
    return 'Verify WHATSAPP_PHONE_NUMBER_ID, WHATSAPP_GRAPH_API_VERSION, and the request payload against Meta Cloud API documentation.';
  }
  if (code === 131030) {
    return 'Add and verify the test recipient phone number in Meta App Dashboard -> WhatsApp -> API Setup -> Manage phone number list.';
  }
  if (code === 132000 || code === 132001 || code === 132005 || code === 132012) {
    return 'Verify WHATSAPP_TEST_TEMPLATE_NAME and WHATSAPP_TEST_TEMPLATE_LANGUAGE match an approved template (for example hello_world with en_US) in your WhatsApp Business Account.';
  }
  if (code === 131026) {
    return 'Confirm the recipient has an active WhatsApp account and has accepted the latest WhatsApp terms.';
  }
  return 'Inspect the Meta error code in the official WhatsApp Cloud API error code reference and verify your Meta App Dashboard configuration.';
}

export function formatSuccessOutput(result) {
  return [
    'Provider: Meta WhatsApp Cloud API',
    `HTTP status: ${result.httpStatus}`,
    `Messaging product: ${result.messagingProduct ?? 'unknown'}`,
    `Provider message ID (wamid): ${result.messageId ?? 'unavailable'}`,
    `Recipient identifier (Meta): ${result.recipientWaId ?? 'unavailable'}`,
    'API acceptance result: Accepted by Meta Graph API (HTTP 2xx with wamid does NOT confirm WhatsApp delivery; delivery status requires Meta webhooks).',
  ].join('\n');
}

export function formatErrorOutput(result, secrets = []) {
  const lines = ['Provider: Meta WhatsApp Cloud API', 'Request failed.'];
  if (result.httpStatus !== undefined && result.httpStatus !== null) {
    lines.push(`HTTP status: ${result.httpStatus}`);
  }
  if (result.errorCode !== undefined && result.errorCode !== null) {
    lines.push(`Meta error code: ${result.errorCode}`);
  }
  if (result.errorSubcode !== undefined && result.errorSubcode !== null) {
    lines.push(`Meta error subcode: ${result.errorSubcode}`);
  }
  if (result.errorMessage) {
    lines.push(`Meta error message: ${redactSecrets(result.errorMessage, secrets)}`);
  }
  if (result.guidance) {
    lines.push(`Troubleshooting: ${redactSecrets(result.guidance, secrets)}`);
  }
  return lines.join('\n');
}

function readResponseTextWithAbort(response, signal) {
  if (signal.aborted) {
    const abortError = new Error('The operation was aborted.');
    abortError.name = 'AbortError';
    return Promise.reject(abortError);
  }

  return new Promise((resolvePromise, rejectPromise) => {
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
      (err) => {
        signal.removeEventListener('abort', onAbort);
        rejectPromise(err);
      },
    );
  });
}

/**
 * Executes exactly one Meta WhatsApp Cloud API POST request with a single
 * timeout covering both fetch() and complete response-body reading.
 * Never retries automatically and never exposes the access token.
 */
export async function sendWhatsAppTestMessage(options = {}) {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const config = validateConfig(env);
  const secrets = [config.accessToken];
  const url = buildEndpointUrl(config);
  const payload = buildTemplatePayload(config);

  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  let rawText;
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
        (err && typeof err === 'object' && (err.name === 'AbortError' || err.name === 'TimeoutError'));

      if (isTimeout) {
        return {
          ok: false,
          httpStatus: null,
          errorCode: 'TIMEOUT',
          errorSubcode: null,
          errorMessage: `Request timed out after ${timeoutMs}ms.`,
          guidance:
            'Check outbound HTTPS connectivity to graph.facebook.com and retry manually once the network is reachable.',
        };
      }

      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        httpStatus: null,
        errorCode: 'NETWORK_ERROR',
        errorSubcode: null,
        errorMessage: redactSecrets(rawMessage, [...secrets, config.recipient]),
        guidance:
          'Check internet connectivity, DNS resolution for graph.facebook.com, and firewall or proxy settings.',
      };
    }

    try {
      rawText = await readResponseTextWithAbort(response, controller.signal);
    } catch (err) {
      const isTimeout =
        controller.signal.aborted ||
        (err && typeof err === 'object' && (err.name === 'AbortError' || err.name === 'TimeoutError'));

      if (isTimeout) {
        return {
          ok: false,
          httpStatus: response.status,
          errorCode: 'TIMEOUT',
          errorSubcode: null,
          errorMessage: `Request timed out after ${timeoutMs}ms.`,
          guidance:
            'Check outbound HTTPS connectivity to graph.facebook.com and retry manually once the network is reachable.',
        };
      }

      const rawMessage = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        httpStatus: response.status,
        errorCode: 'RESPONSE_READ_ERROR',
        errorSubcode: null,
        errorMessage: redactSecrets(rawMessage, [...secrets, config.recipient]),
        guidance: 'Failed to read the HTTP response body from Meta Graph API.',
      };
    }
  } finally {
    clearTimeout(timer);
  }

  let parsed = null;
  if (rawText.trim() !== '') {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        ok: false,
        httpStatus: response.status,
        errorCode: 'INVALID_JSON',
        errorSubcode: null,
        errorMessage: 'Meta Graph API returned a non-JSON response.',
        guidance:
          'Verify WHATSAPP_GRAPH_API_VERSION and WHATSAPP_PHONE_NUMBER_ID, and confirm no proxy intercepted the request.',
      };
    }
  }

  if (!response.ok) {
    const metaError = parsed && typeof parsed === 'object' ? parsed.error : null;
    const errorCode = metaError?.code ?? null;
    const errorSubcode = metaError?.error_subcode ?? null;
    const errorMessage = redactSecrets(
      metaError?.message ?? `Meta Graph API returned HTTP ${response.status}.`,
      [...secrets, config.recipient],
    );

    return {
      ok: false,
      httpStatus: response.status,
      errorCode,
      errorSubcode,
      errorMessage,
      guidance: getTroubleshootingGuidance(metaError, response.status),
    };
  }

  const messagingProduct = parsed?.messaging_product ?? null;
  const messageId = parsed?.messages?.[0]?.id ?? null;
  const recipientWaId = parsed?.contacts?.[0]?.wa_id ?? parsed?.contacts?.[0]?.input ?? null;

  if (!messageId) {
    return {
      ok: false,
      httpStatus: response.status,
      errorCode: 'MISSING_WAMID',
      errorSubcode: null,
      errorMessage: 'Meta Graph API returned HTTP 2xx but did not include a message ID (wamid).',
      guidance: 'Inspect the Meta WhatsApp Cloud API response schema for your Graph API version.',
    };
  }

  return {
    ok: true,
    httpStatus: response.status,
    messagingProduct,
    messageId,
    recipientWaId,
    accepted: true,
  };
}

export async function runCli(options = {}) {
  const env = options.env ?? process.env;
  const stdout = options.stdout ?? console.log;
  const stderr = options.stderr ?? console.error;
  const secrets = [(env.WHATSAPP_ACCESS_TOKEN ?? '').trim()].filter(Boolean);

  try {
    const result = await sendWhatsAppTestMessage(options);
    if (result.ok) {
      stdout(formatSuccessOutput(result));
      return 0;
    }
    stderr(formatErrorOutput(result, secrets));
    return 1;
  } catch (err) {
    const rawMessage = err instanceof Error ? err.message : String(err);
    stderr(
      formatErrorOutput(
        {
          httpStatus: null,
          errorCode: 'CONFIG_ERROR',
          errorSubcode: null,
          errorMessage: redactSecrets(rawMessage, secrets),
          guidance:
            'Set the required WHATSAPP_* variables in .env (see .env.example and README.md) and rerun npm run whatsapp:test.',
        },
        secrets,
      ),
    );
    return 1;
  }
}

const isDirectExecution =
  typeof process.argv[1] === 'string' &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url;

if (isDirectExecution) {
  let env = process.env;
  let secretLoadFailed = false;
  const secretId = process.env.WHATSAPP_SECRET_ID?.trim();
  if (secretId) {
    const client = new SecretsManagerClient({ region: process.env.AWS_REGION ?? 'ap-southeast-2' });
    try {
      const result = await client.send(new GetSecretValueCommand({ SecretId: secretId }));
      if (!result.SecretString) throw new Error('messaging secret has no text value');
      const shared = JSON.parse(result.SecretString);
      env = {
        ...process.env,
        WHATSAPP_ACCESS_TOKEN: shared.WHATSAPP_ACCESS_TOKEN,
        WHATSAPP_PHONE_NUMBER_ID: shared.WHATSAPP_PHONE_NUMBER_ID,
        WHATSAPP_TEST_RECIPIENT: shared.WHATSAPP_TEST_RECIPIENT,
        WHATSAPP_GRAPH_API_VERSION: shared.WHATSAPP_GRAPH_API_VERSION,
        WHATSAPP_TEST_TEMPLATE_NAME: shared.WHATSAPP_TEST_TEMPLATE_NAME,
        WHATSAPP_TEST_TEMPLATE_LANGUAGE: shared.WHATSAPP_TEST_TEMPLATE_LANGUAGE,
      };
    } catch {
      console.error('Unable to load WhatsApp test configuration from AWS Secrets Manager.');
      secretLoadFailed = true;
    } finally {
      client.destroy();
    }
  }
  process.exitCode = secretLoadFailed ? 1 : await runCli({ env });
}
