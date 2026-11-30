export const DEFAULT_WHATSAPP_GRAPH_API_VERSION = 'v27.0';
export const DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE = 'en_US';
export const DEFAULT_WHATSAPP_TIMEOUT_MS = 15_000;

export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const PHONE_NUMBER_ID_RE = /^\d{5,20}$/;
export const E164_RECIPIENT_RE = /^\+?[1-9]\d{7,14}$/;
export const GRAPH_VERSION_RE = /^v\d+\.\d+$/;
export const TEMPLATE_NAME_RE = /^[a-z0-9_]{1,512}$/;
export const TEMPLATE_LANGUAGE_RE = /^[a-z]{2,3}(?:_[A-Z]{2})?$/;

export interface WhatsAppAdapterConfig {
  accessToken: string;
  phoneNumberId: string;
  graphApiVersion: string;
}

export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let output = String(text);
  for (const secret of secrets) {
    if (secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  return output.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
}

/**
 * Validates and normalizes an international E.164 recipient number.
 * Never echoes the raw recipient value in error messages.
 */
export function normalizeRecipient(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error('recipient is required');
  }
  if (!E164_RECIPIENT_RE.test(trimmed)) {
    throw new Error(
      'recipient must be a valid international phone number with country code (8 to 15 digits, optional leading "+")',
    );
  }
  return trimmed.startsWith('+') ? trimmed.slice(1) : trimmed;
}

/**
 * Reads and validates Meta WhatsApp Cloud API credentials from environment
 * variables without exposing sensitive values in errors.
 */
export function resolveWhatsAppConfig(
  env: Record<string, string | undefined> = process.env,
  phoneNumberIdOverride?: string,
): WhatsAppAdapterConfig {
  const accessToken = (env.WHATSAPP_ACCESS_TOKEN ?? '').trim();
  if (!accessToken) {
    throw new Error('WHATSAPP_ACCESS_TOKEN is not configured');
  }
  if (/\s/.test(accessToken)) {
    throw new Error('WHATSAPP_ACCESS_TOKEN must not contain whitespace');
  }

  const phoneNumberId = (phoneNumberIdOverride ?? env.WHATSAPP_PHONE_NUMBER_ID ?? '').trim();
  if (!phoneNumberId) {
    throw new Error('WHATSAPP_PHONE_NUMBER_ID is not configured');
  }
  if (!PHONE_NUMBER_ID_RE.test(phoneNumberId)) {
    throw new Error('WHATSAPP_PHONE_NUMBER_ID must be a numeric Meta Phone Number ID (5 to 20 digits)');
  }

  const graphApiVersion =
    (env.WHATSAPP_GRAPH_API_VERSION ?? '').trim() || DEFAULT_WHATSAPP_GRAPH_API_VERSION;
  if (!GRAPH_VERSION_RE.test(graphApiVersion)) {
    throw new Error('WHATSAPP_GRAPH_API_VERSION must match v<major>.<minor> (for example v27.0)');
  }

  return { accessToken, phoneNumberId, graphApiVersion };
}
