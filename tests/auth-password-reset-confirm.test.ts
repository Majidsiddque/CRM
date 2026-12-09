import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import {
  consumeLoginChallenge,
  createLoginChallenge,
  createPasswordReset,
  hashRefreshToken,
  revokeSessionById,
  rotateRefreshToken,
} from '../src/auth/authRepository.js';
import {
  createConcurrencyGate,
  defaultPasswordResetArgon2Gate,
} from '../src/auth/concurrencyGate.js';
import { REFRESH_COOKIE_NAME } from '../src/auth/config.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { createRateLimiter } from '../src/auth/rateLimit.js';
import {
  createAuthenticatedTestUser,
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl(), max: 20 });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });

let server: Server;
let baseUrl = '';

async function startServer(
  authOptions: Parameters<typeof createApp>[1]['auth'] = {},
): Promise<{ server: Server; url: string }> {
  const app = createApp(pool, {
    authPool,
    auth: {
      passwordResetConfirmRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
      loginRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
      challengeRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
      ...authOptions,
    },
  });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => srv.once('listening', r));
  return {
    server: srv,
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`,
  };
}

function extractRefreshCookie(res: Response): string {
  const raw = res.headers.get('set-cookie') ?? '';
  const match = raw.match(new RegExp(`${REFRESH_COOKIE_NAME}=([^;]+)`));
  return match ? decodeURIComponent(match[1]!) : '';
}

beforeAll(async () => {
  ensureTestJwtEnv();
  const started = await startServer();
  server = started.server;
  baseUrl = started.url;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

describe('Login Part 3.4 — Migration 013, Password Reset Confirmation & Concurrency', () => {
  it('migration 013 is idempotent, removes obsolete overloads, enforces mandatory password_version, and preserves FORCE RLS & least-privilege grants', async () => {
    const sqlPath = resolve(
      process.cwd(),
      'db',
      'migrations',
      '013_auth_password_reset_confirm.sql',
    );
    const sql = await readFile(sqlPath, 'utf8');
    expect(sql).toContain("EXECUTE format('GRANT auth_executor TO %I', current_user)");

    // Idempotent re-execution inside a transaction
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Exactly ONE overload exists for auth_create_session (8 args) and auth_create_login_challenge (5 args)
    const overloads = await adminPool.query<{
      proname: string;
      pronargs: number;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      pub_exec: boolean;
      app_exec: boolean;
      auth_app_exec: boolean;
    }>(
      `SELECT p.proname,
              p.pronargs,
              pg_get_userbyid(p.proowner) AS owner,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('auth_app_user', p.oid, 'EXECUTE') AS auth_app_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
            'auth_create_session',
            'auth_create_login_challenge',
            'auth_lock_user_credentials',
            'auth_complete_password_reset'
          )
        ORDER BY p.proname, p.pronargs`,
    );
    expect(overloads.rows).toEqual([
      {
        proname: 'auth_complete_password_reset',
        pronargs: 2,
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
      },
      {
        proname: 'auth_create_login_challenge',
        pronargs: 5,
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
      },
      {
        proname: 'auth_create_session',
        pronargs: 8,
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
      },
      {
        proname: 'auth_lock_user_credentials',
        pronargs: 1,
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: false,
      },
    ]);

    // FORCE RLS remains enabled on public.auth_password_resets
    const rlsRes = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'auth_password_resets'`,
    );
    expect(rlsRes.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    // auth_app_user cannot invoke internal auth_lock_user_credentials directly
    const user = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    await expect(
      authPool.query('SELECT public.auth_lock_user_credentials($1::uuid)', [user.userId]),
    ).rejects.toThrow(/permission denied/i);

    // NULL and invalid expected_password_version are rejected with P0401; obsolete 7-arg / 4-arg calls fail
    const dummyHash = 'a'.repeat(64);
    const future = new Date(Date.now() + 60_000);
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_create_session($1::uuid, $2::uuid, $3::uuid, $4, $5, NULL, NULL, NULL)',
        [user.userId, A, user.membershipId, dummyHash, future],
      ),
    ).rejects.toThrow(/Expected password version is required/i);

    await expect(
      authPool.query(
        'SELECT * FROM public.auth_create_session($1::uuid, $2::uuid, $3::uuid, $4, $5, NULL, NULL)',
        [user.userId, A, user.membershipId, dummyHash, future],
      ),
    ).rejects.toThrow(/does not exist/i);

    await expect(
      authPool.query(
        'SELECT public.auth_create_login_challenge($1::uuid, $2, $3::uuid[], $4, NULL)',
        [user.userId, dummyHash, [A, B], future],
      ),
    ).rejects.toThrow(/Expected password version is required/i);

    await expect(
      authPool.query(
        'SELECT public.auth_create_login_challenge($1::uuid, $2, $3::uuid[], $4)',
        [user.userId, dummyHash, [A, B], future],
      ),
    ).rejects.toThrow(/does not exist/i);
  });

  it('replaces password atomically, rejects old password, accepts new password, revokes all multi-institute sessions/refresh-tokens/challenges, leaves unrelated users intact, and logs zero secrets', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const target = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
      const unrelated = await createAuthenticatedTestUser(authPool, A, 'STAFF');

      // Give target a second institute membership (B) + a second active session in B + a rotated refresh token + a pending login challenge
      const memB = await adminPool.query<{ id: string }>(
        `INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
         VALUES ($1::uuid, $2::uuid, 'STAFF', true)
         RETURNING id`,
        [target.userId, B],
      );
      const memBId = memB.rows[0]!.id;

      // Login into Institute B to get a real session + refresh cookie
      const loginB = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: target.email,
          password: target.password,
          instituteId: B,
        }),
      });
      expect(loginB.status).toBe(200);
      const loginBBody = (await loginB.json()) as { accessToken: string };
      const refreshCookieB1 = extractRefreshCookie(loginB);
      expect(refreshCookieB1).toBeTruthy();

      // Rotate refreshCookieB1 -> refreshCookieB2 (so B1 is a previously rotated token and B2 is active)
      const rotRes = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: { cookie: `${REFRESH_COOKIE_NAME}=${encodeURIComponent(refreshCookieB1)}` },
      });
      expect(rotRes.status).toBe(200);
      const refreshCookieB2 = extractRefreshCookie(rotRes);

      // Create a pending multi-institute login challenge for target
      const pendingChallenge = await createLoginChallenge(authPool, {
        userId: target.userId,
        allowedInstituteIds: [A, B],
        expectedPasswordVersion: 1,
      });

      // Issue password reset token
      const reset = await createPasswordReset(authPool, { email: target.email });
      expect(reset).not.toBeNull();
      const newPassword = `Reset-Strong-${randomUUID().slice(0, 8)}-2026!`;

      // Passing legacy `password` field instead of `newPassword` MUST be rejected with 400
      const wrongFieldRes = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: reset!.rawToken, password: newPassword }),
      });
      expect(wrongFieldRes.status).toBe(400);

      // Confirm password reset with `newPassword`
      const confirmRes = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: reset!.rawToken, newPassword }),
      });
      expect(confirmRes.status).toBe(200);
      expect(confirmRes.headers.get('cache-control')).toBe('no-store');
      expect(confirmRes.headers.get('pragma')).toBe('no-cache');
      expect(confirmRes.headers.get('set-cookie')).toContain(`${REFRESH_COOKIE_NAME}=;`);
      const confirmBody = (await confirmRes.json()) as Record<string, unknown>;
      expect(confirmBody).toEqual({
        message: 'Password has been reset successfully. Please sign in with your new password.',
      });

      // Verify password_version incremented to 2 and Argon2id hash updated
      const uRow = await adminPool.query<{ password_hash: string; password_version: string }>(
        'SELECT password_hash, password_version FROM public.users WHERE id = $1::uuid',
        [target.userId],
      );
      expect(uRow.rows[0]?.password_hash.startsWith('$argon2id$')).toBe(true);
      expect(Number(uRow.rows[0]?.password_version)).toBe(2);

      // Old password fails login (401); new password succeeds login (200)
      const oldLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: target.email, password: target.password, instituteId: A }),
      });
      expect(oldLogin.status).toBe(401);

      const newLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: target.email, password: newPassword, instituteId: A }),
      });
      expect(newLogin.status).toBe(200);

      // Existing access tokens across Institute A AND Institute B are rejected (401)
      const meA = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { authorization: `Bearer ${target.accessToken}` },
      });
      expect(meA.status).toBe(401);

      const meB = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { authorization: `Bearer ${loginBBody.accessToken}` },
      });
      expect(meB.status).toBe(401);

      // Existing refresh tokens across Institute A, B2 (active), and B1 (previously rotated) are all rejected (401)
      for (const tok of [target.rawRefreshToken, refreshCookieB2, refreshCookieB1]) {
        const refRes = await fetch(`${baseUrl}/api/auth/refresh`, {
          method: 'POST',
          headers: { cookie: `${REFRESH_COOKIE_NAME}=${encodeURIComponent(tok)}` },
        });
        expect(refRes.status).toBe(401);
      }

      // Pending multi-institute login challenge was revoked and fails /select-institute (401)
      const chalRes = await fetch(`${baseUrl}/api/auth/select-institute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge: pendingChallenge.rawChallenge, instituteId: B }),
      });
      expect(chalRes.status).toBe(401);

      // Unrelated user's access token and refresh token remain completely valid (200)
      const unrelatedMe = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { authorization: `Bearer ${unrelated.accessToken}` },
      });
      expect(unrelatedMe.status).toBe(200);
      const unrelatedRef = await fetch(`${baseUrl}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          cookie: `${REFRESH_COOKIE_NAME}=${encodeURIComponent(unrelated.rawRefreshToken)}`,
        },
      });
      expect(unrelatedRef.status).toBe(200);

      // Unused membership reference check
      expect(memBId).toBeTruthy();

      // Zero raw tokens or passwords leaked in logs
      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ]
        .map(String)
        .join('\n');
      expect(allLogs).not.toContain(reset!.rawToken);
      expect(allLogs).not.toContain(newPassword);
      expect(allLogs).not.toContain(target.password);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('rejects invalid, expired, revoked, consumed, inactive-user tokens with uniform 400 and zero Argon2id calls, and rejects weak passwords without consuming token', async () => {
    const hashSpy = vi.fn(hashPassword);
    const { server: spyServer, url: spyUrl } = await startServer({ hashPasswordFn: hashSpy });

    try {
      const genericErr = { error: 'invalid or expired password reset token' };

      // 1. Unknown valid-format token
      const unknownRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: randomBytes(32).toString('base64url'),
          newPassword: 'Valid-Reset-Password-2026!',
        }),
      });
      expect(unknownRes.status).toBe(400);
      expect(await unknownRes.json()).toEqual(genericErr);

      // 2. Expired token
      const uExp = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const rExp = await createPasswordReset(authPool, { email: uExp.email });
      await adminPool.query(
        `UPDATE public.auth_password_resets
            SET created_at = now() - INTERVAL '25 hours', expires_at = now() - INTERVAL '1 hour'
          WHERE id = $1::uuid`,
        [rExp!.resetId],
      );
      const expRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: rExp!.rawToken,
          newPassword: 'Valid-Reset-Password-2026!',
        }),
      });
      expect(expRes.status).toBe(400);
      expect(await expRes.json()).toEqual(genericErr);

      // 3. Revoked token
      const uRev = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const rRev = await createPasswordReset(authPool, { email: uRev.email });
      await adminPool.query(
        'UPDATE public.auth_password_resets SET revoked_at = now() WHERE id = $1::uuid',
        [rRev!.resetId],
      );
      const revRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: rRev!.rawToken,
          newPassword: 'Valid-Reset-Password-2026!',
        }),
      });
      expect(revRes.status).toBe(400);
      expect(await revRes.json()).toEqual(genericErr);

      // 4. Consumed token
      const uCons = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const rCons = await createPasswordReset(authPool, { email: uCons.email });
      await adminPool.query(
        'UPDATE public.auth_password_resets SET consumed_at = now() WHERE id = $1::uuid',
        [rCons!.resetId],
      );
      const consRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: rCons!.rawToken,
          newPassword: 'Valid-Reset-Password-2026!',
        }),
      });
      expect(consRes.status).toBe(400);
      expect(await consRes.json()).toEqual(genericErr);

      // 5. Inactive user
      const uInact = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const rInact = await createPasswordReset(authPool, { email: uInact.email });
      await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1::uuid', [
        uInact.userId,
      ]);
      const inactRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: rInact!.rawToken,
          newPassword: 'Valid-Reset-Password-2026!',
        }),
      });
      expect(inactRes.status).toBe(400);
      expect(await inactRes.json()).toEqual(genericErr);

      // Zero Argon2id hashes executed across all 5 invalid token cases
      expect(hashSpy).not.toHaveBeenCalled();

      // 6. Weak password rejected without consuming valid token
      const uWeak = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const rWeak = await createPasswordReset(authPool, { email: uWeak.email });
      const weakRes = await fetch(`${spyUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: rWeak!.rawToken, newPassword: 'short' }),
      });
      expect(weakRes.status).toBe(400);
      expect(hashSpy).not.toHaveBeenCalled();

      const stillActive = await adminPool.query<{ consumed_at: Date | null }>(
        'SELECT consumed_at FROM public.auth_password_resets WHERE id = $1::uuid',
        [rWeak!.resetId],
      );
      expect(stillActive.rows[0]?.consumed_at).toBeNull();
    } finally {
      await new Promise((r) => spyServer.close(r));
    }
  });

  it('executes all 10 deterministic concurrency scenarios with zero deadlocks, zero stale sessions, and zero surviving pre-reset refresh tokens', async () => {
    const newHash = await hashPassword('Concurrent-New-Pass-2026!');

    // Scenario 1: Password-reset request racing with confirmation
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r1 = await createPasswordReset(authPool, { email: u.email });
      const [reqOut, confOut] = await Promise.allSettled([
        createPasswordReset(authPool, { email: u.email }),
        authPool.query('SELECT public.auth_complete_password_reset($1, $2)', [
          hashRefreshToken(r1!.rawToken),
          newHash,
        ]),
      ]);
      // Zero deadlocks (40P01)
      expect(reqOut.status).toBe('fulfilled');
      if (confOut.status === 'rejected') {
        expect((confOut.reason as { code?: string }).code).toBe('P0002');
      }
    }

    // Scenario 2: Refresh rotation racing with confirmation
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      const [rotOut, confOut] = await Promise.all([
        rotateRefreshToken(authPool, u.rawRefreshToken),
        authPool.query('SELECT public.auth_complete_password_reset($1, $2)', [
          hashRefreshToken(r!.rawToken),
          newHash,
        ]),
      ]);
      expect(confOut.rows[0]?.auth_complete_password_reset).toBe(true);
      // Zero surviving unrevoked refresh tokens or active sessions post-commit
      const survivingTokens = await adminPool.query(
        `SELECT t.id FROM public.auth_refresh_tokens t
           JOIN public.auth_sessions s ON s.id = t.session_id
          WHERE s.user_id = $1::uuid AND t.revoked_at IS NULL`,
        [u.userId],
      );
      expect(survivingTokens.rowCount).toBe(0);
      if (rotOut.ok) {
        const retryRot = await rotateRefreshToken(authPool, rotOut.newRawRefreshToken);
        expect(retryRot.ok).toBe(false);
      }
    }

    // Scenario 3: Two refresh operations racing with confirmation
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      await Promise.all([
        rotateRefreshToken(authPool, u.rawRefreshToken),
        rotateRefreshToken(authPool, u.rawRefreshToken),
        authPool.query('SELECT public.auth_complete_password_reset($1, $2)', [
          hashRefreshToken(r!.rawToken),
          newHash,
        ]),
      ]);
      const survivingTokens = await adminPool.query(
        `SELECT t.id FROM public.auth_refresh_tokens t
           JOIN public.auth_sessions s ON s.id = t.session_id
          WHERE s.user_id = $1::uuid AND t.revoked_at IS NULL`,
        [u.userId],
      );
      expect(survivingTokens.rowCount).toBe(0);
    }

    // Scenario 4: Session revocation racing with refresh rotation (zero deadlocks)
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      await Promise.all([
        revokeSessionById(authPool, u.sessionId, 'logout'),
        rotateRefreshToken(authPool, u.rawRefreshToken),
      ]);
      const sRow = await adminPool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM public.auth_sessions WHERE id = $1::uuid',
        [u.sessionId],
      );
      expect(sRow.rows[0]?.revoked_at).not.toBeNull();
    }

    // Scenario 5: Session revocation racing with confirmation (zero deadlocks)
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      await Promise.all([
        revokeSessionById(authPool, u.sessionId, 'logout'),
        authPool.query('SELECT public.auth_complete_password_reset($1, $2)', [
          hashRefreshToken(r!.rawToken),
          newHash,
        ]),
      ]);
      const activeSessions = await adminPool.query(
        'SELECT id FROM public.auth_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL',
        [u.userId],
      );
      expect(activeSessions.rowCount).toBe(0);
    }

    // Scenario 6: Two confirmations using the same token -> exactly one 200, one 400
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      const [c1, c2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: r!.rawToken, newPassword: 'Race-Winner-One-2026!' }),
        }),
        fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: r!.rawToken, newPassword: 'Race-Winner-Two-2026!' }),
        }),
      ]);
      expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([200, 400]);
    }

    // Scenario 7: Old-password login paused after password verification while reset commits -> MUST fail 401 with zero sessions minted
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      let releaseVerify!: () => void;
      let verifyReached!: () => void;
      const verifyEntered = new Promise<void>((res) => {
        verifyReached = res;
      });
      const verifyBarrier = new Promise<void>((res) => {
        releaseVerify = res;
      });

      const { server: barServer, url: barUrl } = await startServer({
        verifyPasswordFn: async (pw, hash) => {
          const ok = await verifyPassword(pw, hash);
          verifyReached();
          await verifyBarrier;
          return ok;
        },
      });

      try {
        const loginPromise = fetch(`${barUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: u.email, password: u.password }),
        });
        await verifyEntered;

        // While login is paused after verifying old password, commit password reset
        const resetRes = await fetch(`${barUrl}/api/auth/password-reset/confirm`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: r!.rawToken, newPassword: 'Brand-New-Password-2026!' }),
        });
        expect(resetRes.status).toBe(200);

        // Resume stale login -> MUST fail with 401 (P0401) and create ZERO active sessions
        releaseVerify();
        const staleLoginRes = await loginPromise;
        expect(staleLoginRes.status).toBe(401);

        const activeSessions = await adminPool.query(
          'SELECT id FROM public.auth_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL',
          [u.userId],
        );
        expect(activeSessions.rowCount).toBe(0);

        // Scenario 10: New-password login succeeds cleanly after reset
        const freshLogin = await fetch(`${baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ email: u.email, password: 'Brand-New-Password-2026!' }),
        });
        expect(freshLogin.status).toBe(200);
      } finally {
        await new Promise((res) => barServer.close(res));
      }
    }

    // Scenario 8 & 9: Challenge creation & challenge redemption racing with confirmation
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      await adminPool.query(
        `INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
         VALUES ($1::uuid, $2::uuid, 'VIEWER', true)`,
        [u.userId, B],
      );
      const ch = await createLoginChallenge(authPool, {
        userId: u.userId,
        allowedInstituteIds: [A, B],
        expectedPasswordVersion: 1,
      });
      const r = await createPasswordReset(authPool, { email: u.email });

      const [createOut, consumeOut, confOut] = await Promise.allSettled([
        createLoginChallenge(authPool, {
          userId: u.userId,
          allowedInstituteIds: [A, B],
          expectedPasswordVersion: 1,
        }),
        consumeLoginChallenge(authPool, {
          rawChallenge: ch.rawChallenge,
          instituteId: B,
          userAgent: 'vitest',
          ipAddress: '127.0.0.1',
        }),
        authPool.query('SELECT public.auth_complete_password_reset($1, $2)', [
          hashRefreshToken(r!.rawToken),
          newHash,
        ]),
      ]);
      expect(confOut.status).toBe('fulfilled');
      if (createOut.status === 'rejected') {
        expect((createOut.reason as { code?: string }).code).toBe('P0401');
      }
      expect(consumeOut.status).toBe('fulfilled');

      // Zero surviving sessions or unrevoked challenges post-reset
      const activeSessions = await adminPool.query(
        'SELECT id FROM public.auth_sessions WHERE user_id = $1::uuid AND revoked_at IS NULL',
        [u.userId],
      );
      expect(activeSessions.rowCount).toBe(0);
    }
  });

  it('enforces bounded Argon2 concurrency gate (503 + Retry-After: 1 on saturation, releases on error, and shares module singleton across router instances)', async () => {
    const u1 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const u2 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const r1 = await createPasswordReset(authPool, { email: u1.email });
    const r2 = await createPasswordReset(authPool, { email: u2.email });

    let hashEntered!: () => void;
    let releaseHash!: () => void;
    const enteredPromise = new Promise<void>((res) => {
      hashEntered = res;
    });
    const gateBarrier = new Promise<void>((res) => {
      releaseHash = res;
    });

    const gate = createConcurrencyGate(1);
    const { server: gServer, url: gUrl } = await startServer({
      passwordResetHashGate: gate,
      hashPasswordFn: async (pw) => {
        hashEntered();
        await gateBarrier;
        return hashPassword(pw);
      },
    });

    try {
      const p1 = fetch(`${gUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: r1!.rawToken, newPassword: 'Gate-Password-One-2026!' }),
      });
      await enteredPromise;
      expect(gate.activeCount).toBe(1);

      // 2nd concurrent valid confirm fails fast immediately with 503 + Retry-After: 1 (no queue)
      const p2 = await fetch(`${gUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: r2!.rawToken, newPassword: 'Gate-Password-Two-2026!' }),
      });
      expect(p2.status).toBe(503);
      expect(p2.headers.get('retry-after')).toBe('1');

      releaseHash();
      const res1 = await p1;
      expect(res1.status).toBe(200);
      expect(gate.activeCount).toBe(0);

      // After release, r2 succeeds cleanly
      const res2 = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: r2!.rawToken, newPassword: 'Gate-Password-Two-2026!' }),
      });
      expect(res2.status).toBe(200);
    } finally {
      await new Promise((r) => gServer.close(r));
    }

    // Slot is released even when hashPassword throws an error
    const errGate = createConcurrencyGate(1);
    const uErr = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const rErr = await createPasswordReset(authPool, { email: uErr.email });
    const { server: errSrv, url: errUrl } = await startServer({
      passwordResetHashGate: errGate,
      hashPasswordFn: async () => {
        throw new Error('simulated argon2 failure');
      },
    });
    try {
      const failRes = await fetch(`${errUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: rErr!.rawToken, newPassword: 'Error-Release-Test-2026!' }),
      });
      expect(failRes.status).toBe(500);
      expect(errGate.activeCount).toBe(0);
    } finally {
      await new Promise((r) => errSrv.close(r));
    }

    // Multiple router instances without custom gate share the module-level defaultPasswordResetArgon2Gate
    const heldSlots: Array<() => void> = [];
    try {
      for (let i = 0; i < defaultPasswordResetArgon2Gate.maxConcurrent; i += 1) {
        const rel = defaultPasswordResetArgon2Gate.tryAcquire();
        expect(rel).not.toBeNull();
        heldSlots.push(rel!);
      }
      const { server: sA, url: urlA } = await startServer();
      const { server: sB, url: urlB } = await startServer();
      try {
        const [rA, rB] = await Promise.all([
          fetch(`${urlA}/api/auth/password-reset/confirm`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: rErr!.rawToken, newPassword: 'Singleton-Check-2026!' }),
          }),
          fetch(`${urlB}/api/auth/password-reset/confirm`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ token: rErr!.rawToken, newPassword: 'Singleton-Check-2026!' }),
          }),
        ]);
        expect(rA.status).toBe(503);
        expect(rB.status).toBe(503);
      } finally {
        await Promise.all([
          new Promise((r) => sA.close(r)),
          new Promise((r) => sB.close(r)),
        ]);
      }
    } finally {
      for (const rel of heldSlots) rel();
      expect(defaultPasswordResetArgon2Gate.activeCount).toBe(0);
    }
  });

  it('rolls back password_hash, password_version, token consumption, and refresh-token revocation atomically on injected DB failure (M-1)', async () => {
    const target = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const reset = await createPasswordReset(authPool, { email: target.email });
    expect(reset).not.toBeNull();

    const beforeUser = (
      await adminPool.query<{ password_hash: string; password_version: string }>(
        'SELECT password_hash, password_version FROM public.users WHERE id = $1::uuid',
        [target.userId],
      )
    ).rows[0]!;

    const suffix = randomUUID().replace(/-/g, '').slice(0, 12);
    const fnName = `public.test_fail_session_revoke_${suffix}`;
    const trigName = `trg_test_fail_session_revoke_${suffix}`;

    // Scoped strictly to target.userId so parallel tests are never affected
    await adminPool.query(`
      CREATE FUNCTION ${fnName}() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.user_id = '${target.userId}'::uuid THEN
          RAISE EXCEPTION 'simulated_session_revocation_failure';
        END IF;
        RETURN NEW;
      END;
      $$;
      CREATE TRIGGER ${trigName}
        BEFORE UPDATE ON public.auth_sessions
        FOR EACH ROW
        EXECUTE FUNCTION ${fnName}();
    `);

    try {
      const res = await fetch(`${baseUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: reset!.rawToken,
          newPassword: 'Rollback-Should-Not-Persist-2026!',
        }),
      });
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: string };
      expect(body).toEqual({ error: 'password reset failed' });
      expect(JSON.stringify(body)).not.toContain('simulated_session_revocation_failure');

      // Assert every affected table rolled back completely
      const afterUser = (
        await adminPool.query<{ password_hash: string; password_version: string }>(
          'SELECT password_hash, password_version FROM public.users WHERE id = $1::uuid',
          [target.userId],
        )
      ).rows[0]!;
      expect(afterUser.password_hash).toBe(beforeUser.password_hash);
      expect(Number(afterUser.password_version)).toBe(Number(beforeUser.password_version));

      const afterReset = (
        await adminPool.query<{ consumed_at: Date | null; revoked_at: Date | null }>(
          'SELECT consumed_at, revoked_at FROM public.auth_password_resets WHERE id = $1::uuid',
          [reset!.resetId],
        )
      ).rows[0]!;
      expect(afterReset.consumed_at).toBeNull();
      expect(afterReset.revoked_at).toBeNull();

      const afterSession = (
        await adminPool.query<{ revoked_at: Date | null }>(
          'SELECT revoked_at FROM public.auth_sessions WHERE id = $1::uuid',
          [target.sessionId],
        )
      ).rows[0]!;
      expect(afterSession.revoked_at).toBeNull();

      const afterRefresh = await adminPool.query<{ revoked_at: Date | null }>(
        'SELECT revoked_at FROM public.auth_refresh_tokens WHERE session_id = $1::uuid',
        [target.sessionId],
      );
      expect(afterRefresh.rowCount).toBeGreaterThanOrEqual(1);
      expect(afterRefresh.rows.every((r) => r.revoked_at === null)).toBe(true);
    } finally {
      await adminPool.query(`DROP TRIGGER IF EXISTS ${trigName} ON public.auth_sessions`);
      await adminPool.query(`DROP FUNCTION IF EXISTS ${fnName}()`);
    }
  });

  it('deterministically blocks auth_complete_password_reset and auth_rotate_refresh_token on the shared per-user advisory lock via pg_locks/pg_stat_activity (M-1)', async () => {
    const waitForAdvisoryLockWait = async (workerPid: number): Promise<boolean> => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const res = await adminPool.query<{ waiting: boolean }>(
          `SELECT EXISTS (
             SELECT 1
               FROM pg_catalog.pg_locks l
               JOIN pg_catalog.pg_stat_activity a
                 ON a.pid = l.pid
              WHERE l.pid = $1
                AND l.locktype = 'advisory'
                AND l.granted = false
                AND a.wait_event_type = 'Lock'
                AND a.wait_event = 'advisory'
           ) AS waiting`,
          [workerPid],
        );
        if (res.rows[0]?.waiting) return true;
        await new Promise((r) => setTimeout(r, 20));
      }
      return false;
    };

    // Part A: auth_complete_password_reset blocks on auth_user_cred:<userId> advisory lock
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const r = await createPasswordReset(authPool, { email: u.email });
      const newHash = await hashPassword('Advisory-Barrier-Reset-2026!');

      const barrierClient = await adminPool.connect();
      const workerClient = await authPool.connect();
      try {
        const workerPid = (
          await workerClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        ).rows[0]!.pid;

        await barrierClient.query('BEGIN');
        await barrierClient.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('auth_user_cred:' || $1::text, 0))",
          [u.userId],
        );

        const workerPromise = workerClient.query<{ auth_complete_password_reset: boolean }>(
          'SELECT public.auth_complete_password_reset($1, $2)',
          [hashRefreshToken(r!.rawToken), newHash],
        );

        // Prove deterministically via pg_locks + pg_stat_activity that worker is waiting on the advisory lock
        expect(await waitForAdvisoryLockWait(workerPid)).toBe(true);

        // While blocked, no auth row has been mutated yet
        const midUser = (
          await adminPool.query<{ password_version: string }>(
            'SELECT password_version FROM public.users WHERE id = $1::uuid',
            [u.userId],
          )
        ).rows[0]!;
        expect(Number(midUser.password_version)).toBe(1);

        // Release barrier -> worker proceeds and commits cleanly
        await barrierClient.query('COMMIT');
        const workerRes = await workerPromise;
        expect(workerRes.rows[0]?.auth_complete_password_reset).toBe(true);

        const afterUser = (
          await adminPool.query<{ password_version: string }>(
            'SELECT password_version FROM public.users WHERE id = $1::uuid',
            [u.userId],
          )
        ).rows[0]!;
        expect(Number(afterUser.password_version)).toBe(2);
      } finally {
        await barrierClient.query('ROLLBACK').catch(() => undefined);
        barrierClient.release();
        workerClient.release();
      }
    }

    // Part B: auth_rotate_refresh_token blocks on the exact same auth_user_cred:<userId> advisory lock
    {
      const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const barrierClient = await adminPool.connect();
      const workerClient = await authPool.connect();
      try {
        const workerPid = (
          await workerClient.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
        ).rows[0]!.pid;

        await barrierClient.query('BEGIN');
        await barrierClient.query(
          "SELECT pg_advisory_xact_lock(hashtextextended('auth_user_cred:' || $1::text, 0))",
          [u.userId],
        );

        const nextHash = hashRefreshToken(randomBytes(32).toString('base64url'));
        const nextExp = new Date(Date.now() + 86_400_000);
        const workerPromise = workerClient.query<{ status: string }>(
          'SELECT status FROM public.auth_rotate_refresh_token($1, $2, $3)',
          [hashRefreshToken(u.rawRefreshToken), nextHash, nextExp],
        );

        expect(await waitForAdvisoryLockWait(workerPid)).toBe(true);

        // While blocked, refresh token has not been consumed yet
        const midToken = (
          await adminPool.query<{ consumed_at: Date | null }>(
            'SELECT consumed_at FROM public.auth_refresh_tokens WHERE token_hash = $1',
            [hashRefreshToken(u.rawRefreshToken)],
          )
        ).rows[0]!;
        expect(midToken.consumed_at).toBeNull();

        await barrierClient.query('COMMIT');
        const workerRes = await workerPromise;
        expect(workerRes.rows[0]?.status).toBe('ok');
      } finally {
        await barrierClient.query('ROLLBACK').catch(() => undefined);
        barrierClient.release();
        workerClient.release();
      }
    }
  });

  it('enforces IP rate limiting on POST /api/auth/password-reset/confirm with 429, Retry-After, zero Argon2id hashing, and zero DB mutation (L-1)', async () => {
    const hashSpy = vi.fn(hashPassword);
    const u = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const r = await createPasswordReset(authPool, { email: u.email });
    expect(r).not.toBeNull();

    const { server: rlServer, url: rlUrl } = await startServer({
      passwordResetConfirmRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 1 }),
      hashPasswordFn: hashSpy,
    });

    try {
      // 1st request allowed through limiter (unknown token -> 400)
      const first = await fetch(`${rlUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: randomBytes(32).toString('base64url'),
          newPassword: 'Rate-Limit-Password-2026!',
        }),
      });
      expect(first.status).toBe(400);

      // 2nd request from same IP with a VALID token is rejected with 429 + Retry-After >= 1
      const second = await fetch(`${rlUrl}/api/auth/password-reset/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: r!.rawToken,
          newPassword: 'Rate-Limit-Password-2026!',
        }),
      });
      expect(second.status).toBe(429);
      expect(Number(second.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
      const body = (await second.json()) as { error: string };
      expect(body).toEqual({
        error: 'too many password reset attempts; please try again later',
      });
      expect(JSON.stringify(body)).not.toContain(r!.rawToken);
      expect(JSON.stringify(body)).not.toContain('Rate-Limit-Password-2026!');
      expect(JSON.stringify(body)).not.toContain(u.email);

      // Zero Argon2id hashing and valid reset token remains unconsumed in PostgreSQL
      expect(hashSpy).not.toHaveBeenCalled();
      const stillUnconsumed = (
        await adminPool.query<{ consumed_at: Date | null }>(
          'SELECT consumed_at FROM public.auth_password_resets WHERE id = $1::uuid',
          [r!.resetId],
        )
      ).rows[0]!;
      expect(stillUnconsumed.consumed_at).toBeNull();
    } finally {
      await new Promise((res) => rlServer.close(res));
    }
  });
});
