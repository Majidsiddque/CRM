export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60; // 15 minutes
export const REFRESH_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
export const LOGIN_CHALLENGE_TTL_SECONDS = 5 * 60; // 5 minutes
export const INVITATION_TTL_SECONDS = 24 * 60 * 60; // 24 hours
export const PASSWORD_RESET_TTL_SECONDS = 24 * 60 * 60; // 24 hours
export const REFRESH_COOKIE_NAME = 'crm_refresh_token';
export const REFRESH_COOKIE_PATH = '/api/auth';
export const MIN_JWT_SECRET_BYTES = 32;

export type UserRole = 'ADMIN' | 'STAFF' | 'VIEWER';
export const ALLOWED_ROLES: readonly UserRole[] = ['ADMIN', 'STAFF', 'VIEWER'];

export interface AuthJwtConfig {
  secret: Uint8Array;
  issuer: string;
  audience: string;
}

/**
 * Loads and validates JWT configuration from environment variables.
 * Fails closed whenever AUTH_JWT_SECRET is missing or shorter than 32 bytes.
 */
export function getAuthJwtConfig(
  env: Record<string, string | undefined> = process.env,
): AuthJwtConfig {
  const rawSecret = (env.AUTH_JWT_SECRET ?? '').trim();
  if (!rawSecret) {
    throw new Error('AUTH_JWT_SECRET is not configured');
  }
  const secretBytes = new TextEncoder().encode(rawSecret);
  if (secretBytes.byteLength < MIN_JWT_SECRET_BYTES) {
    throw new Error(`AUTH_JWT_SECRET must be at least ${MIN_JWT_SECRET_BYTES} bytes`);
  }

  const issuer = (env.AUTH_JWT_ISSUER ?? '').trim() || 'crm-api';
  const audience = (env.AUTH_JWT_AUDIENCE ?? '').trim() || 'crm-client';

  return { secret: secretBytes, issuer, audience };
}

export function isProductionEnv(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
}
