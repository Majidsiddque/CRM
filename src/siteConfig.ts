/**
 * Public, non-secret settings the browser pages read at load time
 * (GET /api/site-config). Never put secrets here: anyone can read this.
 */
export interface SiteConfig {
  whatsapp: { number: string; message: string } | null;
}

const DEFAULT_WHATSAPP_MESSAGE = 'Hello! I would like to know more about your courses.';

/**
 * WHATSAPP_CONTACT_NUMBER: the institute's WhatsApp number with country code,
 * e.g. "+91 98765 43210". Spaces, dashes, brackets and a leading + are allowed.
 * WHATSAPP_CONTACT_MESSAGE: optional greeting pre-filled in the chat.
 * An unset or invalid number hides the WhatsApp button.
 */
export function getSiteConfig(env: Record<string, string | undefined> = process.env): SiteConfig {
  const digits = (env.WHATSAPP_CONTACT_NUMBER ?? '').replace(/[\s()+-]/g, '');
  const valid = /^[1-9]\d{7,14}$/.test(digits);
  const message = (env.WHATSAPP_CONTACT_MESSAGE ?? '').trim().slice(0, 500) || DEFAULT_WHATSAPP_MESSAGE;
  return { whatsapp: valid ? { number: digits, message } : null };
}
