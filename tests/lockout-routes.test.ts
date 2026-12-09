import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { renewLoginSlot } from '../src/auth/authRepository.js';
import { startAuthLockoutCleanup } from '../src/auth/lockoutCleanup.js';
import {
  computeLockoutKeys,
  getLockoutHmacConfig,
  type LockoutHmacConfig,
} from '../src/auth/lockoutConfig.js';
import { hashPassword, verifyPassword } from '../src/auth/password.js';
import type { DistributedRiskSecurityEvent } from '../src/auth/routes.js';
import {
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
  seedTestInstituteUser,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const KEY_V1 = 'route-test-hmac-key-v1-at-least-32-bytes-long-00001';
const KEY_V2 = 'route-test-hmac-key-v2-at-least-32-bytes-long-00002';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });

const servers: Server[] = [];

async function startInstance(options: Parameters<typeof createApp>[1] = {}): Promise<string> {
  const app = createApp(pool, { authPool, ...options });
  const srv = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => srv.once('listening', resolve));
  servers.push(srv);
  const { port } = srv.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

async function seedUser(tag: string) {
  const email = `lockout.http.${tag}.${randomUUID().slice(0, 8)}@crm.local`;
  const password = `ValidPass-${randomUUID().slice(0, 8)}-2026!`;
  const passwordHash = await hashPassword(password);
  const user = await seedTestInstituteUser({
    instituteId: A,
    email,
    fullName: `Lockout User ${tag}`,
    passwordHash,
    role: 'ADMIN',
  });
  return { ...user, password };
}

function createDeferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
} {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function seedMultiInstituteUser(tag: string) {
  const user = await seedUser(tag);
  await adminPool.query(
    `INSERT INTO public.institute_memberships (user_id, institute_id, role)
     VALUES ($1, $2, 'STAFF')`,
    [user.id, B],
  );
  return user;
}

async function postLogin(
  baseUrl: string,
  body: Record<string, unknown>,
  forwardedFor?: string,
): Promise<Response> {
  return fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(forwardedFor ? { 'x-forwarded-for': forwardedFor } : {}),
    },
    body: JSON.stringify(body),
  });
}

beforeAll(() => {
  ensureTestJwtEnv();
});

