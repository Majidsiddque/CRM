import { Buffer } from 'node:buffer';
import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { isProductionEnv } from './config.js';

export const MIN_LOCKOUT_HMAC_KEY_BYTES = 32;
export const MAX_LOCKOUT_KEY_VERSION = 32767; // PostgreSQL SMALLINT maximum

export interface LockoutHmacKeyEntry {
  key: Buffer;
  version: number;
}

export interface LockoutHmacConfig {
  primary: LockoutHmacKeyEntry;
  secondary: LockoutHmacKeyEntry | null;
}

export interface ComputedLockoutKeys {
  ipBucket: string;
  keyVersion: number;
  ipEmailKey: string;
  emailKey: string;
  secondaryKeyVersion: number | null;
  secondaryIpEmailKey: string | null;
  secondaryEmailKey: string | null;
}

function isPlaceholderSecret(raw: string): boolean {
  const lower = raw.toLowerCase();
  return (
    lower === 'change_me' ||
    lower === 'choose_a_long_random_string' ||
    lower.includes('replace_with_')
  );
}

function parseKeyVersion(raw: string, envName: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`${envName} must be a positive integer between 1 and ${MAX_LOCKOUT_KEY_VERSION}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_LOCKOUT_KEY_VERSION) {
    throw new Error(`${envName} must be a positive integer between 1 and ${MAX_LOCKOUT_KEY_VERSION}`);
  }
  return parsed;
}

function validateHmacKeyMaterial(raw: string, envName: string, prod: boolean): Buffer {
  if (!raw) {
    throw new Error(`${envName} is not configured`);
  }
  if (prod && isPlaceholderSecret(raw)) {
    throw new Error(`${envName} must not use a placeholder value in production`);
  }
  const keyBuf = Buffer.from(raw, 'utf8');
  if (keyBuf.byteLength < MIN_LOCKOUT_HMAC_KEY_BYTES) {
    throw new Error(`${envName} must be at least ${MIN_LOCKOUT_HMAC_KEY_BYTES} bytes`);
  }
  return keyBuf;
}

/**
 * Loads and validates progressive login lockout HMAC configuration from env.
 *
 * Fails closed whenever AUTH_LOCKOUT_HMAC_KEY is missing, placeholder (in
 * production), or shorter than 32 bytes, or when secondary rotation settings
 * are partially configured or duplicate the primary version.
 * Never includes secret values in error messages.
 */
export function getLockoutHmacConfig(
  env: Record<string, string | undefined> = process.env,
): LockoutHmacConfig {
  const prod = isProductionEnv(env);

  const rawPrimaryKey = (env.AUTH_LOCKOUT_HMAC_KEY ?? '').trim();
  const primaryKey = validateHmacKeyMaterial(rawPrimaryKey, 'AUTH_LOCKOUT_HMAC_KEY', prod);

  const rawPrimaryVersion = (env.AUTH_LOCKOUT_HMAC_KEY_VERSION ?? '').trim();
  const primaryVersion = rawPrimaryVersion
    ? parseKeyVersion(rawPrimaryVersion, 'AUTH_LOCKOUT_HMAC_KEY_VERSION')
    : 1;

  const rawSecondaryKey = (env.AUTH_LOCKOUT_HMAC_KEY_SECONDARY ?? '').trim();
  const rawSecondaryVersion = (env.AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION ?? '').trim();

  const hasSecondaryKey = rawSecondaryKey.length > 0;
  const hasSecondaryVersion = rawSecondaryVersion.length > 0;

  if (hasSecondaryKey !== hasSecondaryVersion) {
    throw new Error(
      'AUTH_LOCKOUT_HMAC_KEY_SECONDARY and AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION must both be configured or both be unset',
    );
  }

  let secondary: LockoutHmacKeyEntry | null = null;
  if (hasSecondaryKey && hasSecondaryVersion) {
    const secondaryKey = validateHmacKeyMaterial(
      rawSecondaryKey,
      'AUTH_LOCKOUT_HMAC_KEY_SECONDARY',
      prod,
    );
    const secondaryVersion = parseKeyVersion(
      rawSecondaryVersion,
      'AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION',
    );
    if (secondaryVersion === primaryVersion) {
      throw new Error(
        'AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION must differ from AUTH_LOCKOUT_HMAC_KEY_VERSION',
      );
    }
    secondary = { key: secondaryKey, version: secondaryVersion };
  }

  return {
    primary: { key: primaryKey, version: primaryVersion },
    secondary,
  };
}

function expandIpv6Hextets(ip: string): number[] | null {
  const lower = ip.toLowerCase();
  let working = lower;

  // Convert trailing embedded IPv4 (e.g. ::ffff:203.0.113.10) into two 16-bit hex groups
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4Part = working.slice(lastColon + 1);
    if (isIP(ipv4Part) !== 4) return null;
    const octets = ipv4Part.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
      return null;
    }
    const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
    const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
    working = `${working.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (!part) return [];
    const groups = part.split(':');
    const out: number[] = [];
    for (const g of groups) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };

  const left = parsePart(halves[0] ?? '');
  if (!left) return null;

  if (halves.length === 1) {
    return left.length === 8 ? left : null;
  }

  const right = parsePart(halves[1] ?? '');
  if (!right) return null;

  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;

  return [...left, ...Array<number>(missing).fill(0), ...right];
}

