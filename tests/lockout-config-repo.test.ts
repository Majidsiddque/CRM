import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import * as authRepo from '../src/auth/authRepository.js';
import {
  acquireLoginSlot,
  clearLoginLockout,
  pruneStaleLoginLockouts,
  recordLoginFailure,
  releaseLoginSlot,
  renewLoginSlot,
} from '../src/auth/authRepository.js';
import {
  computeLockoutKeys,
  getLockoutHmacConfig,
  normalizeIpBucket,
} from '../src/auth/lockoutConfig.js';
import { getTestAuthDatabaseUrl } from './helpers/testAuth.js';

const KEY_V1 = 'primary-hmac-secret-key-at-least-32-bytes-long-0001';
const KEY_V2 = 'secondary-hmac-secret-key-at-least-32-bytes-long-02';

describe('lockoutConfig — HMAC configuration validation', () => {
  it('fails closed on missing, short, or placeholder production HMAC keys without leaking secret values', () => {
    expect(() => getLockoutHmacConfig({ NODE_ENV: 'production' })).toThrow(
      /AUTH_LOCKOUT_HMAC_KEY is not configured/,
    );
    expect(() => getLockoutHmacConfig({})).toThrow(/AUTH_LOCKOUT_HMAC_KEY is not configured/);

    const shortSecret = 'too-short-secret-value-123';
    let shortErr: Error | undefined;
    try {
      getLockoutHmacConfig({ NODE_ENV: 'production', AUTH_LOCKOUT_HMAC_KEY: shortSecret });
    } catch (e) {
      shortErr = e as Error;
    }
    expect(shortErr?.message).toMatch(/AUTH_LOCKOUT_HMAC_KEY must be at least 32 bytes/);
    expect(shortErr?.message).not.toContain(shortSecret);

    const placeholderSecret = 'replace_with_a_very_long_placeholder_secret_value_12345';
    let placeholderErr: Error | undefined;
    try {
      getLockoutHmacConfig({ NODE_ENV: 'production', AUTH_LOCKOUT_HMAC_KEY: placeholderSecret });
    } catch (e) {
      placeholderErr = e as Error;
    }
    expect(placeholderErr?.message).toMatch(/must not use a placeholder value in production/);
    expect(placeholderErr?.message).not.toContain(placeholderSecret);
  });

  it('rejects invalid primary and secondary key versions and enforces all-or-nothing secondary config', () => {
    for (const badVer of ['0', '-1', '1.5', 'abc', '32768', '99999']) {
      expect(() =>
        getLockoutHmacConfig({
          AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
          AUTH_LOCKOUT_HMAC_KEY_VERSION: badVer,
        }),
      ).toThrow(/AUTH_LOCKOUT_HMAC_KEY_VERSION must be a positive integer/);
    }

    // Secondary key without secondary version
    expect(() =>
      getLockoutHmacConfig({
        AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
        AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
      }),
    ).toThrow(/must both be configured or both be unset/);

    // Secondary version without secondary key
    expect(() =>
      getLockoutHmacConfig({
        AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
        AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
      }),
    ).toThrow(/must both be configured or both be unset/);

    // Short secondary key (must not leak secret)
    const shortSecondary = 'short-secondary-secret-999';
    let secErr: Error | undefined;
    try {
      getLockoutHmacConfig({
        NODE_ENV: 'production',
        AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
        AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY: shortSecondary,
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
      });
    } catch (e) {
      secErr = e as Error;
    }
    expect(secErr?.message).toMatch(/AUTH_LOCKOUT_HMAC_KEY_SECONDARY must be at least 32 bytes/);
    expect(secErr?.message).not.toContain(shortSecondary);

    // Duplicate primary and secondary key versions
    expect(() =>
      getLockoutHmacConfig({
        AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
        AUTH_LOCKOUT_HMAC_KEY_VERSION: '2',
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
        AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
      }),
    ).toThrow(/AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION must differ/);
  });

  it('parses valid single-key and dual-key rotation configurations cleanly', () => {
    const single = getLockoutHmacConfig({
      NODE_ENV: 'production',
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
    });
    expect(single.primary.version).toBe(1);
    expect(single.secondary).toBeNull();

    const dual = getLockoutHmacConfig({
      NODE_ENV: 'production',
      AUTH_LOCKOUT_HMAC_KEY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '2',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '1',
    });
    expect(dual.primary.version).toBe(2);
    expect(dual.secondary?.version).toBe(1);
  });
});

