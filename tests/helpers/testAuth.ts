import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { createAuthSession, normalizeEmail } from '../../src/auth/authRepository.js';
import type { UserRole } from '../../src/auth/config.js';
import { signAccessToken } from '../../src/auth/jwt.js';
import { hashPassword } from '../../src/auth/password.js';
import { getTestDatabaseUrl } from './testDatabase.js';

export const TEST_JWT_SECRET =
  'test-only-auth-jwt-secret-key-at-least-32-bytes-long-0001';

export const TEST_LOCKOUT_HMAC_KEY =
  'test-only-auth-lockout-hmac-key-at-least-32-bytes-long-0001';

export const TEST_LOCKOUT_HMAC_KEY_VERSION = '1';

export function ensureTestLockoutEnv(): void {
  if (!process.env.AUTH_LOCKOUT_HMAC_KEY) {
    process.env.AUTH_LOCKOUT_HMAC_KEY = TEST_LOCKOUT_HMAC_KEY;
  }
  if (!process.env.AUTH_LOCKOUT_HMAC_KEY_VERSION) {
    process.env.AUTH_LOCKOUT_HMAC_KEY_VERSION = TEST_LOCKOUT_HMAC_KEY_VERSION;
  }
}

export function ensureTestJwtEnv(): void {
  if (!process.env.AUTH_JWT_SECRET) {
    process.env.AUTH_JWT_SECRET = TEST_JWT_SECRET;
  }
  if (!process.env.AUTH_JWT_ISSUER) {
    process.env.AUTH_JWT_ISSUER = 'crm-api';
  }
  if (!process.env.AUTH_JWT_AUDIENCE) {
    process.env.AUTH_JWT_AUDIENCE = 'crm-client';
  }
  ensureTestLockoutEnv();
}

export function getTestAuthDatabaseUrl(): string {
  const override = (process.env.TEST_AUTH_DATABASE_URL ?? process.env.AUTH_DATABASE_URL ?? '').trim();
  if (override) return override;
  const u = new URL(getTestDatabaseUrl());
  u.username = 'auth_app_user';
  u.password = 'auth_test_pw';
  return u.toString();
}

export function getTestAdminDatabaseUrl(): string {
  const override = (process.env.TEST_ADMIN_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL ?? '').trim();
  if (override) return override;
  const u = new URL(getTestDatabaseUrl());
  u.username = 'postgres';
  u.password = process.env.PGPASSWORD ?? 'pg';
  return u.toString();
}

export interface TestAuthUser {
  userId: string;
  email: string;
  password: string;
  instituteId: string;
  membershipId: string;
  role: UserRole;
  sessionId: string;
  accessToken: string;
  rawRefreshToken: string;
}

/**
 * Seeds a user + active institute membership using the privileged test admin
 * connection (simulating controlled initial bootstrap), since migration 006
 * requires an active ADMIN actor session for runtime user provisioning.
 */
export async function seedTestInstituteUser(params: {
  instituteId: string;
  email: string;
  fullName: string;
  passwordHash: string;
  role: UserRole;
}): Promise<{ id: string; email: string; fullName: string; instituteId: string; membershipId: string; role: UserRole }> {
  const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });
  const client = await adminPool.connect();
  try {
    await client.query('BEGIN');
    const userRes = await client.query<{ id: string; email: string; full_name: string }>(
      `INSERT INTO public.users (email, full_name, password_hash)
       VALUES ($1, $2, $3)
       RETURNING id, email, full_name`,
      [normalizeEmail(params.email), params.fullName.trim(), params.passwordHash],
    );
    const user = userRes.rows[0]!;
    const memRes = await client.query<{ id: string; institute_id: string; role: UserRole }>(
      `INSERT INTO public.institute_memberships (user_id, institute_id, role)
       VALUES ($1, $2, $3)
       RETURNING id, institute_id, role`,
      [user.id, params.instituteId, params.role],
    );
    const mem = memRes.rows[0]!;
    await client.query('COMMIT');
    return {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      instituteId: mem.institute_id,
      membershipId: mem.id,
      role: mem.role,
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
    await adminPool.end();
  }
}

/**
 * Provisions a real Argon2id-hashed user, active institute membership, DB
 * session (via `auth_app_user` pool), and signed HS256 JWT access token in the
 * isolated test database.
 */
export async function createAuthenticatedTestUser(
  authPool: pg.Pool,
  instituteId: string,
  role: UserRole = 'ADMIN',
): Promise<TestAuthUser> {
  ensureTestJwtEnv();
  const suffix = randomUUID().slice(0, 10);
  const email = `test.${role.toLowerCase()}.${suffix}@crm.local`;
  const password = `TestPass-${suffix}-2026!`;
  const passwordHash = await hashPassword(password);

  const created = await seedTestInstituteUser({
    instituteId,
    email,
    fullName: `Test ${role} ${suffix}`,
    passwordHash,
    role,
  });

  const session = await createAuthSession(authPool, {
    userId: created.id,
    instituteId,
    membershipId: created.membershipId,
    userAgent: 'vitest',
    ipAddress: '127.0.0.1',
    expectedPasswordVersion: 1,
  });

  const signed = await signAccessToken({
    userId: created.id,
    sessionId: session.sessionId,
  });

  return {
    userId: created.id,
    email: created.email,
    password,
    instituteId,
    membershipId: created.membershipId,
    role,
    sessionId: session.sessionId,
    accessToken: signed.token,
    rawRefreshToken: session.rawRefreshToken,
  };
}