afterAll(async () => {
  await Promise.all(servers.map((s) => new Promise((resolve) => s.close(resolve))));
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

describe('HTTP progressive login lockout integration (POST /api/auth/login)', () => {
  it('enforces 5-failure escalation (401 x4 -> 429 + Retry-After), anti-enumeration, lockout expiry, and recovery', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });
    const baseUrl = await startInstance({ auth: { lockoutConfig: cfg } });
    const user = await seedUser('ladder');
    const ip = '203.0.113.11';

    // Failures 1..4 return 401
    for (let i = 1; i <= 4; i++) {
      const res = await postLogin(baseUrl, { email: user.email, password: 'WrongPassword-2026!' }, ip);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: 'invalid email or password' });
    }

    // Failure 5 triggers 30s hard lockout (429 + Retry-After)
    const res5 = await postLogin(baseUrl, { email: user.email, password: 'WrongPassword-2026!' }, ip);
    expect(res5.status).toBe(429);
    expect(Number(res5.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(Number(res5.headers.get('retry-after'))).toBeLessThanOrEqual(30);
    expect(await res5.json()).toEqual({ error: 'too many login attempts; please try again later' });

    // Even valid password is blocked while locked
    const blockedValid = await postLogin(baseUrl, { email: user.email, password: user.password }, ip);
    expect(blockedValid.status).toBe(429);

    // Unknown email follows identical 401 x4 -> 429 escalation (no account enumeration)
    const unknownEmail = `nobody.${randomUUID().slice(0, 8)}@crm.local`;
    for (let i = 1; i <= 4; i++) {
      const r = await postLogin(baseUrl, { email: unknownEmail, password: 'WrongPassword-2026!' }, ip);
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'invalid email or password' });
    }
    const unknown5 = await postLogin(baseUrl, { email: unknownEmail, password: 'WrongPassword-2026!' }, ip);
    expect(unknown5.status).toBe(429);
    expect(await unknown5.json()).toEqual({ error: 'too many login attempts; please try again later' });

    // Expire lockout in DB -> valid password succeeds (200) and clears ip_email lockout row
    const keys = computeLockoutKeys(cfg, ip, user.email);
    await adminPool.query(
      `UPDATE public.auth_login_lockouts
          SET locked_until = now() - INTERVAL '1 second'
        WHERE scope_type = 'ip_email' AND key_version = 1 AND scope_key = $1`,
      [keys.ipEmailKey],
    );

    const recovered = await postLogin(baseUrl, { email: user.email, password: user.password }, ip);
    expect(recovered.status).toBe(200);
    const body = (await recovered.json()) as { accessToken?: string };
    expect(body.accessToken).toBeTruthy();
    expect(recovered.headers.get('set-cookie')).toContain('crm_refresh_token=');

    // Next wrong password starts fresh at failure #1 (401, not 429)
    const postRecoveryFail = await postLogin(
      baseUrl,
      { email: user.email, password: 'WrongPassword-2026!' },
      ip,
    );
    expect(postRecoveryFail.status).toBe(401);
  });

  it('shares lockout across two separate app instances alternating Phase 1 (v1/v2) and Phase 2 (v2/v1) keys', async () => {
    const phase1Cfg: LockoutHmacConfig = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
    });
    const phase2Cfg: LockoutHmacConfig = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '2',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '1',
    });

    const url1 = await startInstance({ auth: { lockoutConfig: phase1Cfg } });
    const url2 = await startInstance({ auth: { lockoutConfig: phase2Cfg } });
    const user = await seedUser('multi-instance');

    // Alternating IPv4 and IPv4-mapped IPv6 in same /24 subnet across Phase 1 & Phase 2 instances
    for (let attempt = 1; attempt <= 5; attempt++) {
      const targetUrl = attempt % 2 === 1 ? url1 : url2;
      const clientIp = attempt % 2 === 1 ? '::ffff:203.0.113.10' : '203.0.113.20';
      const res = await postLogin(
        targetUrl,
        { email: user.email, password: 'WrongPassword-2026!' },
        clientIp,
      );
      expect(res.status).toBe(attempt === 5 ? 429 : 401);
    }

    // Both instances observe the active lockout immediately
    const check2 = await postLogin(url2, { email: user.email, password: user.password }, '203.0.113.30');
    expect(check2.status).toBe(429);
    const check1 = await postLogin(url1, { email: user.email, password: user.password }, '::ffff:203.0.113.40');
    expect(check1.status).toBe(429);
  });

  it('enforces shared 2-slot concurrent admission cap across two overlapping instances', async () => {
    const phase1Cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
    });
    const phase2Cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '2',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '1',
    });

    let enteredCount = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let bothEntered!: () => void;
    const waitBothEntered = new Promise<void>((resolve) => {
      bothEntered = resolve;
    });

    const slowVerify: typeof verifyPassword = async (pw, hash) => {
      enteredCount += 1;
      if (enteredCount === 2) bothEntered();
      await barrier;
      return verifyPassword(pw, hash);
    };

    const url1 = await startInstance({
      auth: { lockoutConfig: phase1Cfg, lockoutMaxInFlight: 2, verifyPasswordFn: slowVerify },
    });
    const url2 = await startInstance({
      auth: { lockoutConfig: phase2Cfg, lockoutMaxInFlight: 2, verifyPasswordFn: slowVerify },
    });

    const user = await seedUser('concurrent');
    const ip = '198.51.100.22';

    const p1 = postLogin(url1, { email: user.email, password: user.password }, ip);
    const p2 = postLogin(url2, { email: user.email, password: user.password }, ip);
    await waitBothEntered;

    // 3rd concurrent attempt is immediately rejected with 429 (shared cap = 2)
    const p3 = await postLogin(url1, { email: user.email, password: user.password }, ip);
    expect(p3.status).toBe(429);
    expect(p3.headers.get('retry-after')).toBe('2');

    releaseBarrier();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
  });

  it('aborts with 503 and issues no session or cookie when heartbeat renewal returns false', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    const verifyEntered = createDeferred<void>();
    const allowVerifyFinish = createDeferred<void>();
    const renewCalled = createDeferred<void>();

    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 4_000,
        renewLoginSlotFn: async () => {
          renewCalled.resolve();
          return false; // Simulate expired/lost lease
        },
        verifyPasswordFn: async (pw, hash) => {
          verifyEntered.resolve();
          await allowVerifyFinish.promise;
          return verifyPassword(pw, hash);
        },
      },
    });

    const user = await seedUser('lease-loss-false');
    const ip = '203.0.113.88';

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const loginPromise = postLogin(baseUrl, { email: user.email, password: user.password }, ip);
      await verifyEntered.promise;

      vi.advanceTimersByTime(4_000);
      await renewCalled.promise;
      allowVerifyFinish.resolve();

      const res = await loginPromise;
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
      const body = (await res.json()) as { accessToken?: string; error?: string };
      expect(body.accessToken).toBeUndefined();
      expect(body.error).toMatch(/temporarily unavailable/i);
    } finally {
      vi.useRealTimers();
    }

    // Slot was cleaned up in finally
    const keys = computeLockoutKeys(cfg, ip, user.email);
    const leftover = await adminPool.query(
      'SELECT 1 FROM public.auth_login_slots WHERE ip_email_key = $1',
      [keys.ipEmailKey],
    );
    expect(leftover.rowCount).toBe(0);
  });

  it('succeeds when heartbeat renewal succeeds during password verification and prevents overlapping renewals', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    const verifyEntered = createDeferred<void>();
    const allowVerifyFinish = createDeferred<void>();
    const firstRenewStarted = createDeferred<void>();
    const allowFirstRenewFinish = createDeferred<void>();
    const firstRenewFinished = createDeferred<void>();
    const secondRenewFinished = createDeferred<void>();

    let renewCalls = 0;
    let activeRenewals = 0;
    let maxConcurrentRenewals = 0;
    let currentMs = 1_000;

    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 4_000,
        lockoutLeaseSeconds: 10,
        nowMs: () => currentMs,
        renewLoginSlotFn: async (p, slotId, leaseSecs) => {
          renewCalls += 1;
          activeRenewals += 1;
          maxConcurrentRenewals = Math.max(maxConcurrentRenewals, activeRenewals);
          try {
            if (renewCalls === 1) {
              firstRenewStarted.resolve();
              await allowFirstRenewFinish.promise;
            }
            const ok = await renewLoginSlot(p, slotId, leaseSecs);
            if (renewCalls === 1) {
              firstRenewFinished.resolve();
            }
            if (renewCalls === 2) {
              secondRenewFinished.resolve();
            }
            return ok;
          } finally {
            activeRenewals -= 1;
          }
        },
        verifyPasswordFn: async (pw, hash) => {
          verifyEntered.resolve();
          await allowVerifyFinish.promise;
          return verifyPassword(pw, hash);
        },
      },
    });

    const user = await seedUser('heartbeat-overlap');
    const ip = '203.0.113.89';

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const loginPromise = postLogin(baseUrl, { email: user.email, password: user.password }, ip);
      await verifyEntered.promise;

      // First 4s heartbeat starts and blocks; advancing two more intervals must NOT overlap it.
      currentMs += 4_000;
      vi.advanceTimersByTime(4_000);
      await firstRenewStarted.promise;

      vi.advanceTimersByTime(8_000);
      expect(renewCalls).toBe(1);
      expect(maxConcurrentRenewals).toBe(1);

      // Complete first renewal, flush microtasks so .finally() clears renewInFlight, then advance.
      allowFirstRenewFinish.resolve();
      await firstRenewFinished.promise;
      await new Promise<void>((r) => setImmediate(r));
      currentMs += 4_000;
      vi.advanceTimersByTime(4_000);
      await secondRenewFinished.promise;

      expect(renewCalls).toBe(2);
      expect(maxConcurrentRenewals).toBe(1);

      allowVerifyFinish.resolve();
      const res = await loginPromise;
      expect(res.status).toBe(200);
      const body = (await res.json()) as { accessToken?: string };
      expect(body.accessToken).toBeTruthy();
      expect(res.headers.get('set-cookie')).toContain('crm_refresh_token=');
      // 2 heartbeats + 1 final authoritative DB confirmation before clearing lockout
      expect(renewCalls).toBe(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('aborts with 503 when heartbeat renewal throws an error', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    const verifyEntered = createDeferred<void>();
    const allowVerifyFinish = createDeferred<void>();
    const renewRejected = createDeferred<void>();

    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 4_000,
        renewLoginSlotFn: async () => {
          renewRejected.resolve();
          throw new Error('simulated transient DB error');
        },
        verifyPasswordFn: async (pw, hash) => {
          verifyEntered.resolve();
          await allowVerifyFinish.promise;
          return verifyPassword(pw, hash);
        },
      },
    });

    const user = await seedUser('lease-loss-throw');
    const ip = '203.0.113.90';

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const loginPromise = postLogin(baseUrl, { email: user.email, password: user.password }, ip);
      await verifyEntered.promise;

      vi.advanceTimersByTime(4_000);
      await renewRejected.promise;
      allowVerifyFinish.resolve();

      const res = await loginPromise;
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
      const body = (await res.json()) as { accessToken?: string };
      expect(body.accessToken).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const keys = computeLockoutKeys(cfg, ip, user.email);
    const leftover = await adminPool.query(
      'SELECT 1 FROM public.auth_login_slots WHERE ip_email_key = $1',
      [keys.ipEmailKey],
    );
    expect(leftover.rowCount).toBe(0);
  });

  it('awaits in-flight renewal when password verification finishes first and refuses session/lockout clear on lease loss', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    const user = await seedUser('inflight-race');
    const ip = '203.0.113.91';
    const keys = computeLockoutKeys(cfg, ip, user.email);

    // Seed 1 prior failure so we can prove clearLoginLockout is NOT called after lease loss.
    const preUrl = await startInstance({ auth: { lockoutConfig: cfg } });
    const priorFail = await postLogin(preUrl, { email: user.email, password: 'WrongPassword-2026!' }, ip);
    expect(priorFail.status).toBe(401);

    const verifyEntered = createDeferred<void>();
    const verifyReturned = createDeferred<void>();
    const renewStarted = createDeferred<void>();
    const renewGate = createDeferred<boolean>();

    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 4_000,
        renewLoginSlotFn: async () => {
          renewStarted.resolve();
          return renewGate.promise;
        },
        verifyPasswordFn: async (pw, hash) => {
          verifyEntered.resolve();
          // Return immediately as soon as renewal starts, BEFORE renewGate settles.
          await renewStarted.promise;
          const ok = await verifyPassword(pw, hash);
          verifyReturned.resolve();
          return ok;
        },
      },
    });

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      let responseSettled = false;
      const loginPromise = postLogin(baseUrl, { email: user.email, password: user.password }, ip).then(
        (r) => {
          responseSettled = true;
          return r;
        },
      );

      await verifyEntered.promise;
      vi.advanceTimersByTime(4_000);
      await renewStarted.promise;
      await verifyReturned.promise;

      // Password verification finished while renewal is still pending: route must wait, not issue 200.
      await Promise.resolve();
      expect(responseSettled).toBe(false);

      // Now settle the in-flight renewal as lost lease.
      renewGate.resolve(false);
      const res = await loginPromise;
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
      const body = (await res.json()) as { accessToken?: string };
      expect(body.accessToken).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    // Prior ip_email lockout row must remain intact (never cleared after lease loss)
    const lockoutRows = await adminPool.query<{ failed_attempts: number }>(
      `SELECT failed_attempts FROM public.auth_login_lockouts
        WHERE scope_type = 'ip_email' AND key_version = 1 AND scope_key = $1`,
      [keys.ipEmailKey],
    );
    expect(lockoutRows.rowCount).toBe(1);
    expect(lockoutRows.rows[0]?.failed_attempts).toBe(1);
  });

  it('aborts with 503 when lease expires during long-running verification (monotonic deadline and DB-side expiry)', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    // Case 1: Monotonic clock advances past 10s lease with no completed renewal
    let currentMs = 5_000;
    const monotonicUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 0,
        lockoutLeaseSeconds: 10,
        nowMs: () => currentMs,
        verifyPasswordFn: async (pw, hash) => {
          currentMs += 10_001; // Exceeds 10s conservative deadline
          return verifyPassword(pw, hash);
        },
      },
    });

    const user1 = await seedUser('deadline-expired');
    const ip1 = '203.0.113.92';
    const res1 = await postLogin(monotonicUrl, { email: user1.email, password: user1.password }, ip1);
    expect(res1.status).toBe(503);
    expect(res1.headers.get('set-cookie')).toBeNull();
    expect(((await res1.json()) as { accessToken?: string }).accessToken).toBeUndefined();

    // Case 2: Local clock still within lease, but DB slot expired/removed before session issuance
    const user2 = await seedUser('db-expired');
    const ip2 = '203.0.113.93';
    const keys2 = computeLockoutKeys(cfg, ip2, user2.email);
    const dbExpiredUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 0,
        lockoutLeaseSeconds: 10,
        verifyPasswordFn: async (pw, hash) => {
          // Simulate authoritative DB slot expiration/eviction during Argon2id
          await adminPool.query(
            `UPDATE public.auth_login_slots
                SET acquired_at = now() - INTERVAL '65 seconds',
                    renewed_at = now() - INTERVAL '20 seconds',
                    expires_at = now() - INTERVAL '10 seconds'
              WHERE ip_email_key = $1`,
            [keys2.ipEmailKey],
          );
          return verifyPassword(pw, hash);
        },
      },
    });

    const res2 = await postLogin(dbExpiredUrl, { email: user2.email, password: user2.password }, ip2);
    expect(res2.status).toBe(503);
    expect(res2.headers.get('set-cookie')).toBeNull();
    expect(((await res2.json()) as { accessToken?: string }).accessToken).toBeUndefined();
  });

  it('refuses to issue a multi-institute login challenge after lease loss', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    const verifyEntered = createDeferred<void>();
    const allowVerifyFinish = createDeferred<void>();
    const renewCalled = createDeferred<void>();

    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        lockoutHeartbeatMs: 4_000,
        renewLoginSlotFn: async () => {
          renewCalled.resolve();
          return false;
        },
        verifyPasswordFn: async (pw, hash) => {
          verifyEntered.resolve();
          await allowVerifyFinish.promise;
          return verifyPassword(pw, hash);
        },
      },
    });

    const user = await seedMultiInstituteUser('multi-inst-lease-loss');
    const ip = '203.0.113.94';

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const loginPromise = postLogin(baseUrl, { email: user.email, password: user.password }, ip);
      await verifyEntered.promise;
      vi.advanceTimersByTime(4_000);
      await renewCalled.promise;
      allowVerifyFinish.resolve();

      const res = await loginPromise;
      expect(res.status).toBe(503);
      expect(res.headers.get('set-cookie')).toBeNull();
      const body = (await res.json()) as {
        requiresInstituteSelection?: boolean;
        challenge?: string;
        accessToken?: string;
      };
      expect(body.requiresInstituteSelection).toBeUndefined();
      expect(body.challenge).toBeUndefined();
      expect(body.accessToken).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }

    const challenges = await adminPool.query(
      'SELECT 1 FROM public.auth_login_challenges WHERE user_id = $1',
      [user.id],
    );
    expect(challenges.rowCount).toBe(0);
  });

  it('clears both v1 and v2 ip_email lockout rows on valid login while preserving global email rows', async () => {
    const phase1Cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
    });
    const baseUrl = await startInstance({ auth: { lockoutConfig: phase1Cfg } });
    const user = await seedUser('dual-key-clear');
    const ip = '203.0.113.95';
    const keys = computeLockoutKeys(phase1Cfg, ip, user.email);

    for (let i = 0; i < 4; i++) {
      const r = await postLogin(baseUrl, { email: user.email, password: 'WrongPassword-2026!' }, ip);
      expect(r.status).toBe(401);
    }

    const beforeIpEmail = await adminPool.query(
      `SELECT key_version, failed_attempts FROM public.auth_login_lockouts
        WHERE scope_type = 'ip_email'
          AND ((key_version = 1 AND scope_key = $1) OR (key_version = 2 AND scope_key = $2))
        ORDER BY key_version ASC`,
      [keys.ipEmailKey, keys.secondaryIpEmailKey],
    );
    expect(beforeIpEmail.rows).toEqual([
      { key_version: 1, failed_attempts: 4 },
      { key_version: 2, failed_attempts: 4 },
    ]);

    const ok = await postLogin(baseUrl, { email: user.email, password: user.password }, ip);
    expect(ok.status).toBe(200);

    // Both v1 and v2 ip_email rows must be cleared
    const afterIpEmail = await adminPool.query(
      `SELECT key_version FROM public.auth_login_lockouts
        WHERE scope_type = 'ip_email'
          AND ((key_version = 1 AND scope_key = $1) OR (key_version = 2 AND scope_key = $2))`,
      [keys.ipEmailKey, keys.secondaryIpEmailKey],
    );
    expect(afterIpEmail.rowCount).toBe(0);

    // Global email rows for BOTH v1 and v2 must be preserved with locked_until = NULL
    const afterEmail = await adminPool.query<{
      key_version: number;
      failed_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT key_version, failed_attempts, locked_until FROM public.auth_login_lockouts
        WHERE scope_type = 'email'
          AND ((key_version = 1 AND scope_key = $1) OR (key_version = 2 AND scope_key = $2))
        ORDER BY key_version ASC`,
      [keys.emailKey, keys.secondaryEmailKey],
    );
    expect(afterEmail.rows).toEqual([
      { key_version: 1, failed_attempts: 4, locked_until: null },
      { key_version: 2, failed_attempts: 4, locked_until: null },
    ]);
  });

  it('applies identical 401 x4 -> 429 lockout anti-enumeration to inactive users and zero-membership users', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });
    const baseUrl = await startInstance({ auth: { lockoutConfig: cfg } });

    // 1. Inactive user (is_active = false) with valid password
    const inactiveUser = await seedUser('inactive-lockout');
    await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1', [inactiveUser.id]);
    const ipInactive = '203.0.113.96';
    for (let i = 1; i <= 4; i++) {
      const r = await postLogin(
        baseUrl,
        { email: inactiveUser.email, password: inactiveUser.password },
        ipInactive,
      );
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'invalid email or password' });
    }
    const inactive5 = await postLogin(
      baseUrl,
      { email: inactiveUser.email, password: inactiveUser.password },
      ipInactive,
    );
    expect(inactive5.status).toBe(429);
    expect(Number(inactive5.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await inactive5.json()).toEqual({
      error: 'too many login attempts; please try again later',
    });

    // 2. Active user with zero active memberships and valid password
    const noMemUser = await seedUser('zero-membership-lockout');
    await adminPool.query(
      'UPDATE public.institute_memberships SET is_active = false WHERE user_id = $1',
      [noMemUser.id],
    );
    const ipNoMem = '203.0.113.97';
    for (let i = 1; i <= 4; i++) {
      const r = await postLogin(
        baseUrl,
        { email: noMemUser.email, password: noMemUser.password },
        ipNoMem,
      );
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: 'invalid email or password' });
    }
    const noMem5 = await postLogin(
      baseUrl,
      { email: noMemUser.email, password: noMemUser.password },
      ipNoMem,
    );
    expect(noMem5.status).toBe(429);
    expect(Number(noMem5.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    expect(await noMem5.json()).toEqual({
      error: 'too many login attempts; please try again later',
    });
  });

  it('prevents cleanup timer overlap, handles prune errors, and awaits in-flight cleanup on stop()', async () => {
    const pass1 = createDeferred<{ deletedLockouts: number; deletedSlots: number; skipped: boolean }>();
    const pass2 = createDeferred<{ deletedLockouts: number; deletedSlots: number; skipped: boolean }>();
    const errors: unknown[] = [];
    let calls = 0;

    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const handle = startAuthLockoutCleanup(authPool, {
        intervalMs: 1_000,
        pruneFn: async () => {
          calls += 1;
          if (calls === 1) return pass1.promise;
          return pass2.promise;
        },
        onError: (err) => errors.push(err),
      });

      // Tick 1 starts pass 1; additional ticks while pass 1 is in flight must not overlap
      vi.advanceTimersByTime(1_000);
      expect(calls).toBe(1);
      vi.advanceTimersByTime(3_000);
      expect(calls).toBe(1);

      // Rejection is caught by onError and does not break future ticks
      pass1.reject(new Error('transient prune failure'));
      await new Promise<void>((r) => setImmediate(r));
      expect(errors).toHaveLength(1);
      expect((errors[0] as Error).message).toBe('transient prune failure');

      // Tick starts pass 2; calling stop() prevents new ticks and awaits pass 2
      vi.advanceTimersByTime(1_000);
      expect(calls).toBe(2);

      let stoppedResolved = false;
      const stopPromise = handle.stop().then(() => {
        stoppedResolved = true;
      });

      // Further timer advances after stop() must NOT schedule another pass
      vi.advanceTimersByTime(5_000);
      expect(calls).toBe(2);
      await Promise.resolve();
      expect(stoppedResolved).toBe(false);

      // Resolving pass 2 allows stop() to complete cleanly
      pass2.resolve({ deletedLockouts: 0, deletedSlots: 0, skipped: false });
      await stopPromise;
      expect(stoppedResolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('emits structured distributed_risk log without PII/secrets and never hard-blocks a clean IP user', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });
    const events: DistributedRiskSecurityEvent[] = [];
    const baseUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        onSecurityEvent: (ev) => events.push(ev),
      },
    });

    const user = await seedUser('distributed-risk');

    // 10 failures spread across 3 attacker /24 subnets (4 + 4 + 2) so no single subnet locks before 10
    const attackerIps = [
      '198.51.101.1', '198.51.101.2', '198.51.101.3', '198.51.101.4',
      '198.51.102.1', '198.51.102.2', '198.51.102.3', '198.51.102.4',
      '198.51.103.1', '198.51.103.2',
    ];
    for (const ip of attackerIps) {
      const r = await postLogin(baseUrl, { email: user.email, password: 'WrongPassword-2026!' }, ip);
      expect(r.status).toBe(401);
    }

    expect(events.length).toBeGreaterThanOrEqual(1);
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(user.email);
    expect(serialized).not.toContain(KEY_V1);
    expect(events[0]?.event).toBe('auth.login.distributed_risk');
    expect(events[0]?.emailKeyPrefix).toMatch(/^[0-9a-f]{8}$/);
    expect(events[0]?.keyVersion).toBe(1);

    // Clean IP user logs in successfully with 200 (never hard-blocked by global email counter)
    const cleanRes = await postLogin(
      baseUrl,
      { email: user.email, password: user.password },
      '203.0.113.200',
    );
    expect(cleanRes.status).toBe(200);
  });

  it('releases slot in finally on unexpected error and clears lockout before requestedInstituteId check', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
    });

    // 1. Unexpected error releases slot in finally
    const errUrl = await startInstance({
      auth: {
        lockoutConfig: cfg,
        verifyPasswordFn: async () => {
          throw new Error('simulated argon2 crash');
        },
      },
    });
    const userErr = await seedUser('unexpected-err');
    const errIp = '203.0.113.77';
    const errRes = await postLogin(errUrl, { email: userErr.email, password: userErr.password }, errIp);
    expect(errRes.status).toBe(500);

    const errKeys = computeLockoutKeys(cfg, errIp, userErr.email);
    const slotsLeft = await adminPool.query(
      'SELECT 1 FROM public.auth_login_slots WHERE ip_email_key = $1',
      [errKeys.ipEmailKey],
    );
    expect(slotsLeft.rowCount).toBe(0);

    // 2. Valid credentials with foreign requestedInstituteId returns 403 AND clears prior ip_email failures
    const okUrl = await startInstance({ auth: { lockoutConfig: cfg } });
    const userOk = await seedUser('clear-before-inst');
    const okIp = '203.0.113.99';

    for (let i = 0; i < 4; i++) {
      const r = await postLogin(okUrl, { email: userOk.email, password: 'WrongPassword-2026!' }, okIp);
      expect(r.status).toBe(401);
    }

    const wrongInst = await postLogin(
      okUrl,
      { email: userOk.email, password: userOk.password, instituteId: B },
      okIp,
    );
    expect(wrongInst.status).toBe(403);

    // Lockout row was cleared -> next wrong password is failure #1 (401), NOT #5 (429)
    const afterClearFail = await postLogin(
      okUrl,
      { email: userOk.email, password: 'WrongPassword-2026!' },
      okIp,
    );
    expect(afterClearFail.status).toBe(401);
  });
});