describe('lockoutConfig — normalizeIpBucket & computeLockoutKeys', () => {
  it('normalizes IPv4, IPv6, IPv4-mapped IPv6, and invalid inputs deterministically', () => {
    // IPv4 /24
    expect(normalizeIpBucket('203.0.113.10')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('203.0.113.20')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('198.51.100.10')).toBe('198.51.100.0/24');

    // IPv4-mapped IPv6 (dotted, uppercase, expanded, and hex form) -> IPv4 /24
    expect(normalizeIpBucket('::ffff:203.0.113.10')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('::FFFF:203.0.113.20')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('0:0:0:0:0:ffff:203.0.113.99')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('::ffff:cb00:710a')).toBe('203.0.113.0/24');
    expect(normalizeIpBucket('::ffff:198.51.100.10')).toBe('198.51.100.0/24');

    // IPv6 /48
    expect(normalizeIpBucket('2001:0DB8:0042:1234::5')).toBe('2001:db8:42::/48');
    expect(normalizeIpBucket('2001:db8:42:9999::1')).toBe('2001:db8:42::/48');
    expect(normalizeIpBucket('::1')).toBe('0:0:0::/48');

    // Invalid / missing
    expect(normalizeIpBucket('')).toBe('unknown');
    expect(normalizeIpBucket('   ')).toBe('unknown');
    expect(normalizeIpBucket(null)).toBe('unknown');
    expect(normalizeIpBucket(undefined)).toBe('unknown');
    expect(normalizeIpBucket('not-an-ip')).toBe('unknown');
    expect(normalizeIpBucket('999.999.999.999')).toBe('unknown');
  });

  it('produces deterministic 64-hex HMACs and symmetric Phase 1 / Phase 2 rotation pairs', () => {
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

    const a = computeLockoutKeys(phase1Cfg, '::ffff:203.0.113.10', '  Admin@Example.COM ');
    const b = computeLockoutKeys(phase1Cfg, '203.0.113.20', 'admin@example.com');
    const c = computeLockoutKeys(phase2Cfg, '203.0.113.10', 'admin@example.com');

    expect(a.ipBucket).toBe('203.0.113.0/24');
    expect(a.ipEmailKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.emailKey).toMatch(/^[0-9a-f]{64}$/);
    expect(a.ipEmailKey).not.toBe(a.emailKey);
    expect(a.ipEmailKey).not.toBe(a.secondaryIpEmailKey);

    // Same /24 subnet + case/whitespace-normalized email => identical HMACs
    expect(a).toEqual(b);

    // Phase 2 swaps primary and secondary HMACs symmetrically (and rollback swaps back)
    expect(c.keyVersion).toBe(2);
    expect(c.secondaryKeyVersion).toBe(1);
    expect(c.ipEmailKey).toBe(a.secondaryIpEmailKey);
    expect(c.emailKey).toBe(a.secondaryEmailKey);
    expect(c.secondaryIpEmailKey).toBe(a.ipEmailKey);
    expect(c.secondaryEmailKey).toBe(a.emailKey);
  });
});