/**
 * Normalizes a client IP address into a subnet bucket using Node's `isIP()`:
 * - Strips IPv4-mapped IPv6 addresses (`::ffff:a.b.c.d`, expanded, or hex form)
 *   back to IPv4 before bucketing.
 * - IPv4 -> `/24` (`a.b.c.0/24`).
 * - IPv6 -> `/48` (`h0:h1:h2::/48`, canonical lowercase hex).
 * - Missing or unparseable input -> `'unknown'`.
 */
export function normalizeIpBucket(rawIp: string | null | undefined): string {
  const trimmed = (rawIp ?? '').trim();
  if (!trimmed) return 'unknown';

  const ipVersion = isIP(trimmed);
  if (ipVersion === 4) {
    const octets = trimmed.split('.');
    return `${octets[0]}.${octets[1]}.${octets[2]}.0/24`;
  }

  if (ipVersion === 6) {
    const hextets = expandIpv6Hextets(trimmed);
    if (!hextets) return 'unknown';

    // Detect IPv4-mapped IPv6 (::ffff:0:0/96) and bucket as IPv4 /24
    if (
      hextets[0] === 0 &&
      hextets[1] === 0 &&
      hextets[2] === 0 &&
      hextets[3] === 0 &&
      hextets[4] === 0 &&
      hextets[5] === 0xffff
    ) {
      const o1 = (hextets[6]! >> 8) & 0xff;
      const o2 = hextets[6]! & 0xff;
      const o3 = (hextets[7]! >> 8) & 0xff;
      return `${o1}.${o2}.${o3}.0/24`;
    }

    return `${hextets[0]!.toString(16)}:${hextets[1]!.toString(16)}:${hextets[2]!.toString(16)}::/48`;
  }

  return 'unknown';
}

function hmacSha256Hex(key: Buffer, message: string): string {
  return createHmac('sha256', key).update(message, 'utf8').digest('hex');
}

/**
 * Computes keyed HMAC-SHA256 lockout identifiers for both `ip_email` and `email`
 * scopes across the primary key and optional secondary rotation key.
 */
export function computeLockoutKeys(
  config: LockoutHmacConfig,
  rawIp: string | null | undefined,
  email: string,
): ComputedLockoutKeys {
  const ipBucket = normalizeIpBucket(rawIp);
  const normalizedEmail = email.trim().toLowerCase();
  const ipEmailInput = `ip_email:${ipBucket}:${normalizedEmail}`;
  const emailInput = `email:${normalizedEmail}`;

  return {
    ipBucket,
    keyVersion: config.primary.version,
    ipEmailKey: hmacSha256Hex(config.primary.key, ipEmailInput),
    emailKey: hmacSha256Hex(config.primary.key, emailInput),
    secondaryKeyVersion: config.secondary ? config.secondary.version : null,
    secondaryIpEmailKey: config.secondary
      ? hmacSha256Hex(config.secondary.key, ipEmailInput)
      : null,
    secondaryEmailKey: config.secondary
      ? hmacSha256Hex(config.secondary.key, emailInput)
      : null,
  };
}
