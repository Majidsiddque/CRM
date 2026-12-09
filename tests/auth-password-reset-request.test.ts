import { randomBytes, randomUUID } from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashRefreshToken } from '../src/auth/authRepository.js';
import {
  buildPasswordResetUrl,
  createCapturePasswordResetDelivery,
  createDisabledPasswordResetDelivery,
  type PasswordResetDelivery,
} from '../src/auth/passwordResetDelivery.js';
import { createRateLimiter } from '../src/auth/rateLimit.js';
import type { PasswordResetOperationalEvent } from '../src/auth/routes.js';
import {
  createAuthenticatedTestUser,
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
  type TestAuthUser,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });

let activeUser: TestAuthUser;
let inactiveUser: TestAuthUser;

beforeAll(async () => {
  ensureTestJwtEnv();
  activeUser = await createAuthenticatedTestUser(authPool, A, 'STAFF');
  inactiveUser = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
  await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1::uuid', [
    inactiveUser.userId,
  ]);
});

afterAll(async () => {
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

async function startServer(
  authOptions: Parameters<typeof createApp>[1]['auth'],
): Promise<{ server: Server; url: string }> {
  const app = createApp(pool, { authPool, auth: authOptions });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  return {
    server,
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
  };
}

describe('Login Part 3.3B — Password Reset Delivery URL Security', () => {
  it('builds valid HTTPS production URLs, encodes tokens safely, and rejects insecure or open-redirect configurations', () => {
    const token = randomBytes(32).toString('base64url');

    // Valid production HTTPS URL
    const prodUrl = buildPasswordResetUrl(token, {
      env: { NODE_ENV: 'production', PASSWORD_RESET_BASE_URL: 'https://crm.example.com' },
    });
    expect(prodUrl).toBe(`https://crm.example.com/reset-password?token=${encodeURIComponent(token)}`);

    // Production requires explicit HTTPS base URL
    expect(() =>
      buildPasswordResetUrl(token, { env: { NODE_ENV: 'production' } }),
    ).toThrow(/PASSWORD_RESET_BASE_URL is required in production/);

    expect(() =>
      buildPasswordResetUrl(token, {
        env: { NODE_ENV: 'production', PASSWORD_RESET_BASE_URL: 'http://crm.example.com' },
      }),
    ).toThrow(/must use https:\/\//);

    // Rejects invalid schemes, embedded credentials, query/fragment, and custom path on base URL
    for (const badBase of [
      'not-a-url',
      'javascript:alert(1)',
      'https://user:pass@crm.example.com',
      'https://crm.example.com?next=https://evil.test',
      'https://crm.example.com#frag',
      'https://crm.example.com/custom-prefix',
    ]) {
      expect(() => buildPasswordResetUrl(token, { baseUrl: badBase })).toThrow();
    }

    // Open-redirect paths rejected
    for (const badPath of ['//evil.test/steal', '/\\evil.test', '/../evil', '/reset?next=1', '/reset#a', 'reset']) {
      expect(() =>
        buildPasswordResetUrl(token, { baseUrl: 'https://crm.example.com', path: badPath }),
      ).toThrow(/Invalid password reset path/);
    }

    // Malformed token rejected
    expect(() =>
      buildPasswordResetUrl('short', { baseUrl: 'https://crm.example.com' }),
    ).toThrow(/Invalid password reset token format/);
  });

  it('disabled delivery adapter returns explicit disabled status without logging PII or tokens', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const disabled = createDisabledPasswordResetDelivery();
      const token = randomBytes(32).toString('base64url');
      const result = await disabled.deliver({
        email: 'secret.user@example.com',
        resetUrl: `https://crm.example.com/reset-password?token=${token}`,
        expiresAt: new Date(Date.now() + 86_400_000),
      });
      expect(result).toEqual({ status: 'disabled', provider: 'disabled' });
      expect(logSpy).not.toHaveBeenCalled();
      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});

describe('Login Part 3.3B — POST /api/auth/password-reset/request', () => {
  it('creates hashed reset record and delivers trusted URL for active user, rejects Host-header spoofing, and returns identical anti-enumeration responses for existing, nonexistent, and inactive users', async () => {
    const capture = createCapturePasswordResetDelivery();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const { server, url } = await startServer({
      passwordResetDelivery: capture,
      passwordResetBaseUrl: 'https://crm.trusted.example',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      passwordResetRequestEmailRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
    });

    try {
      // 1. Existing active user (with forged Host / X-Forwarded-Host headers that MUST be ignored)
      const resActive = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-host': 'evil.attacker.test',
        },
        body: JSON.stringify({ email: `  ${activeUser.email.toUpperCase()}  ` }),
      });
      expect(resActive.status).toBe(200);
      expect(resActive.headers.get('cache-control')).toBe('no-store');
      expect(resActive.headers.get('pragma')).toBe('no-cache');
      const bodyActive = (await resActive.json()) as { message: string };

      expect(capture.entries).toHaveLength(1);
      const delivered = capture.entries[0]!;
      expect(delivered.email).toBe(activeUser.email);
      const parsedResetUrl = new URL(delivered.resetUrl);
      expect(parsedResetUrl.origin).toBe('https://crm.trusted.example');
      expect(parsedResetUrl.pathname).toBe('/reset-password');
      const rawToken = parsedResetUrl.searchParams.get('token') ?? '';
      expect(Buffer.from(rawToken, 'base64url').byteLength).toBe(32);

      // Response never contains raw token or reset URL
      expect(JSON.stringify(bodyActive)).not.toContain(rawToken);
      expect(JSON.stringify(bodyActive)).not.toContain('reset-password');

      // PostgreSQL stores ONLY SHA-256 hash
      const dbRow = await adminPool.query<{ token_hash: string }>(
        `SELECT token_hash FROM public.auth_password_resets
          WHERE user_id = $1::uuid AND consumed_at IS NULL AND revoked_at IS NULL`,
        [activeUser.userId],
      );
      expect(dbRow.rowCount).toBe(1);
      expect(dbRow.rows[0]?.token_hash).toBe(hashRefreshToken(rawToken));
      expect(dbRow.rows[0]?.token_hash).not.toBe(rawToken);

      // 2. Nonexistent account -> exact same status & body, zero DB rows, delivery NOT invoked
      capture.clear();
      const missingEmail = `missing.${randomUUID().slice(0, 8)}@crm.local`;
      const resMissing = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: missingEmail }),
      });
      expect(resMissing.status).toBe(200);
      expect(resMissing.headers.get('cache-control')).toBe('no-store');
      const bodyMissing = (await resMissing.json()) as { message: string };
      expect(bodyMissing).toEqual(bodyActive);
      expect(capture.entries).toHaveLength(0);

      // 3. Inactive account -> exact same status & body, zero DB rows, delivery NOT invoked
      const resInactive = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: inactiveUser.email }),
      });
      expect(resInactive.status).toBe(200);
      expect(resInactive.headers.get('cache-control')).toBe('no-store');
      const bodyInactive = (await resInactive.json()) as { message: string };
      expect(bodyInactive).toEqual(bodyActive);
      expect(capture.entries).toHaveLength(0);

      const inactiveRows = await adminPool.query(
        'SELECT id FROM public.auth_password_resets WHERE user_id = $1::uuid',
        [inactiveUser.userId],
      );
      expect(inactiveRows.rowCount).toBe(0);

      // 4. Invalid email -> 400
      for (const badEmail of ['', 'not-an-email', 42, `${'a'.repeat(250)}@crm.local`]) {
        const badRes = await fetch(`${url}/api/auth/password-reset/request`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: badEmail }),
        });
        expect(badRes.status).toBe(400);
      }

      // 5. Logs never contain raw token, reset URL, or plaintext email
      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ]
        .map(String)
        .join('\n');
      expect(allLogs).not.toContain(rawToken);
      expect(allLogs).not.toContain(delivered.resetUrl);
      expect(allLogs).not.toContain(activeUser.email);
      expect(allLogs).not.toContain(missingEmail);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
      await new Promise((r) => server.close(r));
    }
  });

  it('enforces IP and per-email rate limiting identically for existing and nonexistent emails with Retry-After and zero DB/delivery work after limit', async () => {
    const capture = createCapturePasswordResetDelivery();
    const { server, url } = await startServer({
      passwordResetDelivery: capture,
      passwordResetBaseUrl: 'https://crm.trusted.example',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 4 }),
      passwordResetRequestEmailRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 1 }),
    });

    try {
      const targetUser = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const missingEmail = `rl.missing.${randomUUID().slice(0, 8)}@crm.local`;

      // 1st request for existing email -> 200, delivery invoked once
      const e1 = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: targetUser.email }),
      });
      expect(e1.status).toBe(200);
      expect(capture.entries).toHaveLength(1);

      // 2nd request for same existing email -> 429 + Retry-After, no new delivery or DB row
      const beforeCount = (
        await adminPool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM public.auth_password_resets WHERE user_id = $1::uuid',
          [targetUser.userId],
        )
      ).rows[0]?.cnt;

      const e2 = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: targetUser.email }),
      });
      expect(e2.status).toBe(429);
      expect(Number(e2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      expect(capture.entries).toHaveLength(1);
      const afterCount = (
        await adminPool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM public.auth_password_resets WHERE user_id = $1::uuid',
          [targetUser.userId],
        )
      ).rows[0]?.cnt;
      expect(afterCount).toBe(beforeCount);

      // Identical per-email limit behavior for nonexistent email (1st -> 200, 2nd -> 429)
      const m1 = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: missingEmail }),
      });
      expect(m1.status).toBe(200);

      const m2 = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: missingEmail }),
      });
      expect(m2.status).toBe(429);
      expect(Number(m2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // 5th total request from same IP (new email) trips IP limiter -> 429
      const ipBlocked = await fetch(`${url}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: `other.${randomUUID().slice(0, 8)}@crm.local` }),
      });
      expect(ipBlocked.status).toBe(429);
      expect(Number(ipBlocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });

  it('handles disabled delivery without creating DB rows, revokes newly created reset rows on failed/thrown delivery or URL error, and keeps logs sanitized (M-1 & L-1)', async () => {
    const uDisabled = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const uFailedResult = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const uThrown = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const uBadUrl = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const uUnrelated = await createAuthenticatedTestUser(authPool, A, 'STAFF');

    // Keep an active reset row for uUnrelated to prove revocation never touches another user's reset
    const unrelatedCapture = createCapturePasswordResetDelivery();
    const { server: unrelServer, url: unrelUrl } = await startServer({
      passwordResetDelivery: unrelatedCapture,
      passwordResetBaseUrl: 'https://crm.trusted.example',
    });
    try {
      const rUnrel = await fetch(`${unrelUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: uUnrelated.email }),
      });
      expect(rUnrel.status).toBe(200);
    } finally {
      await new Promise((r) => unrelServer.close(r));
    }

    // 1. Disabled delivery -> identical 200, ZERO reset rows created, sanitized event emitted
    const disabledEvents: PasswordResetOperationalEvent[] = [];
    const seenEmailKeys: string[] = [];
    const baseEmailLimiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 50 });
    const spyEmailLimiter = {
      check(key: string) {
        seenEmailKeys.push(key);
        return baseEmailLimiter.check(key);
      },
      reset() {
        baseEmailLimiter.reset();
      },
    };
    const { server: disServer, url: disUrl } = await startServer({
      passwordResetDelivery: createDisabledPasswordResetDelivery(),
      passwordResetBaseUrl: 'https://crm.trusted.example',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      passwordResetRequestEmailRateLimiter: spyEmailLimiter,
      onPasswordResetDeliveryEvent: (ev) => disabledEvents.push(ev),
    });

    // 2. Delivery returning { status: 'failed' } -> 200, newly created row revoked
    const failedResultEvents: PasswordResetOperationalEvent[] = [];
    const failedResultProvider: PasswordResetDelivery = {
      provider: 'fake-ses',
      async deliver() {
        return { status: 'failed', provider: 'fake-ses', errorCode: 'PROVIDER_REJECTED' };
      },
    };
    const { server: failResServer, url: failResUrl } = await startServer({
      passwordResetDelivery: failedResultProvider,
      passwordResetBaseUrl: 'https://crm.trusted.example',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      passwordResetRequestEmailRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      onPasswordResetDeliveryEvent: (ev) => failedResultEvents.push(ev),
    });

    // 3. Delivery throwing exception -> 200, newly created row revoked, raw error message never logged
    const thrownEvents: PasswordResetOperationalEvent[] = [];
    const throwingProvider: PasswordResetDelivery = {
      provider: 'fake-ses',
      async deliver(req) {
        const err = new Error(`Provider failure for ${req.email} link ${req.resetUrl}`) as Error & {
          code?: string;
        };
        err.code = 'SMTP_TIMEOUT';
        throw err;
      },
    };
    const { server: throwServer, url: throwUrl } = await startServer({
      passwordResetDelivery: throwingProvider,
      passwordResetBaseUrl: 'https://crm.trusted.example',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      passwordResetRequestEmailRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      onPasswordResetDeliveryEvent: (ev) => thrownEvents.push(ev),
    });

    // 4. URL construction failure after reset creation -> 200, newly created row revoked
    const badUrlEvents: PasswordResetOperationalEvent[] = [];
    const { server: badUrlServer, url: badUrlUrl } = await startServer({
      passwordResetDelivery: createCapturePasswordResetDelivery(),
      passwordResetBaseUrl: 'javascript:alert(1)',
      passwordResetRequestIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      passwordResetRequestEmailRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      onPasswordResetDeliveryEvent: (ev) => badUrlEvents.push(ev),
    });

    try {
      // A. Disabled delivery: 0 rows created in DB, identical 200 for existing and nonexistent
      const rDisExisting = await fetch(`${disUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: uDisabled.email }),
      });
      const rDisMissing = await fetch(`${disUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: `missing.${randomUUID().slice(0, 8)}@crm.local` }),
      });
      expect(rDisExisting.status).toBe(200);
      expect(rDisMissing.status).toBe(200);
      expect(await rDisExisting.json()).toEqual(await rDisMissing.json());

      const disRows = await adminPool.query(
        'SELECT id FROM public.auth_password_resets WHERE user_id = $1::uuid',
        [uDisabled.userId],
      );
      expect(disRows.rowCount).toBe(0);
      expect(disabledEvents[0]?.event).toBe('auth.password_reset.delivery_disabled');
      expect(JSON.stringify(disabledEvents)).not.toContain(uDisabled.email);

      // Verify L-1: email rate-limiter key is HMAC-SHA256 (neither plaintext email nor unkeyed SHA-256)
      expect(seenEmailKeys[0]).toMatch(/^email:[0-9a-f]{64}$/);
      expect(seenEmailKeys[0]).not.toContain(uDisabled.email);
      expect(seenEmailKeys[0]).not.toBe(`email:${hashRefreshToken(uDisabled.email)}`);

      // B. Delivery returns { status: 'failed' }: newly created row is revoked (0 active rows)
      const rFailRes = await fetch(`${failResUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: uFailedResult.email }),
      });
      expect(rFailRes.status).toBe(200);
      const failResRows = await adminPool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM public.auth_password_resets WHERE user_id = $1::uuid',
        [uFailedResult.userId],
      );
      expect(failResRows.rowCount).toBe(1);
      expect(failResRows.rows[0]?.revoked_at).not.toBeNull();
      expect(failedResultEvents).toHaveLength(1);
      expect(failedResultEvents[0]?.errorCode).toBe('PROVIDER_REJECTED');
      expect(JSON.stringify(failedResultEvents[0])).not.toContain(uFailedResult.email);

      // C. Delivery throws exception: newly created row is revoked (0 active rows), no raw error/PII
      const rThrow = await fetch(`${throwUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: uThrown.email }),
      });
      expect(rThrow.status).toBe(200);
      const throwRows = await adminPool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM public.auth_password_resets WHERE user_id = $1::uuid',
        [uThrown.userId],
      );
      expect(throwRows.rowCount).toBe(1);
      expect(throwRows.rows[0]?.revoked_at).not.toBeNull();
      expect(thrownEvents).toHaveLength(1);
      expect(thrownEvents[0]?.errorCode).toBe('SMTP_TIMEOUT');
      const serializedThrow = JSON.stringify(thrownEvents[0]);
      expect(serializedThrow).not.toContain(uThrown.email);
      expect(serializedThrow).not.toContain('reset-password');
      expect(serializedThrow).not.toContain('Provider failure');

      // D. URL construction failure after reset creation: newly created row is revoked (0 active rows)
      const rBadUrl = await fetch(`${badUrlUrl}/api/auth/password-reset/request`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: uBadUrl.email }),
      });
      expect(rBadUrl.status).toBe(200);
      const badUrlRows = await adminPool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM public.auth_password_resets WHERE user_id = $1::uuid',
        [uBadUrl.userId],
      );
      expect(badUrlRows.rowCount).toBe(1);
      expect(badUrlRows.rows[0]?.revoked_at).not.toBeNull();
      expect(badUrlEvents[0]?.errorCode).toBe('INVALID_RESET_BASE_URL');

      // E. Unrelated user's active reset row remains untouched (not revoked)
      const unrelActive = await adminPool.query(
        `SELECT id FROM public.auth_password_resets
          WHERE user_id = $1::uuid AND consumed_at IS NULL AND revoked_at IS NULL`,
        [uUnrelated.userId],
      );
      expect(unrelActive.rowCount).toBe(1);
    } finally {
      await Promise.all([
        new Promise((r) => disServer.close(r)),
        new Promise((r) => failResServer.close(r)),
        new Promise((r) => throwServer.close(r)),
        new Promise((r) => badUrlServer.close(r)),
      ]);
    }
  });
});
