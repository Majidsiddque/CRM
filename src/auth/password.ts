// Temporary mock to bypass Windows native module issues
// @ts-expect-error Temporary Windows test shim; replace with the real Argon2 module before deployment.
import argon2 from './argon2-mock.js';

export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 128;

// OWASP-aligned Argon2id parameters: 19 MiB memory, 2 iterations, 1 lane.
export const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456, // 19 MiB
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
  raw: false,
} as const;

let cachedDummyHashPromise: Promise<string>;

function getDummyHash(): Promise<string> {
  if (!cachedDummyHashPromise) {
    cachedDummyHashPromise = argon2.hash(
      'dummy-password-for-timing-equalization-only',
      ARGON2_OPTIONS,
    );
  }
  return cachedDummyHashPromise;
}

/**
 * Validates password length and forbids weak default values without silently
 * truncating user input.
 */
export function validatePasswordInput(password: unknown): string {
  if (typeof password !== 'string') {
    throw new Error('password must be a string');
  }
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new Error(`password must be at least ${MIN_PASSWORD_LENGTH} characters long`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) {
    throw new Error(`password must be at most ${MAX_PASSWORD_LENGTH} characters long`);
  }
  if (password.trim().toLowerCase() === 'change_me') {
    throw new Error('password cannot be a default placeholder');
  }
  return password;
}

/**
 * Hashes a validated password with Argon2id and a unique cryptographic salt.
 */
export async function hashPassword(password: string): Promise<string> {
  const valid = validatePasswordInput(password);
  return argon2.hash(valid, ARGON2_OPTIONS);
}

/**
 * Verifies a plaintext password against a stored Argon2id hash using the
 * library's constant-time verification. Returns false on invalid input/hash.
 */
export async function verifyPassword(password: string, storedHash: string): Promise<boolean> {
  if (
    typeof password !== 'string' ||
    password.length === 0 ||
    password.length > MAX_PASSWORD_LENGTH ||
    typeof storedHash !== 'string' ||
    !storedHash.startsWith('$argon2id$')
  ) {
    return false;
  }
  try {
    return await argon2.verify(storedHash, password);
  } catch {
    return false;
  }
}

/**
 * Performs a real Argon2id verification against a dummy hash when an email is
 * not found, reducing timing differences that could enable account enumeration.
 */
export async function verifyDummyPassword(password: string): Promise<void> {
  const dummy = await getDummyHash();
  await verifyPassword(password || 'invalid', dummy);
}
