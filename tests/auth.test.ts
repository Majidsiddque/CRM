import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { SignJWT } from 'jose';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { getAuthJwtConfig } from '../src/auth/config.js';
import { getAuthDatabaseUrl } from '../src/auth/authPool.js';
import {
  createInstituteUser,
  hashRefreshToken,
} from '../src/auth/authRepository.js';
import { parseCookies } from '../src/auth/cookies.js';
import { signAccessToken, verifyAccessToken } from '../src/auth/jwt.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import { createRateLimiter } from '../src/auth/rateLimit.js';
import { sanitizeUrlForStorage } from '../src/punches.js';
import {
  bootstrapFirstAdmin,
  validateBootstrapAdminEnv,
} from '../scripts/bootstrap-admin.mjs';
import {
  createAuthenticatedTestUser,
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
  seedTestInstituteUser,
  TEST_JWT_SECRET,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
// Privileged test-only pool (never used by the Express app) for test setup/assertions
// that require direct access to auth tables after migrations 005/006.
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });
const rateLimiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 5 });

let server: Server;
let base = '';

function extractRefreshCookie(res: Response): string {
  const setCookie = res.headers.get('set-cookie') ?? '';
  const match = setCookie.match(/crm_refresh_token=([^;]+)/);
  return match?.[1] ? decodeURIComponent(match[1]) : '';
}

beforeAll(async () => {
  ensureTestJwtEnv();
  server = createApp(pool, { authPool, auth: { loginRateLimiter: rateLimiter } }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
  await authPool.end();
  await adminPool.end();
});

describe('Password hashing (Argon2id)', () => {
  it('hashes with Argon2id (m=19456, t=2, p=1), unique salts, verifies correct and rejects wrong', async () => {
    const pw = 'Strong-CRM-Password-2026!';
    const h1 = await hashPassword(pw);
    const h2 = await hashPassword(pw);

    expect(h1).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(h1).not.toBe(h2); // unique salt per hash
    expect(h1).not.toContain(pw);
    expect(await verifyPassword(pw, h1)).toBe(true);
    expect(await verifyPassword('Wrong-CRM-Password-2026!', h1)).toBe(false);
    expect(await verifyPassword(pw, 'plaintext-not-a-hash')).toBe(false);
  });

  it('rejects weak, too-short, or over-length passwords without silent truncation', async () => {
    await expect(hashPassword('short')).rejects.toThrow(/at least 12/);
    await expect(hashPassword('a'.repeat(129))).rejects.toThrow(/at most 128/);
    await expect(hashPassword('change_me')).rejects.toThrow(/at least 12/);
  });
});

describe('JWT access token security (jose HS256)', () => {
  it('signs and verifies valid HS256 tokens and rejects tampered, expired, wrong iss/aud, wrong alg, or missing claims', async () => {
    const userId = randomUUID();
    const sessionId = randomUUID();
    const { token } = await signAccessToken({ userId, sessionId });

    const verified = await verifyAccessToken(token);
    expect(verified).toMatchObject({
      sub: userId,
      sid: sessionId,
      iss: 'crm-api',
      aud: 'crm-client',
    });

    // Wrong signature
    await expect(
      verifyAccessToken(token, {
        AUTH_JWT_SECRET: 'different-secret-that-is-also-at-least-32-bytes-long',
      }),
    ).rejects.toThrow();

    // Expired token
    const expired = await signAccessToken({ userId, sessionId, expiresInSeconds: -10 });
    await expect(verifyAccessToken(expired.token)).rejects.toThrow();

    const activeJwtConfig = getAuthJwtConfig();
    const activeSecret = (process.env.AUTH_JWT_SECRET ?? TEST_JWT_SECRET).trim();

    // Wrong issuer / audience
    await expect(
      verifyAccessToken(token, {
        AUTH_JWT_SECRET: activeSecret,
        AUTH_JWT_ISSUER: 'other-issuer',
        AUTH_JWT_AUDIENCE: activeJwtConfig.audience,
      }),
    ).rejects.toThrow();

    await expect(
      verifyAccessToken(token, {
        AUTH_JWT_SECRET: activeSecret,
        AUTH_JWT_ISSUER: activeJwtConfig.issuer,
        AUTH_JWT_AUDIENCE: 'other-aud',
      }),
    ).rejects.toThrow();

    // Disallowed algorithm (HS384)
    const hs384Token = await new SignJWT({ sid: sessionId })
      .setProtectedHeader({ alg: 'HS384' })
      .setSubject(userId)
      .setIssuer(activeJwtConfig.issuer)
      .setAudience(activeJwtConfig.audience)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(activeJwtConfig.secret);
    await expect(verifyAccessToken(hs384Token)).rejects.toThrow();

    // Missing required `sid` claim
    const missingSid = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer(activeJwtConfig.issuer)
      .setAudience(activeJwtConfig.audience)
      .setJti(randomUUID())
      .setIssuedAt()
      .setExpirationTime('15m')
      .sign(activeJwtConfig.secret);
    await expect(verifyAccessToken(missingSid)).rejects.toThrow(/missing required claims/);
  });
});

describe('Login, refresh rotation, replay detection, logout, and rate limiting', () => {
  it('supports login, HttpOnly cookie refresh rotation, replay revocation, logout, and never exposes password hashes', async () => {
    const user = await createAuthenticatedTestUser(authPool, A, 'ADMIN');

    // Login succeeds with generic safe payload (no passwordHash, no refreshToken in JSON)
    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: user.email.toUpperCase(), password: user.password }),
    });
    expect(loginRes.status).toBe(200);
    const setCookieHeader = loginRes.headers.get('set-cookie') ?? '';
    expect(setCookieHeader).toContain('HttpOnly');
    expect(setCookieHeader).toContain('Path=/api/auth');
    expect(setCookieHeader).toContain('SameSite=Lax');

    const loginJson = (await loginRes.json()) as Record<string, unknown>;
    expect(loginJson.accessToken).toEqual(expect.any(String));
    expect(JSON.stringify(loginJson)).not.toContain('password');
    expect(JSON.stringify(loginJson)).not.toContain('$argon2id$');
    expect(loginJson.refreshToken).toBeUndefined();

    const firstRefresh = extractRefreshCookie(loginRes);
    expect(firstRefresh.length).toBeGreaterThanOrEqual(40);

    // Confirm refresh token is stored ONLY as SHA-256 hash in PostgreSQL
    const hashRow = await adminPool.query(
      'SELECT token_hash FROM public.auth_refresh_tokens WHERE token_hash = $1',
      [hashRefreshToken(firstRefresh)],
    );
    expect(hashRow.rowCount).toBe(1);

    // GET /api/auth/me returns profile without password hash
    const meRes = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${String(loginJson.accessToken)}` },
    });
    expect(meRes.status).toBe(200);
    const meJson = (await meRes.json()) as Record<string, unknown>;
    expect(meJson).toMatchObject({
      email: user.email,
      instituteId: A,
      role: 'ADMIN',
    });
    expect(JSON.stringify(meJson)).not.toContain('$argon2id$');

    // Refresh rotates the refresh token
    const refreshRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: `crm_refresh_token=${encodeURIComponent(firstRefresh)}` },
    });
    expect(refreshRes.status).toBe(200);
    const secondRefresh = extractRefreshCookie(refreshRes);
    expect(secondRefresh).not.toBe(firstRefresh);
    const refreshedJson = (await refreshRes.json()) as { accessToken: string };

    // Replaying the already-consumed firstRefresh MUST be rejected AND revoke the entire session/family!
    const replayRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: `crm_refresh_token=${encodeURIComponent(firstRefresh)}` },
    });
    expect(replayRes.status).toBe(401);

    // Even the rotated secondRefresh and its access token are now revoked!
    const postReplayRefresh = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: `crm_refresh_token=${encodeURIComponent(secondRefresh)}` },
    });
    expect(postReplayRefresh.status).toBe(401);

    const postReplayMe = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${refreshedJson.accessToken}` },
    });
    expect(postReplayMe.status).toBe(401);
  });

  it('rejects logout session reuse, wrong password, unknown email, disabled account, missing membership, and rate-limits bursts', async () => {
    rateLimiter.reset();
    const user = await createAuthenticatedTestUser(authPool, A, 'STAFF');

    // Logout revokes the active session immediately
    const logoutRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${user.accessToken}`,
        cookie: `crm_refresh_token=${encodeURIComponent(user.rawRefreshToken)}`,
      },
    });
    expect(logoutRes.status).toBe(204);

    const afterLogoutMe = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(afterLogoutMe.status).toBe(401);

    // Generic 401 for wrong password and unknown email
    const badPw = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: 'Wrong-Password-2026!' }),
    });
    const unknownEmail = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: `nobody.${randomUUID()}@crm.local`, password: 'Some-Password-2026!' }),
    });
    expect(badPw.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(await badPw.json()).toEqual(await unknownEmail.json());

    // Disabled user cannot log in or use existing access tokens
    const toDisable = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1', [toDisable.userId]);
    const disabledMe = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${toDisable.accessToken}` },
    });
    expect(disabledMe.status).toBe(401);
    const disabledLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: toDisable.email, password: toDisable.password }),
    });
    expect(disabledLogin.status).toBe(401);

    // L2 progressive lockout triggers 429 on the 5th failed attempt; L1 also blocks bursts after maxAttempts (5)
    const rlEmail = `ratelimit.${randomUUID().slice(0, 8)}@crm.local`;
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: rlEmail, password: 'Wrong-Password-2026!' }),
      });
      expect(r.status).toBe(i === 4 ? 429 : 401);
    }
    const throttled = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: rlEmail, password: 'Wrong-Password-2026!' }),
    });
    expect(throttled.status).toBe(429);
  });

  it('enforces L1 loginRateLimiter independently even when L2 progressive lockout never triggers', async () => {
    rateLimiter.reset();
    const user = await createAuthenticatedTestUser(authPool, A, 'STAFF');

    // Valid logins clear L2 ip_email state on every call, so L2 can never lock this pair.
    // The 6th attempt within the window MUST be blocked with 429 solely by L1 loginRateLimiter.
    for (let i = 0; i < 5; i++) {
      const ok = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email: user.email, password: user.password }),
      });
      expect(ok.status).toBe(200);
    }

    const l1Blocked = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: user.email, password: user.password }),
    });
    expect(l1Blocked.status).toBe(429);
    expect(Number(l1Blocked.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await l1Blocked.json()).toEqual({
      error: 'too many login attempts; please try again later',
    });
  });
});

