import { createHmac, timingSafeEqual } from 'node:crypto';

const META_SIGNATURE_PREFIX = 'sha256=';
const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;

/**
 * Constant-time UTF-8 string comparison after explicit length validation.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}

/**
 * Verifies Meta's X-Hub-Signature-256 header against the exact raw request body
 * using HMAC-SHA256 with META_APP_SECRET.
 *
 * Requires the `sha256=<64-hex-chars>` format and compares raw 32-byte digests
 * with `crypto.timingSafeEqual`.
 */
export function verifyMetaWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  appSecret: string,
): boolean {
  if (!signatureHeader || !appSecret) return false;
  if (!signatureHeader.startsWith(META_SIGNATURE_PREFIX)) return false;

  const providedHex = signatureHeader.slice(META_SIGNATURE_PREFIX.length);
  if (!HEX_SHA256_RE.test(providedHex)) return false;

  const expectedDigest = createHmac('sha256', appSecret).update(rawBody).digest();
  const providedDigest = Buffer.from(providedHex, 'hex');

  return (
    expectedDigest.length === providedDigest.length &&
    timingSafeEqual(expectedDigest, providedDigest)
  );
}

/**
 * Verifies Meta's GET webhook verification token (`hub.verify_token`) against
 * `WHATSAPP_WEBHOOK_VERIFY_TOKEN` using timing-safe comparison. Fails closed
 * when either value is empty.
 */
export function verifyMetaVerifyToken(
  receivedToken: string | undefined,
  expectedToken: string,
): boolean {
  if (!receivedToken || !expectedToken) return false;
  return timingSafeEqualStrings(receivedToken, expectedToken);
}