describe('authRepository — progressive lockout wrapper SQL, parameter ordering & error handling', () => {
  it('does not expose internal auth_lock_scope_keys helper', () => {
    expect('lockScopeKeys' in authRepo).toBe(false);
    expect('authLockScopeKeys' in authRepo).toBe(false);
  });

  it('calls exact migration 009 SQL functions with exact parameter ordering and maps results safely', async () => {
    const cfg = getLockoutHmacConfig({
      AUTH_LOCKOUT_HMAC_KEY: KEY_V1,
      AUTH_LOCKOUT_HMAC_KEY_VERSION: '1',
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY: KEY_V2,
      AUTH_LOCKOUT_HMAC_KEY_SECONDARY_VERSION: '2',
    });
    const keys = computeLockoutKeys(cfg, '203.0.113.10', 'user@crm.local');
    const slotUuid = randomUUID();

    const query = vi.fn();
    const fakePool = { query } as unknown as pg.Pool;

    // 1. acquireLoginSlot
    query.mockResolvedValueOnce({
      rows: [{ allowed: true, retry_after_seconds: 0, slot_id: slotUuid, distributed_risk: false }],
    });
    const acq = await acquireLoginSlot(fakePool, { keys, maxInFlight: 3, leaseSeconds: 12 });
    expect(acq).toEqual({
      allowed: true,
      retryAfterSeconds: 0,
      slotId: slotUuid,
      distributedRisk: false,
    });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_acquire_login_slot($1::smallint, $2, $3, $4::smallint, $5, $6, $7::integer, $8::integer)'),
      [
        1,
        keys.ipEmailKey,
        keys.emailKey,
        2,
        keys.secondaryIpEmailKey,
        keys.secondaryEmailKey,
        3,
        12,
      ],
    );

    // 2. renewLoginSlot (null short-circuits; valid UUID queries)
    expect(await renewLoginSlot(fakePool, null)).toBe(false);
    expect(query).toHaveBeenCalledTimes(1);

    query.mockResolvedValueOnce({ rows: [{ renewed: true }] });
    expect(await renewLoginSlot(fakePool, slotUuid, 10)).toBe(true);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_renew_login_slot($1::uuid, $2::integer)'),
      [slotUuid, 10],
    );

    // 3. recordLoginFailure
    query.mockResolvedValueOnce({
      rows: [{ is_locked: true, retry_after_seconds: 30, distributed_risk: true }],
    });
    const fail = await recordLoginFailure(fakePool, { slotId: slotUuid, keys });
    expect(fail).toEqual({ isLocked: true, retryAfterSeconds: 30, distributedRisk: true });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_record_login_failure($1::uuid, $2::smallint, $3, $4, $5::smallint, $6, $7)'),
      [
        slotUuid,
        1,
        keys.ipEmailKey,
        keys.emailKey,
        2,
        keys.secondaryIpEmailKey,
        keys.secondaryEmailKey,
      ],
    );

    // 4. clearLoginLockout
    query.mockResolvedValueOnce({ rows: [] });
    await clearLoginLockout(fakePool, { slotId: slotUuid, keys });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_clear_login_lockout($1::uuid, $2::smallint, $3, $4::smallint, $5)'),
      [slotUuid, 1, keys.ipEmailKey, 2, keys.secondaryIpEmailKey],
    );

    // 5. releaseLoginSlot (null short-circuits; valid UUID queries)
    await releaseLoginSlot(fakePool, null);
    expect(query).toHaveBeenCalledTimes(4);

    query.mockResolvedValueOnce({ rows: [] });
    await releaseLoginSlot(fakePool, slotUuid);
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_release_login_slot($1::uuid)'),
      [slotUuid],
    );

    // 6. pruneStaleLoginLockouts
    query.mockResolvedValueOnce({
      rows: [{ deleted_lockouts: 4, deleted_slots: 2, skipped: false }],
    });
    const pruned = await pruneStaleLoginLockouts(fakePool, { olderThanSeconds: 7200, batchSize: 500 });
    expect(pruned).toEqual({ deletedLockouts: 4, deletedSlots: 2, skipped: false });
    expect(query).toHaveBeenLastCalledWith(
      expect.stringContaining('public.auth_prune_stale_login_lockouts(make_interval(secs => $1::double precision), $2::integer)'),
      [7200, 500],
    );

    // Empty-row defensive error handling
    query.mockResolvedValueOnce({ rows: [] });
    await expect(acquireLoginSlot(fakePool, { keys })).rejects.toThrow(/Failed to acquire login slot/);
    query.mockResolvedValueOnce({ rows: [] });
    await expect(recordLoginFailure(fakePool, { keys })).rejects.toThrow(
      /Failed to record login failure/,
    );
    query.mockResolvedValueOnce({ rows: [] });
    await expect(pruneStaleLoginLockouts(fakePool)).rejects.toThrow(
      /Failed to prune stale login lockouts/,
    );
  });
});

describe('authRepository — live crm_test integration with migration 009', () => {
  const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });

  afterAll(async () => {
    await authPool.end();
  });

  it('exercises acquire, renew, alternating Phase 1/2 failure mirroring, clear, release, and prune via authPool', async () => {
    const email = `repo.lockout.${randomUUID().slice(0, 8)}@crm.local`;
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

    const p1Keys = computeLockoutKeys(phase1Cfg, '::ffff:203.0.113.10', email);
    const p2Keys = computeLockoutKeys(phase2Cfg, '203.0.113.20', email);

    // Acquire + renew + fail 5 times alternating Phase 1 and Phase 2
    for (let i = 1; i <= 5; i++) {
      const keys = i % 2 === 1 ? p1Keys : p2Keys;
      const acq = await acquireLoginSlot(authPool, { keys });
      expect(acq.allowed).toBe(true);
      expect(acq.slotId).toBeTruthy();

      const renewed = await renewLoginSlot(authPool, acq.slotId, 10);
      expect(renewed).toBe(true);

      const fail = await recordLoginFailure(authPool, { slotId: acq.slotId, keys });
      expect(fail.isLocked).toBe(i === 5);
      expect(fail.retryAfterSeconds).toBe(i === 5 ? 30 : 0);

      // Idempotent release after failure recording is a safe no-op
      await releaseLoginSlot(authPool, acq.slotId);
    }

    // Locked across Phase 2 as well
    const blocked = await acquireLoginSlot(authPool, { keys: p2Keys });
    expect(blocked.allowed).toBe(false);
    expect(blocked.slotId).toBeNull();
    expect(blocked.retryAfterSeconds).toBeGreaterThanOrEqual(1);

    // Clear removes both v1 and v2 ip_email lockouts
    await clearLoginLockout(authPool, { keys: p2Keys });
    const reopened = await acquireLoginSlot(authPool, { keys: p1Keys });
    expect(reopened.allowed).toBe(true);
    await releaseLoginSlot(authPool, reopened.slotId);

    // Prune runs cleanly via authPool
    const prune = await pruneStaleLoginLockouts(authPool);
    expect(prune.skipped).toBe(false);
    expect(prune.deletedLockouts).toBeGreaterThanOrEqual(0);
    expect(prune.deletedSlots).toBeGreaterThanOrEqual(0);
  });
});