describe('Authorization, RBAC, tenant isolation, attendance device auth, and bootstrap validation', () => {
  it('enforces ADMIN/STAFF/VIEWER RBAC and ignores client-supplied x-institute-id overrides', async () => {
    const adminA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
    const staffA = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const viewerA = await createAuthenticatedTestUser(authPool, A, 'VIEWER');

    // Unauthenticated denied
    expect((await fetch(`${base}/api/students`)).status).toBe(401);

    // STAFF cannot register users (ADMIN only)
    const staffReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${staffA.accessToken}`,
      },
      body: JSON.stringify({
        email: `blocked.${randomUUID().slice(0, 8)}@crm.local`,
        fullName: 'Blocked User',
        password: 'Valid-Password-2026!',
        role: 'ADMIN',
      }),
    });
    expect(staffReg.status).toBe(403);

    // ADMIN registers a user — client-supplied institute_id B MUST be ignored; user is created in A!
    const newEmail = `staff.new.${randomUUID().slice(0, 8)}@crm.local`;
    const adminReg = await fetch(`${base}/api/auth/register`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${adminA.accessToken}`,
        'x-institute-id': B,
      },
      body: JSON.stringify({
        institute_id: B,
        email: newEmail,
        fullName: 'New Staff',
        password: 'Valid-Password-2026!',
        role: 'STAFF',
      }),
    });
    expect(adminReg.status).toBe(201);
    const createdUser = (await adminReg.json()) as { instituteId: string; role: string };
    expect(createdUser.instituteId).toBe(A);
    expect(createdUser.role).toBe('STAFF');

    // VIEWER can read students, cannot create students
    const viewerRead = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${viewerA.accessToken}`, 'x-institute-id': B },
    });
    expect(viewerRead.status).toBe(200);
    const viewerWrite = await fetch(`${base}/api/students`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${viewerA.accessToken}`,
      },
      body: JSON.stringify({ name: 'Should Fail' }),
    });
    expect(viewerWrite.status).toBe(403);

    // STAFF cannot DELETE students (ADMIN only)
    const staffDel = await fetch(`${base}/api/students/${randomUUID()}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${staffA.accessToken}` },
    });
    expect(staffDel.status).toBe(403);

    // Cross-institute override check: Admin A sending x-institute-id: B still receives ONLY Institute A people
    const peopleRes = await fetch(`${base}/api/people?institute=${B}`, {
      headers: { Authorization: `Bearer ${adminA.accessToken}`, 'x-institute-id': B },
    });
    expect(peopleRes.status).toBe(200);
    const peopleData = (await peopleRes.json()) as { rows: Array<{ institute_id: string }> };
    expect(peopleData.rows.every((r) => r.institute_id === A)).toBe(true);
  });

  it('enforces attendance device token when configured and validates bootstrap-admin inputs', async () => {
    const oldDeviceToken = process.env.ATTENDANCE_DEVICE_TOKEN;
    process.env.ATTENDANCE_DEVICE_TOKEN = 'test-attendance-device-secret-token';
    try {
      const noToken = await fetch(`${base}/iclock/getrequest`);
      expect(noToken.status).toBe(401);

      const okToken = await fetch(`${base}/iclock/getrequest`, {
        headers: { 'x-device-token': 'test-attendance-device-secret-token' },
      });
      expect(okToken.status).toBe(200);
    } finally {
      if (oldDeviceToken === undefined) delete process.env.ATTENDANCE_DEVICE_TOKEN;
      else process.env.ATTENDANCE_DEVICE_TOKEN = oldDeviceToken;
    }

    // Bootstrap admin input validation rejects CLI password args and weak passwords
    expect(() =>
      validateBootstrapAdminEnv({}, ['--password=secret']),
    ).toThrow(/never CLI arguments/);
    expect(() =>
      validateBootstrapAdminEnv({
        DATABASE_URL: 'postgres://u:p@127.0.0.1:55433/crm_test',
        BOOTSTRAP_ADMIN_EMAIL: 'admin@crm.local',
        BOOTSTRAP_ADMIN_PASSWORD: 'change_me',
        BOOTSTRAP_ADMIN_INSTITUTE_ID: A,
      }),
    ).toThrow(/between 12 and 128/);

    // Ensure createInstituteUser (invoked by an active ADMIN actor) rejects duplicate emails cleanly
    const actorAdmin = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
    const dupEmail = `dup.${randomUUID().slice(0, 8)}@crm.local`;
    const hash = await hashPassword('Unique-Password-2026!');
    await createInstituteUser(authPool, {
      actorSessionId: actorAdmin.sessionId,
      actorUserId: actorAdmin.userId,
      email: dupEmail,
      fullName: 'First User',
      passwordHash: hash,
      role: 'VIEWER',
    });
    await expect(
      createInstituteUser(authPool, {
        actorSessionId: actorAdmin.sessionId,
        actorUserId: actorAdmin.userId,
        email: dupEmail,
        fullName: 'Second User',
        passwordHash: hash,
        role: 'VIEWER',
      }),
    ).rejects.toThrow();
  });

  it('rejects query-string device tokens, requires x-device-token header, and redacts raw_punches storage', async () => {
    expect(sanitizeUrlForStorage('/iclock/cdata?SN=DEV1&token=super-secret&table=ATTLOG')).toBe(
      '/iclock/cdata?SN=DEV1&token=%5BREDACTED%5D&table=ATTLOG',
    );
    expect(sanitizeUrlForStorage('/iclock/cdata?SN=DEV1&table=ATTLOG')).toBe(
      '/iclock/cdata?SN=DEV1&table=ATTLOG',
    );

    const secretToken = `device-secret-${randomUUID()}`;
    const sn = `SN-REDACT-${randomUUID().slice(0, 8)}`;
    const oldDeviceToken = process.env.ATTENDANCE_DEVICE_TOKEN;
    process.env.ATTENDANCE_DEVICE_TOKEN = secretToken;
    try {
      // Query-string token alone must be REJECTED (prevents URL/ALB/proxy log leakage)
      const queryOnlyGet = await fetch(
        `${base}/iclock/getrequest?SN=${encodeURIComponent(sn)}&token=${encodeURIComponent(secretToken)}`,
      );
      expect(queryOnlyGet.status).toBe(401);

      const queryOnlyPost = await fetch(
        `${base}/iclock/cdata?SN=${encodeURIComponent(sn)}&table=ATTLOG&token=${encodeURIComponent(secretToken)}`,
        {
          method: 'POST',
          headers: { 'content-type': 'text/plain' },
          body: '101\t2026-11-30 10:00:00\t0\t1',
        },
      );
      expect(queryOnlyPost.status).toBe(401);

      // Valid x-device-token header succeeds; defense-in-depth still strips header & redacts any ?token=
      const res = await fetch(
        `${base}/iclock/cdata?SN=${encodeURIComponent(sn)}&table=ATTLOG&token=${encodeURIComponent(secretToken)}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'text/plain',
            'x-device-token': secretToken,
          },
          body: '101\t2026-11-30 10:00:00\t0\t1',
        },
      );
      expect(res.status).toBe(200);

      const { rows } = await pool.query<{ url: string; headers: Record<string, unknown> }>(
        'SELECT url, headers FROM raw_punches WHERE url LIKE $1 ORDER BY id DESC LIMIT 1',
        [`%${sn}%`],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.url).not.toContain(secretToken);
      expect(rows[0]!.url).toContain('REDACTED');
      expect(rows[0]!.headers['x-device-token']).toBeUndefined();
    } finally {
      if (oldDeviceToken === undefined) delete process.env.ATTENDANCE_DEVICE_TOKEN;
      else process.env.ATTENDANCE_DEVICE_TOKEN = oldDeviceToken;
    }
  });

  it('enforces x-device-token across every attendance machine route and saves zero data on auth failure', async () => {
    const secretToken = `device-all-routes-${randomUUID()}`;
    const snFail = `SN-FAIL-${randomUUID().slice(0, 8)}`;
    const snOk = `SN-OK-${randomUUID().slice(0, 8)}`;
    const oldDeviceToken = process.env.ATTENDANCE_DEVICE_TOKEN;
    const oldNodeEnv = process.env.NODE_ENV;
    process.env.ATTENDANCE_DEVICE_TOKEN = secretToken;
    try {
      // 1. GET /iclock/cdata — no key -> 401, wrong key -> 401, valid key -> 200
      expect((await fetch(`${base}/iclock/cdata?SN=${snFail}`)).status).toBe(401);
      expect(
        (await fetch(`${base}/iclock/cdata?SN=${snFail}`, { headers: { 'x-device-token': 'wrong-key' } })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/iclock/cdata?SN=${snOk}`, { headers: { 'x-device-token': secretToken } })).status,
      ).toBe(200);

      // 2. GET /iclock/getrequest — no key -> 401, wrong key -> 401, valid key -> 200
      expect((await fetch(`${base}/iclock/getrequest?SN=${snFail}`)).status).toBe(401);
      expect(
        (await fetch(`${base}/iclock/getrequest?SN=${snFail}`, { headers: { 'x-device-token': 'wrong-key' } })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/iclock/getrequest?SN=${snOk}`, { headers: { 'x-device-token': secretToken } })).status,
      ).toBe(200);

      // 3. POST /iclock/cdata — no key -> 401, wrong key -> 401 (no row saved), valid key -> 200
      expect(
        (await fetch(`${base}/iclock/cdata?SN=${snFail}&table=ATTLOG`, { method: 'POST', body: '101\t2026-11-30 10:00:00\t0\t1' })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/iclock/cdata?SN=${snFail}&table=ATTLOG`, {
          method: 'POST',
          headers: { 'x-device-token': 'wrong-key' },
          body: '101\t2026-11-30 10:00:00\t0\t1',
        })).status,
      ).toBe(401);

      // 4. POST /machine/punches — no key -> 401, wrong key -> 401 (no row saved), valid key -> 200
      expect(
        (await fetch(`${base}/machine/punches`, {
          method: 'POST',
          headers: { 'x-device-serial': snFail, 'content-type': 'application/json' },
          body: '{"employee":"101"}',
        })).status,
      ).toBe(401);
      expect(
        (await fetch(`${base}/machine/punches`, {
          method: 'POST',
          headers: { 'x-device-serial': snFail, 'x-device-token': 'wrong-key', 'content-type': 'application/json' },
          body: '{"employee":"101"}',
        })).status,
      ).toBe(401);

      // Confirm ZERO raw_punches rows were saved for any failed auth attempt
      const failedRows = await pool.query('SELECT id FROM raw_punches WHERE device_serial = $1', [snFail]);
      expect(failedRows.rowCount).toBe(0);

      // Valid POST /machine/punches succeeds and does not store x-device-token
      const okMachine = await fetch(`${base}/machine/punches`, {
        method: 'POST',
        headers: { 'x-device-serial': snOk, 'x-device-token': secretToken, 'content-type': 'application/json' },
        body: '{"employee":"101"}',
      });
      expect(okMachine.status).toBe(200);
      const okRows = await pool.query<{ headers: Record<string, unknown> }>(
        'SELECT headers FROM raw_punches WHERE device_serial = $1',
        [snOk],
      );
      expect(okRows.rowCount).toBe(1);
      expect(okRows.rows[0]?.headers['x-device-token']).toBeUndefined();

      // 5. Production fail-closed when ATTENDANCE_DEVICE_TOKEN is unset -> 503
      delete process.env.ATTENDANCE_DEVICE_TOKEN;
      process.env.NODE_ENV = 'production';
      expect((await fetch(`${base}/iclock/getrequest?SN=${snFail}`)).status).toBe(503);
      expect((await fetch(`${base}/machine/punches`, { method: 'POST', body: '{}' })).status).toBe(503);
    } finally {
      if (oldDeviceToken === undefined) delete process.env.ATTENDANCE_DEVICE_TOKEN;
      else process.env.ATTENDANCE_DEVICE_TOKEN = oldDeviceToken;
      if (oldNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = oldNodeEnv;
    }
  });

  it('parses cookies safely without crashing on malformed percent-encoding, duplicates, or empty values', async () => {
    // Valid encoded cookies & multiple cookies
    expect(parseCookies('foo=hello%20world; bar=a%3Db; simple=123')).toEqual({
      foo: 'hello world',
      bar: 'a=b',
      simple: '123',
    });

    // Empty cookie values
    expect(parseCookies('empty=; spaced= ; valid=ok')).toEqual({
      empty: '',
      spaced: '',
      valid: 'ok',
    });

    // Duplicate cookie names: first occurrence wins consistently
    expect(parseCookies('dup=first; dup=second')).toEqual({ dup: 'first' });

    // Malformed percent-encoding never throws and is not silently accepted
    expect(() => parseCookies('crm_refresh_token=%E0%A4%A')).not.toThrow();
    expect(parseCookies('crm_refresh_token=%E0%A4%A; good=ok%21')).toEqual({ good: 'ok!' });
    expect(parseCookies('bad%ZZkey=val; ok=1')).toEqual({ ok: '1' });

    // Malformed first duplicate blocks later duplicate of the same cookie name
    expect(parseCookies('crm_refresh_token=%ZZ; crm_refresh_token=second')).toEqual({});

    // End-to-end: malformed refresh-token cookie returns 401 (never crashes with 500)
    const malformedRefresh = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: 'crm_refresh_token=%E0%A4%A' },
    });
    expect(malformedRefresh.status).toBe(401);

    // End-to-end: empty refresh-token cookie returns 401
    const emptyRefresh = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: 'crm_refresh_token=' },
    });
    expect(emptyRefresh.status).toBe(401);
  });

  it('rejects cross-site Sec-Fetch-Site, Origin, and Referer on refresh and logout', async () => {
    const email = `csrf.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-CSRF-Password-2026!';
    const hash = await hashPassword(password);
    await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'CSRF Test User',
      passwordHash: hash,
      role: 'STAFF',
    });

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractRefreshCookie(loginRes);
    expect(cookie).toBeTruthy();

    // Cross-site Sec-Fetch-Site blocked
    const secFetchRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
        'sec-fetch-site': 'cross-site',
      },
    });
    expect(secFetchRes.status).toBe(403);

    // Cross-origin Origin blocked
    const badOriginRes = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: {
        cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
        origin: 'https://evil.example.com',
      },
    });
    expect(badOriginRes.status).toBe(403);

    // Cross-origin Referer (when Origin is absent) blocked on logout
    const badRefererRes = await fetch(`${base}/api/auth/logout`, {
      method: 'POST',
      headers: {
        cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
        referer: 'https://evil.example.com/attack',
      },
    });
    expect(badRefererRes.status).toBe(403);
  });

  it('serializes concurrent refresh requests and revokes the family on duplicate use', async () => {
    const email = `concurrent.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-Concurrent-Password-2026!';
    const hash = await hashPassword(password);
    await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'Concurrent Refresh User',
      passwordHash: hash,
      role: 'STAFF',
    });

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractRefreshCookie(loginRes);

    // Fire two concurrent refresh calls with the exact same refresh token
    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { cookie: `crm_refresh_token=${encodeURIComponent(cookie)}` },
      }),
      fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: { cookie: `crm_refresh_token=${encodeURIComponent(cookie)}` },
      }),
    ]);

    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);

    // The newly issued token from the winner must now also be revoked because replay occurred
    const winnerRes = r1.status === 200 ? r1 : r2;
    const rotatedCookie = extractRefreshCookie(winnerRes);
    expect(rotatedCookie).toBeTruthy();

    const afterReplay = await fetch(`${base}/api/auth/refresh`, {
      method: 'POST',
      headers: { cookie: `crm_refresh_token=${encodeURIComponent(rotatedCookie)}` },
    });
    expect(afterReplay.status).toBe(401);
  });

  it('immediately rejects inactive users even with a valid unexpired access token', async () => {
    const user = await createAuthenticatedTestUser(authPool, A, 'STAFF');

    const beforeDisable = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(beforeDisable.status).toBe(200);

    await adminPool.query('UPDATE public.users SET is_active = FALSE WHERE id = $1', [user.userId]);

    const afterDisable = await fetch(`${base}/api/auth/me`, {
      headers: { Authorization: `Bearer ${user.accessToken}` },
    });
    expect(afterDisable.status).toBe(401);
  });

  it('enforces membership role downgrades immediately on previously issued JWTs', async () => {
    const admin = await createAuthenticatedTestUser(authPool, A, 'ADMIN');

    // Before downgrade: ADMIN can create a student
    const beforeRes = await fetch(`${base}/api/students`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ name: 'Before Downgrade' }),
    });
    expect(beforeRes.status).toBe(201);

    // Downgrade membership to VIEWER in DB while the same JWT is still valid
    await adminPool.query(
      "UPDATE public.institute_memberships SET role = 'VIEWER' WHERE user_id = $1 AND institute_id = $2",
      [admin.userId, A],
    );

    // Read still works
    const readRes = await fetch(`${base}/api/students`, {
      headers: { Authorization: `Bearer ${admin.accessToken}` },
    });
    expect(readRes.status).toBe(200);

    // Write is immediately forbidden (403)
    const afterWriteRes = await fetch(`${base}/api/students`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: `Bearer ${admin.accessToken}`,
      },
      body: JSON.stringify({ name: 'After Downgrade' }),
    });
    expect(afterWriteRes.status).toBe(403);
  });

  it('requires explicit HTTPS origin (rejecting HTTP and wildcards) for refresh in NODE_ENV=production', async () => {
    const email = `https-origin.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-HTTPS-Origin-Password-2026!';
    await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'HTTPS Origin User',
      passwordHash: await hashPassword(password),
      role: 'STAFF',
    });

    const loginRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    const cookie = extractRefreshCookie(loginRes);

    const prevNodeEnv = process.env.NODE_ENV;
    const prevOrigins = process.env.AUTH_ALLOWED_ORIGINS;
    process.env.NODE_ENV = 'production';
    process.env.AUTH_ALLOWED_ORIGINS = 'https://staging.crm.example.com,*';
    try {
      // HTTP origin must be rejected in production even if host matches
      const httpOriginRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
          origin: 'http://staging.crm.example.com',
        },
      });
      expect(httpOriginRes.status).toBe(403);

      // Unlisted HTTPS origin must be rejected even if '*' was mistakenly put in env
      const wildcardRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
          origin: 'https://evil.example.com',
        },
      });
      expect(wildcardRes.status).toBe(403);

      // Explicit allowed HTTPS origin succeeds and sets Secure HttpOnly cookie
      const okOriginRes = await fetch(`${base}/api/auth/refresh`, {
        method: 'POST',
        headers: {
          cookie: `crm_refresh_token=${encodeURIComponent(cookie)}`,
          origin: 'https://staging.crm.example.com',
        },
      });
      expect(okOriginRes.status).toBe(200);
      expect(okOriginRes.headers.get('set-cookie') ?? '').toContain('Secure');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevOrigins === undefined) delete process.env.AUTH_ALLOWED_ORIGINS;
      else process.env.AUTH_ALLOWED_ORIGINS = prevOrigins;
    }
  });
});

describe('Database-level authentication hardening (migration 005 auth_executor & SECURITY DEFINER)', () => {
  const authTables = [
    'public.users',
    'public.institute_memberships',
    'public.auth_sessions',
    'public.auth_refresh_tokens',
    'public.auth_login_challenges',
    'public.auth_login_lockouts',
    'public.auth_login_slots',
    'public.auth_invitations',
    'public.auth_password_resets',
  ];

  const businessTables = [
    'public.people',
    'public.students',
    'public.courses',
    'public.enquiries',
    'public.payments',
    'public.whatsapp_accounts',
    'public.messages',
  ];

  const approvedFunctions = [
    'auth_find_user_for_login',
    'auth_create_session',
    'auth_validate_active_session',
    'auth_rotate_refresh_token',
    'auth_revoke_session',
    'auth_create_institute_user',
    'auth_create_login_challenge',
    'auth_consume_login_challenge',
    'auth_acquire_login_slot',
    'auth_renew_login_slot',
    'auth_record_login_failure',
    'auth_clear_login_lockout',
    'auth_release_login_slot',
    'auth_prune_stale_login_lockouts',
    'auth_create_invitation',
    'auth_validate_invitation',
    'auth_accept_invitation_new_user',
    'auth_accept_invitation_existing_user',
    'auth_create_password_reset',
    'auth_validate_password_reset',
    'auth_revoke_password_reset',
    'auth_complete_password_reset',
    // Team management (migration 017)
    'auth_list_institute_members',
    'auth_list_pending_invitations',
    'auth_revoke_invitation',
    'auth_update_member',
  ];

  const internalAuthFunctions = new Set([
    'auth_lock_scope_keys',
    'auth_lock_user_credentials',
    'auth_resolve_invitation_institute',
    'auth_resolve_password_reset_user',
    'auth_team_actor', // migration 017: session check shared by the team functions
  ]);

  it('denies app_user direct access to auth tables AND revokes EXECUTE on ALL auth_* functions', async () => {
    for (const table of authTables) {
      await expect(pool.query(`SELECT * FROM ${table} LIMIT 1`)).rejects.toThrow(/permission denied/i);
    }

    await expect(
      pool.query(
        "INSERT INTO public.users (email, full_name, password_hash) VALUES ('x@y.com', 'X', 'hash')",
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query("UPDATE public.users SET is_active = false WHERE email = 'nobody@crm.local'"),
    ).rejects.toThrow(/permission denied/i);

    // app_user MUST NOT execute auth_create_session, auth_create_institute_user, or any auth_* function
    await expect(
      pool.query("SELECT * FROM public.auth_find_user_for_login('nobody@crm.local')"),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query(
        "SELECT * FROM public.auth_create_session($1, $2, $3, $4, now() + interval '1 day', 'ua', '127.0.0.1', 1)",
        [randomUUID(), A, randomUUID(), hashRefreshToken('forged-by-app-user')],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query(
        "SELECT * FROM public.auth_create_institute_user($1, $2, 'forged@crm.local', 'Forged Admin', '$argon2id$v=19$m=19456,t=2,p=1$x$y', 'ADMIN')",
        [randomUUID(), randomUUID()],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query('SELECT * FROM public.auth_validate_active_session($1, $2)', [randomUUID(), randomUUID()]),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query(
        "SELECT * FROM public.auth_rotate_refresh_token($1, $2, now() + interval '1 day')",
        [hashRefreshToken('a'), hashRefreshToken('b')],
      ),
    ).rejects.toThrow(/permission denied/i);

    await expect(
      pool.query("SELECT public.auth_revoke_session($1, NULL, 'logout')", [randomUUID()]),
    ).rejects.toThrow(/permission denied/i);
  });

  it('isolates auth_app_user from auth tables, business tables, auth_executor, and app_user', async () => {
    for (const table of authTables) {
      await expect(authPool.query(`SELECT * FROM ${table} LIMIT 1`)).rejects.toThrow(/permission denied/i);
    }

    // Verify full DML (SELECT, INSERT, UPDATE, DELETE) denial on lockout tables for both app_user and auth_app_user
    const dummyHex = 'a'.repeat(64);
    for (const restrictedPool of [pool, authPool]) {
      await expect(
        restrictedPool.query(
          `INSERT INTO public.auth_login_lockouts (scope_type, key_version, scope_key) VALUES ('ip_email', 1, $1)`,
          [dummyHex],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        restrictedPool.query(`UPDATE public.auth_login_lockouts SET failed_attempts = 0 WHERE scope_key = $1`, [
          dummyHex,
        ]),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        restrictedPool.query(`DELETE FROM public.auth_login_lockouts WHERE scope_key = $1`, [dummyHex]),
      ).rejects.toThrow(/permission denied/i);

      await expect(
        restrictedPool.query(
          `INSERT INTO public.auth_login_slots (key_version, ip_email_key, expires_at) VALUES (1, $1, now() + INTERVAL '5 seconds')`,
          [dummyHex],
        ),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        restrictedPool.query(`UPDATE public.auth_login_slots SET expires_at = now() WHERE ip_email_key = $1`, [
          dummyHex,
        ]),
      ).rejects.toThrow(/permission denied/i);
      await expect(
        restrictedPool.query(`DELETE FROM public.auth_login_slots WHERE ip_email_key = $1`, [dummyHex]),
      ).rejects.toThrow(/permission denied/i);
    }

    for (const table of businessTables) {
      await expect(authPool.query(`SELECT * FROM ${table} LIMIT 1`)).rejects.toThrow(/permission denied/i);
    }

    await expect(authPool.query('SET ROLE auth_executor')).rejects.toThrow(/permission denied/i);
    await expect(authPool.query('SET ROLE app_user')).rejects.toThrow(/permission denied/i);
    await expect(pool.query('SET ROLE auth_executor')).rejects.toThrow(/permission denied/i);
    await expect(pool.query('SET ROLE auth_app_user')).rejects.toThrow(/permission denied/i);

    const roleCheck = await adminPool.query<{
      rolname: string;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolcanlogin: boolean;
      rolinherit: boolean;
    }>(`
      SELECT rolname, rolsuper, rolbypassrls, rolcanlogin, rolinherit
      FROM pg_catalog.pg_roles
      WHERE rolname IN ('auth_executor', 'auth_app_user')
      ORDER BY rolname
    `);
    expect(roleCheck.rows).toEqual([
      {
        rolname: 'auth_app_user',
        rolsuper: false,
        rolbypassrls: false,
        rolcanlogin: true,
        rolinherit: false,
      },
      {
        rolname: 'auth_executor',
        rolsuper: false,
        rolbypassrls: false,
        rolcanlogin: false,
        rolinherit: false,
      },
    ]);

    const membershipCheck = await adminPool.query<{
      app_in_exec: boolean;
      auth_app_in_exec: boolean;
      auth_app_in_app: boolean;
      app_in_auth_app: boolean;
    }>(`
      SELECT
        pg_has_role('app_user', 'auth_executor', 'MEMBER') AS app_in_exec,
        pg_has_role('auth_app_user', 'auth_executor', 'MEMBER') AS auth_app_in_exec,
        pg_has_role('auth_app_user', 'app_user', 'MEMBER') AS auth_app_in_app,
        pg_has_role('app_user', 'auth_app_user', 'MEMBER') AS app_in_auth_app
    `);
    expect(membershipCheck.rows).toEqual([
      {
        app_in_exec: false,
        auth_app_in_exec: false,
        auth_app_in_app: false,
        app_in_auth_app: false,
      },
    ]);
  });

  it('grants EXECUTE on approved auth_* SECURITY DEFINER functions ONLY to auth_app_user (never app_user or PUBLIC)', async () => {
    const fnRes = await adminPool.query<{
      proname: string;
      owner_name: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      app_user_exec: boolean;
      auth_app_user_exec: boolean;
      public_exec: boolean;
    }>(`
      SELECT
        p.proname,
        pg_get_userbyid(p.proowner) AS owner_name,
        p.prosecdef,
        p.proconfig,
        has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_user_exec,
        has_function_privilege('auth_app_user', p.oid, 'EXECUTE') AS auth_app_user_exec,
        has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec
      FROM pg_catalog.pg_proc p
      JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND p.proname LIKE 'auth_%'
      ORDER BY p.proname
    `);

    expect(fnRes.rows.map((r) => r.proname).sort()).toEqual(
      [...approvedFunctions, ...internalAuthFunctions].sort(),
    );
    for (const row of fnRes.rows) {
      const expectedOwner =
        row.proname === 'auth_resolve_invitation_institute'
          ? 'auth_invitation_lookup'
          : row.proname === 'auth_resolve_password_reset_user'
            ? 'auth_password_reset_lookup'
            : 'auth_executor';
      expect(row.owner_name).toBe(expectedOwner);
      expect(row.prosecdef).toBe(true);
      expect(row.proconfig).toContain('search_path=pg_catalog, pg_temp');
      expect(row.app_user_exec).toBe(false);
      expect(row.auth_app_user_exec).toBe(!internalAuthFunctions.has(row.proname));
      expect(row.public_exec).toBe(false);
    }

    // auth_app_user cannot execute unapproved administrative helper functions
    await expect(
      authPool.query("SELECT public.apply_tenant_table_security('public', 'students')"),
    ).rejects.toThrow(/permission denied/i);

    // AUTH_DATABASE_URL helper fails closed when missing
    expect(() => getAuthDatabaseUrl({})).toThrow(/AUTH_DATABASE_URL is not configured/);
  });

  it('enforces DB-level ADMIN actor verification in auth_create_institute_user and blocks session forgery', async () => {
    const adminA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
    const staffA = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const viewerA = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
    const pwHash = await hashPassword('Provisioned-User-2026!');

    // STAFF actor rejected at DB layer (even calling the function directly via authPool!)
    await expect(
      createInstituteUser(authPool, {
        actorSessionId: staffA.sessionId,
        actorUserId: staffA.userId,
        email: `staff.attempt.${randomUUID().slice(0, 8)}@crm.local`,
        fullName: 'Staff Escalation Attempt',
        passwordHash: pwHash,
        role: 'ADMIN',
      }),
    ).rejects.toThrow(/active ADMIN membership required/i);

    // VIEWER actor rejected at DB layer
    await expect(
      createInstituteUser(authPool, {
        actorSessionId: viewerA.sessionId,
        actorUserId: viewerA.userId,
        email: `viewer.attempt.${randomUUID().slice(0, 8)}@crm.local`,
        fullName: 'Viewer Escalation Attempt',
        passwordHash: pwHash,
        role: 'STAFF',
      }),
    ).rejects.toThrow(/active ADMIN membership required/i);

    // Random/invalid actor session rejected at DB layer
    await expect(
      createInstituteUser(authPool, {
        actorSessionId: randomUUID(),
        actorUserId: adminA.userId,
        email: `forged.actor.${randomUUID().slice(0, 8)}@crm.local`,
        fullName: 'Forged Session Attempt',
        passwordHash: pwHash,
        role: 'ADMIN',
      }),
    ).rejects.toThrow(/invalid, expired, or revoked actor session/i);

    // Active ADMIN in Institute A can provision ONLY into Institute A (derived in PostgreSQL)
    const created = await createInstituteUser(authPool, {
      actorSessionId: adminA.sessionId,
      actorUserId: adminA.userId,
      email: `db.authz.${randomUUID().slice(0, 8)}@crm.local`,
      fullName: 'Verified Provisioned Staff',
      passwordHash: pwHash,
      role: 'STAFF',
    });
    expect(created.instituteId).toBe(A);
    expect(created.role).toBe('STAFF');

    // Forging a session for Institute B using Staff A's membership in Institute A fails inside auth_create_session
    await expect(
      authPool.query(
        "SELECT * FROM public.auth_create_session($1, $2, $3, $4, now() + interval '1 day', 'test', '127.0.0.1', 1)",
        [staffA.userId, B, staffA.membershipId, hashRefreshToken('forge-attempt')],
      ),
    ).rejects.toThrow(/Invalid or inactive user membership/i);

    // Invalid role escalation inside auth_create_institute_user fails
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_create_institute_user($1, $2, $3, $4, $5, $6)',
        [adminA.sessionId, adminA.userId, `badrole.${randomUUID().slice(0, 8)}@crm.local`, 'Bad Role', pwHash, 'SUPERADMIN'],
      ),
    ).rejects.toThrow(/Invalid role/i);
  });

  it('supports multi-institute login selection after password verification and blocks foreign institute selection', async () => {
    const email = `multi.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Multi-Institute-Password-2026!';
    const pwHash = await hashPassword(password);
    const seeded = await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'Multi Institute User',
      passwordHash: pwHash,
      role: 'ADMIN',
    });
    // Add a second active membership in Institute B as STAFF
    await adminPool.query(
      "INSERT INTO public.institute_memberships (user_id, institute_id, role) VALUES ($1, $2, 'STAFF')",
      [seeded.id, B],
    );

    // Wrong password must NOT reveal memberships
    const wrongPw = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: 'Wrong-Password-2026!' }),
    });
    expect(wrongPw.status).toBe(401);
    const wrongBody = (await wrongPw.json()) as Record<string, unknown>;
    expect(wrongBody.memberships).toBeUndefined();

    // Correct password without instituteId returns single-use challenge & memberships (with institute names) without creating a session
    const selectRes = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    expect(selectRes.status).toBe(200);
    expect(extractRefreshCookie(selectRes)).toBe('');
    const selectJson = (await selectRes.json()) as {
      requiresInstituteSelection: boolean;
      challenge: string;
      expiresIn: number;
      accessToken?: string;
      memberships: Array<{ instituteId: string; instituteName: string | null; role: string }>;
    };
    expect(selectJson.requiresInstituteSelection).toBe(true);
    expect(typeof selectJson.challenge).toBe('string');
    expect(selectJson.challenge.length).toBeGreaterThanOrEqual(40);
    expect(selectJson.expiresIn).toBe(300);
    expect(selectJson.accessToken).toBeUndefined();
    expect(selectJson.memberships).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ instituteId: A, instituteName: expect.any(String), role: 'ADMIN' }),
        expect.objectContaining({ instituteId: B, instituteName: expect.any(String), role: 'STAFF' }),
      ]),
    );

    // Confirm challenge is stored ONLY as SHA-256 hash in PostgreSQL
    const chRow = await adminPool.query(
      'SELECT id FROM public.auth_login_challenges WHERE challenge_hash = $1',
      [hashRefreshToken(selectJson.challenge)],
    );
    expect(chRow.rowCount).toBe(1);

    // Foreign institute selection via /api/auth/select-institute is rejected (403),
    // revokes the challenge immediately, and creates zero sessions or refresh tokens.
    const sessionsBeforeForbidden = await adminPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.auth_sessions WHERE user_id = $1',
      [seeded.id],
    );
    const foreignSelect = await fetch(`${base}/api/auth/select-institute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: selectJson.challenge, instituteId: randomUUID() }),
    });
    expect(foreignSelect.status).toBe(403);
    expect(extractRefreshCookie(foreignSelect)).toBe('');
    const foreignText = await foreignSelect.text();
    expect(foreignText).not.toContain(A);
    expect(foreignText).not.toContain(B);

    const revokedRow = await adminPool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.auth_login_challenges WHERE challenge_hash = $1',
      [hashRefreshToken(selectJson.challenge)],
    );
    expect(revokedRow.rows[0]?.revoked_at).not.toBeNull();

    const sessionsAfterForbidden = await adminPool.query<{ n: number }>(
      'SELECT count(*)::int AS n FROM public.auth_sessions WHERE user_id = $1',
      [seeded.id],
    );
    expect(sessionsAfterForbidden.rows[0]?.n).toBe(sessionsBeforeForbidden.rows[0]?.n);

    // The revoked challenge CANNOT be reused even with a valid institute (B)
    const reuseRevoked = await fetch(`${base}/api/auth/select-institute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: selectJson.challenge, instituteId: B }),
    });
    expect(reuseRevoked.status).toBe(401);

    // Issue two fresh challenges: one to complete concurrently, one unused to verify revocation on completion
    const freshLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const freshJson = (await freshLogin.json()) as { challenge: string };

    const secondLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const secondJson = (await secondLogin.json()) as { challenge: string };

    // Two concurrent /api/auth/select-institute attempts on the same challenge serialize: [200, 401]
    const [c1, c2] = await Promise.all([
      fetch(`${base}/api/auth/select-institute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge: freshJson.challenge, instituteId: B }),
      }),
      fetch(`${base}/api/auth/select-institute`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ challenge: freshJson.challenge, instituteId: B }),
      }),
    ]);
    expect([c1.status, c2.status].sort((a, b) => a - b)).toEqual([200, 401]);
    const winner = c1.status === 200 ? c1 : c2;
    expect(extractRefreshCookie(winner)).toBeTruthy();
    const winnerJson = (await winner.json()) as {
      accessToken: string;
      user: { instituteId: string; role: string };
    };
    expect(winnerJson.user.instituteId).toBe(B);
    expect(winnerJson.user.role).toBe('STAFF');

    // Replaying the consumed challenge is rejected (401)
    const replayCh = await fetch(`${base}/api/auth/select-institute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: freshJson.challenge, instituteId: B }),
    });
    expect(replayCh.status).toBe(401);

    // The earlier unused second challenge was automatically revoked on completion
    const revokedUnused = await fetch(`${base}/api/auth/select-institute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: secondJson.challenge, instituteId: A }),
    });
    expect(revokedUnused.status).toBe(401);

    // Expired challenge is rejected (401)
    const thirdLogin = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const thirdJson = (await thirdLogin.json()) as { challenge: string };
    await adminPool.query(
      "UPDATE public.auth_login_challenges SET created_at = now() - interval '6 minutes', expires_at = now() - interval '1 minute' WHERE challenge_hash = $1",
      [hashRefreshToken(thirdJson.challenge)],
    );
    const expiredCh = await fetch(`${base}/api/auth/select-institute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ challenge: thirdJson.challenge, instituteId: A }),
    });
    expect(expiredCh.status).toBe(401);

    // Direct PostgreSQL enforcement via auth_app_user (migration 008):
    // 5-minute challenge succeeds, >5-minute / NULL / past expirations are rejected by PostgreSQL.
    const ok5m = await authPool.query<{ id: string }>(
      "SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], now() + interval '5 minutes', 1) AS id",
      [seeded.id, hashRefreshToken(`ok-5m-${randomUUID()}`), [A, B]],
    );
    expect(ok5m.rows[0]?.id).toBeTruthy();

    await expect(
      authPool.query(
        "SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], now() + interval '5 minutes 1 second', 1)",
        [seeded.id, hashRefreshToken(`over-5m-${randomUUID()}`), [A, B]],
      ),
    ).rejects.toThrow(/cannot exceed 5 minutes/i);

    await expect(
      authPool.query(
        "SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], now() + interval '1 hour', 1)",
        [seeded.id, hashRefreshToken(`over-1h-${randomUUID()}`), [A, B]],
      ),
    ).rejects.toThrow(/cannot exceed 5 minutes/i);

    await expect(
      authPool.query(
        'SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], NULL, 1)',
        [seeded.id, hashRefreshToken(`null-exp-${randomUUID()}`), [A, B]],
      ),
    ).rejects.toThrow(/must be in the future/i);

    await expect(
      authPool.query(
        "SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], now() - interval '1 second', 1)",
        [seeded.id, hashRefreshToken(`past-exp-${randomUUID()}`), [A, B]],
      ),
    ).rejects.toThrow(/must be in the future/i);

    // Migration 008 audit-preservation test (executed inside a rolled-back transaction):
    // verifies anomalous historical rows are revoked WITHOUT rewriting created_at or expires_at,
    // valid rows are untouched, the validated CHECK constraint blocks >5m active rows,
    // and revoked anomalous rows cannot be consumed.
    const mig008Sql = readFileSync(
      resolve(process.cwd(), 'db/migrations/008_auth_login_challenge_hardening.sql'),
      'utf8',
    );
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(
        'ALTER TABLE public.auth_login_challenges DROP CONSTRAINT chk_auth_login_challenges_max_lifetime',
      );

      const hOver = hashRefreshToken(`anom-over-${randomUUID()}`);
      const hBefore = hashRefreshToken(`anom-before-${randomUUID()}`);
      const hValid = hashRefreshToken(`valid-keep-${randomUUID()}`);

      const overOrig = await client.query<{ created_at: Date; expires_at: Date }>(
        `INSERT INTO public.auth_login_challenges (user_id, challenge_hash, allowed_institute_ids, created_at, expires_at)
         VALUES ($1, $2, $3::uuid[], '2026-01-01T10:00:00Z', '2026-01-01T12:00:00Z')
         RETURNING created_at, expires_at`,
        [seeded.id, hOver, [A, B]],
      );
      const beforeOrig = await client.query<{ created_at: Date; expires_at: Date }>(
        `INSERT INTO public.auth_login_challenges (user_id, challenge_hash, allowed_institute_ids, created_at, expires_at)
         VALUES ($1, $2, $3::uuid[], '2026-01-01T10:00:00Z', '2026-01-01T09:59:00Z')
         RETURNING created_at, expires_at`,
        [seeded.id, hBefore, [A, B]],
      );
      const validOrig = await client.query<{ created_at: Date; expires_at: Date }>(
        `INSERT INTO public.auth_login_challenges (user_id, challenge_hash, allowed_institute_ids, created_at, expires_at)
         VALUES ($1, $2, $3::uuid[], now(), now() + interval '4 minutes')
         RETURNING created_at, expires_at`,
        [seeded.id, hValid, [A, B]],
      );

      // Apply migration 008 SQL on top of anomalous + valid rows
      await client.query(mig008Sql);

      // Check constraint exists and is validated
      const conRes = await client.query<{ convalidated: boolean }>(
        `SELECT con.convalidated
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class tbl ON tbl.oid = con.conrelid
          WHERE tbl.relname = 'auth_login_challenges'
            AND con.conname = 'chk_auth_login_challenges_max_lifetime'`,
      );
      expect(conRes.rows).toEqual([{ convalidated: true }]);

      // Anomalous rows preserve exact original created_at & expires_at and are revoked
      const afterOver = await client.query<{ created_at: Date; expires_at: Date; revoked_at: Date | null }>(
        'SELECT created_at, expires_at, revoked_at FROM public.auth_login_challenges WHERE challenge_hash = $1',
        [hOver],
      );
      expect(afterOver.rows[0]?.created_at.toISOString()).toBe(overOrig.rows[0]?.created_at.toISOString());
      expect(afterOver.rows[0]?.expires_at.toISOString()).toBe(overOrig.rows[0]?.expires_at.toISOString());
      expect(afterOver.rows[0]?.revoked_at).not.toBeNull();

      const afterBefore = await client.query<{ created_at: Date; expires_at: Date; revoked_at: Date | null }>(
        'SELECT created_at, expires_at, revoked_at FROM public.auth_login_challenges WHERE challenge_hash = $1',
        [hBefore],
      );
      expect(afterBefore.rows[0]?.created_at.toISOString()).toBe(beforeOrig.rows[0]?.created_at.toISOString());
      expect(afterBefore.rows[0]?.expires_at.toISOString()).toBe(beforeOrig.rows[0]?.expires_at.toISOString());
      expect(afterBefore.rows[0]?.revoked_at).not.toBeNull();

      // Valid row remains untouched and unrevoked
      const afterValid = await client.query<{ created_at: Date; expires_at: Date; revoked_at: Date | null }>(
        'SELECT created_at, expires_at, revoked_at FROM public.auth_login_challenges WHERE challenge_hash = $1',
        [hValid],
      );
      expect(afterValid.rows[0]?.created_at.toISOString()).toBe(validOrig.rows[0]?.created_at.toISOString());
      expect(afterValid.rows[0]?.expires_at.toISOString()).toBe(validOrig.rows[0]?.expires_at.toISOString());
      expect(afterValid.rows[0]?.revoked_at).toBeNull();

      // Revoked anomalous row cannot be consumed
      const consumeAnom = await client.query<{ status: string }>(
        "SELECT status FROM public.auth_consume_login_challenge($1, $2, $3, now() + interval '1 day', 'ua', '127.0.0.1')",
        [hOver, A, hashRefreshToken(`ref-${randomUUID()}`)],
      );
      expect(consumeAnom.rows[0]?.status).toBe('revoked');

      // New active row exceeding 5 minutes is blocked by the CHECK constraint directly
      await client.query('SAVEPOINT sp_check');
      await expect(
        client.query(
          `INSERT INTO public.auth_login_challenges (user_id, challenge_hash, allowed_institute_ids, created_at, expires_at)
           VALUES ($1, $2, $3::uuid[], now(), now() + interval '6 minutes')`,
          [seeded.id, hashRefreshToken(`bad-new-${randomUUID()}`), [A, B]],
        ),
      ).rejects.toThrow(/chk_auth_login_challenges_max_lifetime/);
      await client.query('ROLLBACK TO SAVEPOINT sp_check');

      await client.query('ROLLBACK');
    } finally {
      client.release();
    }
  });

  it('supports controlled initial admin bootstrap via bootstrapFirstAdmin on a new institute', async () => {
    const newInstId = randomUUID();
    await adminPool.query('INSERT INTO public.institutes (id, name) VALUES ($1, $2)', [
      newInstId,
      `Bootstrap Inst ${newInstId.slice(0, 6)}`,
    ]);

    const email = `boot.admin.${newInstId.slice(0, 8)}@crm.local`;
    const created = await bootstrapFirstAdmin({
      MIGRATION_DATABASE_URL: getTestAdminDatabaseUrl(),
      BOOTSTRAP_ADMIN_EMAIL: email,
      BOOTSTRAP_ADMIN_PASSWORD: 'Strong-Bootstrap-Admin-Password-2026!',
      BOOTSTRAP_ADMIN_INSTITUTE_ID: newInstId,
      BOOTSTRAP_ADMIN_NAME: 'Initial Admin',
    });
    expect(created).toMatchObject({
      email,
      instituteId: newInstId,
      role: 'ADMIN',
    });

    // Running bootstrap a second time on the same institute must refuse to overwrite
    await expect(
      bootstrapFirstAdmin({
        MIGRATION_DATABASE_URL: getTestAdminDatabaseUrl(),
        BOOTSTRAP_ADMIN_EMAIL: `second.${newInstId.slice(0, 8)}@crm.local`,
        BOOTSTRAP_ADMIN_PASSWORD: 'Strong-Bootstrap-Admin-Password-2026!',
        BOOTSTRAP_ADMIN_INSTITUTE_ID: newInstId,
      }),
    ).rejects.toThrow(/active ADMIN already exists/i);
  });
});
