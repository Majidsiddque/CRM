import { createHmac, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { getTestAdminDatabaseUrl, getTestAuthDatabaseUrl } from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const appPool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });

const KEY_V1 = 'test-hmac-key-v1-at-least-32-bytes-long-00000001';
const KEY_V2 = 'test-hmac-key-v2-at-least-32-bytes-long-00000002';

function hmacHex(secret: string, input: string): string {
  return createHmac('sha256', secret).update(input).digest('hex');
}

function makeTestKeys(tag: string, ipBucket = '203.0.113.0/24') {
  const email = `lockout.${tag}.${randomUUID().slice(0, 8)}@crm.local`;
  return {
    email,
    ipEmailV1: hmacHex(KEY_V1, `ip_email:${ipBucket}:${email}`),
    emailV1: hmacHex(KEY_V1, `email:${email}`),
    ipEmailV2: hmacHex(KEY_V2, `ip_email:${ipBucket}:${email}`),
    emailV2: hmacHex(KEY_V2, `email:${email}`),
  };
}

afterAll(async () => {
  await Promise.all([appPool.end(), authPool.end(), adminPool.end()]);
});

describe('migration 009 — progressive login lockout database foundation', () => {
  it('is idempotent when re-executed and includes the RDS ownership preamble', async () => {
    const migrationPath = resolve(
      process.cwd(),
      'db',
      'migrations',
      '009_auth_progressive_login_lockout.sql',
    );
    const sql = await readFile(migrationPath, 'utf8');
    expect(sql).toContain("EXECUTE format('GRANT auth_executor TO %I', current_user)");

    // Re-running migration 009 inside a transaction must succeed cleanly.
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
    } finally {
      client.release();
    }
  });

  it('enforces auth_executor ownership, SECURITY DEFINER, pinned search_path, and least-privilege grants', async () => {
    const expectedFunctions = [
      'auth_lock_scope_keys',
      'auth_acquire_login_slot',
      'auth_renew_login_slot',
      'auth_record_login_failure',
      'auth_clear_login_lockout',
      'auth_release_login_slot',
      'auth_prune_stale_login_lockouts',
    ];

    const fnRows = await adminPool.query<{
      proname: string;
      prosecdef: boolean;
      owner: string;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
      auth_exec: boolean;
    }>(
      `SELECT p.proname,
              p.prosecdef,
              pg_get_userbyid(p.proowner) AS owner,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('auth_app_user', p.oid, 'EXECUTE') AS auth_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = ANY($1::text[])
        ORDER BY p.proname`,
      [expectedFunctions],
    );

    expect(fnRows.rowCount).toBe(expectedFunctions.length);
    for (const row of fnRows.rows) {
      expect(row.prosecdef).toBe(true);
      expect(row.owner).toBe('auth_executor');
      expect(row.proconfig).toEqual(['search_path=pg_catalog, pg_temp']);
      expect(row.public_exec).toBe(false);
      expect(row.app_exec).toBe(false);
      if (row.proname === 'auth_lock_scope_keys') {
        expect(row.auth_exec).toBe(false);
      } else {
        expect(row.auth_exec).toBe(true);
      }
    }

    // Neither app_user nor auth_app_user may directly access either lockout table.
    await expect(appPool.query('SELECT * FROM public.auth_login_lockouts')).rejects.toThrow(
      /permission denied/,
    );
    await expect(appPool.query('SELECT * FROM public.auth_login_slots')).rejects.toThrow(
      /permission denied/,
    );
    await expect(authPool.query('SELECT * FROM public.auth_login_lockouts')).rejects.toThrow(
      /permission denied/,
    );
    await expect(authPool.query('SELECT * FROM public.auth_login_slots')).rejects.toThrow(
      /permission denied/,
    );

    // app_user cannot execute any lockout function; auth_app_user cannot call auth_lock_scope_keys.
    const k = makeTestKeys('priv');
    await expect(
      appPool.query('SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)', [
        k.ipEmailV1,
        k.emailV1,
      ]),
    ).rejects.toThrow(/permission denied/);
    await expect(
      authPool.query("SELECT public.auth_lock_scope_keys('ip_email', 1::smallint, $1)", [
        k.ipEmailV1,
      ]),
    ).rejects.toThrow(/permission denied/);
  });

  it('rejects invalid keys, invalid versions, duplicate versions, and mismatched secondary args before mutation', async () => {
    const k = makeTestKeys('invalid');

    await expect(
      authPool.query('SELECT * FROM public.auth_acquire_login_slot(0::smallint, $1, $2)', [
        k.ipEmailV1,
        k.emailV1,
      ]),
    ).rejects.toThrow(/Invalid lockout key version/);

    await expect(
      authPool.query('SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)', [
        'not-a-hex-digest',
        k.emailV1,
      ]),
    ).rejects.toThrow(/Invalid ip_email lockout key format/);

    await expect(
      authPool.query('SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)', [
        k.ipEmailV1,
        k.emailV1.toUpperCase(),
      ]),
    ).rejects.toThrow(/Invalid email lockout key format/);

    // Duplicate primary and secondary key version rejected
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 1::smallint, $3, $4)',
        [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
      ),
    ).rejects.toThrow(/Secondary lockout key version must differ from primary key version/);

    // Missing secondary email key when secondary version is provided
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, NULL)',
        [k.ipEmailV1, k.emailV1, k.ipEmailV2],
      ),
    ).rejects.toThrow(/must all be provided or all NULL/);

    // Invalid email key in auth_record_login_failure must fail BEFORE acquiring the ip_email advisory lock
    const holder = await authPool.connect();
    try {
      await holder.query('BEGIN');
      await holder.query(
        'SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)',
        [k.ipEmailV1, k.emailV1],
      );
      // Because holder holds the ip_email advisory lock, this would deadlock/block if validation ran after locking
      await expect(
        authPool.query(
          'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2)',
          [k.ipEmailV1, 'INVALID-EMAIL-KEY'],
        ),
      ).rejects.toThrow(/Invalid email lockout key format/);
      await holder.query('ROLLBACK');
    } finally {
      await holder.query('ROLLBACK').catch(() => undefined);
      holder.release();
    }

    const countRes = await adminPool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM public.auth_login_lockouts WHERE scope_key IN ($1, $2)`,
      [k.ipEmailV1, k.emailV1],
    );
    expect(Number(countRes.rows[0]?.cnt)).toBe(0);
  });

  it('enforces escalation ladder: 1..4 do not lock, 5th locks 30s, 6..9 escalate to 1800s cap', async () => {
    const k = makeTestKeys('ladder');

    for (let i = 1; i <= 4; i++) {
      const slot = await authPool.query<{
        allowed: boolean;
        retry_after_seconds: number;
        slot_id: string | null;
        distributed_risk: boolean;
      }>('SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)', [
        k.ipEmailV1,
        k.emailV1,
      ]);
      expect(slot.rows[0]?.allowed).toBe(true);
      expect(slot.rows[0]?.slot_id).toBeTruthy();

      const fail = await authPool.query<{
        is_locked: boolean;
        retry_after_seconds: number;
        distributed_risk: boolean;
      }>('SELECT * FROM public.auth_record_login_failure($1::uuid, 1::smallint, $2, $3)', [
        slot.rows[0]!.slot_id,
        k.ipEmailV1,
        k.emailV1,
      ]);
      expect(fail.rows[0]).toEqual({
        is_locked: false,
        retry_after_seconds: 0,
        distributed_risk: false,
      });
    }

    // 5th failure triggers 30s lockout
    const slot5 = await authPool.query<{ allowed: boolean; slot_id: string | null }>(
      'SELECT allowed, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2)',
      [k.ipEmailV1, k.emailV1],
    );
    expect(slot5.rows[0]?.allowed).toBe(true);
    const fail5 = await authPool.query<{
      is_locked: boolean;
      retry_after_seconds: number;
      distributed_risk: boolean;
    }>('SELECT * FROM public.auth_record_login_failure($1::uuid, 1::smallint, $2, $3)', [
      slot5.rows[0]!.slot_id,
      k.ipEmailV1,
      k.emailV1,
    ]);
    expect(fail5.rows[0]).toEqual({
      is_locked: true,
      retry_after_seconds: 30,
      distributed_risk: false,
    });

    // Admission while locked is rejected with Retry-After in 1..30s
    const blocked = await authPool.query<{
      allowed: boolean;
      retry_after_seconds: number;
      slot_id: string | null;
    }>(
      'SELECT allowed, retry_after_seconds, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2)',
      [k.ipEmailV1, k.emailV1],
    );
    expect(blocked.rows[0]?.allowed).toBe(false);
    expect(blocked.rows[0]?.slot_id).toBeNull();
    expect(blocked.rows[0]?.retry_after_seconds).toBeGreaterThanOrEqual(1);
    expect(blocked.rows[0]?.retry_after_seconds).toBeLessThanOrEqual(30);

    // Failures 6..10 escalate 60 -> 300 -> 900 -> 1800 -> 1800 (cap) and trigger distributed_risk at 10
    const expectedWaits = [60, 300, 900, 1800, 1800];
    for (let idx = 0; idx < expectedWaits.length; idx++) {
      const f = await authPool.query<{
        is_locked: boolean;
        retry_after_seconds: number;
        distributed_risk: boolean;
      }>('SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2)', [
        k.ipEmailV1,
        k.emailV1,
      ]);
      expect(f.rows[0]?.is_locked).toBe(true);
      expect(f.rows[0]?.retry_after_seconds).toBe(expectedWaits[idx]);
      expect(f.rows[0]?.distributed_risk).toBe(idx === 4); // 10th total failure
    }
  });

  it('mirrors failure counters across alternating Phase 1 (v1/v2) and Phase 2 (v2/v1) instances without splitting or double-counting', async () => {
    const k = makeTestKeys('rotation');

    // Alternating Phase 1 (primary=1, secondary=2) and Phase 2 (primary=2, secondary=1)
    for (let attempt = 1; attempt <= 5; attempt++) {
      const isPhase1 = attempt % 2 === 1;
      const pVer = isPhase1 ? 1 : 2;
      const sVer = isPhase1 ? 2 : 1;
      const pIp = isPhase1 ? k.ipEmailV1 : k.ipEmailV2;
      const pEmail = isPhase1 ? k.emailV1 : k.emailV2;
      const sIp = isPhase1 ? k.ipEmailV2 : k.ipEmailV1;
      const sEmail = isPhase1 ? k.emailV2 : k.emailV1;

      const slot = await authPool.query<{
        allowed: boolean;
        slot_id: string | null;
        distributed_risk: boolean;
      }>(
        'SELECT allowed, slot_id, distributed_risk FROM public.auth_acquire_login_slot($1::smallint, $2, $3, $4::smallint, $5, $6)',
        [pVer, pIp, pEmail, sVer, sIp, sEmail],
      );
      expect(slot.rows[0]?.allowed).toBe(true);
      expect(slot.rows[0]?.distributed_risk).toBe(false);

      const fail = await authPool.query<{
        is_locked: boolean;
        retry_after_seconds: number;
        distributed_risk: boolean;
      }>(
        'SELECT * FROM public.auth_record_login_failure($1::uuid, $2::smallint, $3, $4, $5::smallint, $6, $7)',
        [slot.rows[0]!.slot_id, pVer, pIp, pEmail, sVer, sIp, sEmail],
      );

      if (attempt < 5) {
        expect(fail.rows[0]).toEqual({
          is_locked: false,
          retry_after_seconds: 0,
          distributed_risk: false,
        });
      } else {
        // Exact 5th total failure must trigger the 30-second lockout!
        expect(fail.rows[0]).toEqual({
          is_locked: true,
          retry_after_seconds: 30,
          distributed_risk: false,
        });
      }
    }

    // Verify mirrored rows in DB are identical for both v1 and v2 (both ip_email and email)
    const rows = await adminPool.query<{
      scope_type: string;
      key_version: number;
      failed_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT scope_type, key_version, failed_attempts, locked_until
         FROM public.auth_login_lockouts
        WHERE scope_key IN ($1, $2, $3, $4)
        ORDER BY scope_type, key_version`,
      [k.ipEmailV1, k.ipEmailV2, k.emailV1, k.emailV2],
    );
    expect(rows.rowCount).toBe(4);
    const emailRows = rows.rows.filter((r) => r.scope_type === 'email');
    const ipRows = rows.rows.filter((r) => r.scope_type === 'ip_email');
    expect(emailRows.map((r) => r.failed_attempts)).toEqual([5, 5]);
    expect(emailRows.map((r) => r.locked_until)).toEqual([null, null]);
    expect(ipRows.map((r) => r.failed_attempts)).toEqual([5, 5]);
    expect(ipRows[0]?.locked_until?.getTime()).toBe(ipRows[1]?.locked_until?.getTime());

    // Admission check from Phase 2 (v2/v1), Phase 3 (v2 only), and Rollback (v1/v2):
    // all observe the active lockout AND distributed_risk = false (proving MAX, not SUM=10!)
    const phase2Check = await authPool.query<{
      allowed: boolean;
      retry_after_seconds: number;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, retry_after_seconds, distributed_risk FROM public.auth_acquire_login_slot(2::smallint, $1, $2, 1::smallint, $3, $4)',
      [k.ipEmailV2, k.emailV2, k.ipEmailV1, k.emailV1],
    );
    expect(phase2Check.rows[0]?.allowed).toBe(false);
    expect(phase2Check.rows[0]?.distributed_risk).toBe(false);

    const phase3Check = await authPool.query<{
      allowed: boolean;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, distributed_risk FROM public.auth_acquire_login_slot(2::smallint, $1, $2)',
      [k.ipEmailV2, k.emailV2],
    );
    expect(phase3Check.rows[0]).toEqual({ allowed: false, distributed_risk: false });

    const rollbackCheck = await authPool.query<{
      allowed: boolean;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, distributed_risk FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 2::smallint, $3, $4)',
      [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
    );
    expect(rollbackCheck.rows[0]).toEqual({ allowed: false, distributed_risk: false });

    // Failures 6..10 alternating across Phase 1 & Phase 2 flip distributed_risk on exact 10th total failure
    for (let attempt = 6; attempt <= 10; attempt++) {
      const isPhase1 = attempt % 2 === 1;
      const fail = await authPool.query<{ distributed_risk: boolean }>(
        'SELECT distributed_risk FROM public.auth_record_login_failure(NULL, $1::smallint, $2, $3, $4::smallint, $5, $6)',
        isPhase1
          ? [1, k.ipEmailV1, k.emailV1, 2, k.ipEmailV2, k.emailV2]
          : [2, k.ipEmailV2, k.emailV2, 1, k.ipEmailV1, k.emailV1],
      );
      expect(fail.rows[0]?.distributed_risk).toBe(attempt === 10);
    }

    // Clear removes BOTH v1 and v2 ip_email rows, while preserving email distributed-risk rows
    await authPool.query(
      'SELECT public.auth_clear_login_lockout(NULL, 2::smallint, $1, 1::smallint, $2)',
      [k.ipEmailV2, k.ipEmailV1],
    );
    const afterClear = await authPool.query<{
      allowed: boolean;
      slot_id: string | null;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, slot_id, distributed_risk FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 2::smallint, $3, $4)',
      [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
    );
    expect(afterClear.rows[0]?.allowed).toBe(true);
    expect(afterClear.rows[0]?.distributed_risk).toBe(true);
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [
      afterClear.rows[0]!.slot_id,
    ]);
  });

  it('enforces shared 2-slot admission limit across primary and secondary key versions', async () => {
    const k = makeTestKeys('slots');

    // Phase 1 instance acquires slot 1 under v1
    const s1 = await authPool.query<{ allowed: boolean; slot_id: string | null }>(
      'SELECT allowed, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 2::smallint, $3, $4, 2, 10)',
      [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
    );
    expect(s1.rows[0]?.allowed).toBe(true);

    // Phase 2 instance acquires slot 2 under v2
    const s2 = await authPool.query<{ allowed: boolean; slot_id: string | null }>(
      'SELECT allowed, slot_id FROM public.auth_acquire_login_slot(2::smallint, $1, $2, 1::smallint, $3, $4, 2, 10)',
      [k.ipEmailV2, k.emailV2, k.ipEmailV1, k.emailV1],
    );
    expect(s2.rows[0]?.allowed).toBe(true);

    // 3rd concurrent request from either Phase 1 or Phase 2 is rejected (shared limit = 2)
    const s3 = await authPool.query<{
      allowed: boolean;
      retry_after_seconds: number;
      slot_id: string | null;
    }>(
      'SELECT allowed, retry_after_seconds, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 2::smallint, $3, $4, 2, 10)',
      [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
    );
    expect(s3.rows[0]).toEqual({ allowed: false, retry_after_seconds: 2, slot_id: null });

    // Releasing slot 1 (idempotently twice) frees exactly slot 1 and never touches slot 2
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [s1.rows[0]!.slot_id]);
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [s1.rows[0]!.slot_id]);

    const remaining = await adminPool.query<{ slot_id: string }>(
      'SELECT slot_id FROM public.auth_login_slots WHERE slot_id = $1::uuid',
      [s2.rows[0]!.slot_id],
    );
    expect(remaining.rowCount).toBe(1);

    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [s2.rows[0]!.slot_id]);
  });

  it('serializes admission racing with failure #5 recording so post-lockout admission cannot slip through', async () => {
    const k = makeTestKeys('race');

    // Seed 4 prior failures
    for (let i = 0; i < 4; i++) {
      await authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
      );
    }

    // Hold failure #5 open inside a transaction before COMMIT
    const writer = await authPool.connect();
    const reader = await authPool.connect();
    try {
      await writer.query('BEGIN');
      await writer.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
      );

      let readerSettled = false;
      const readerPromise = reader
        .query<{ allowed: boolean; retry_after_seconds: number; slot_id: string | null }>(
          'SELECT allowed, retry_after_seconds, slot_id FROM public.auth_acquire_login_slot(2::smallint, $1, $2, 1::smallint, $3, $4)',
          [k.ipEmailV2, k.emailV2, k.ipEmailV1, k.emailV1],
        )
        .then((res) => {
          readerSettled = true;
          return res;
        });

      // Wait briefly to confirm reader is blocked on the shared advisory lock
      await new Promise((r) => setTimeout(r, 150));
      expect(readerSettled).toBe(false);

      await writer.query('COMMIT');
      const readerRes = await readerPromise;
      expect(readerSettled).toBe(true);
      expect(readerRes.rows[0]?.allowed).toBe(false);
      expect(readerRes.rows[0]?.slot_id).toBeNull();
      expect(readerRes.rows[0]?.retry_after_seconds).toBeGreaterThanOrEqual(1);
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined);
      writer.release();
      reader.release();
    }
  });

  it('supports renewable leases with 15s heartbeat clamp, 60s lifetime cap, and token-specific expiry safety', async () => {
    const k = makeTestKeys('lease');

    const s1 = await authPool.query<{ allowed: boolean; slot_id: string | null }>(
      'SELECT allowed, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2, NULL, NULL, NULL, 2, 5)',
      [k.ipEmailV1, k.emailV1],
    );
    const slot1 = s1.rows[0]!.slot_id!;

    const s2 = await authPool.query<{ allowed: boolean; slot_id: string | null }>(
      'SELECT allowed, slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2, NULL, NULL, NULL, 2, 10)',
      [k.ipEmailV1, k.emailV1],
    );
    const slot2 = s2.rows[0]!.slot_id!;

    // Renewal with 999s is clamped to <= 15s and succeeds
    const renewed = await authPool.query<{ renewed: boolean }>(
      'SELECT public.auth_renew_login_slot($1::uuid, 999) AS renewed',
      [slot1],
    );
    expect(renewed.rows[0]?.renewed).toBe(true);

    // Aging slot1 past the 60-second absolute lifetime ceiling causes renewal to return false
    await adminPool.query(
      `UPDATE public.auth_login_slots
          SET acquired_at = now() - INTERVAL '61 seconds',
              renewed_at = now() - INTERVAL '10 seconds',
              expires_at = now() - INTERVAL '1 second'
        WHERE slot_id = $1::uuid`,
      [slot1],
    );
    const expiredRenew = await authPool.query<{ renewed: boolean }>(
      'SELECT public.auth_renew_login_slot($1::uuid, 10) AS renewed',
      [slot1],
    );
    expect(expiredRenew.rows[0]?.renewed).toBe(false);

    // Releasing expired slot1 never affects active slot2
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [slot1]);
    const stillAlive = await adminPool.query<{ slot_id: string }>(
      'SELECT slot_id FROM public.auth_login_slots WHERE slot_id = $1::uuid',
      [slot2],
    );
    expect(stillAlive.rowCount).toBe(1);

    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [slot2]);
  });

  it('prevents cross-IP failures from hard-locking clean IP users and enforces email NULL locked_until CHECK', async () => {
    const email = `victim.${randomUUID().slice(0, 8)}@crm.local`;
    const emailKey = hmacHex(KEY_V1, `email:${email}`);
    const attackerIpKey = hmacHex(KEY_V1, `ip_email:198.51.100.0/24:${email}`);
    const cleanIpKey = hmacHex(KEY_V1, `ip_email:203.0.113.0/24:${email}`);

    // 10 failures from attacker subnet
    for (let i = 0; i < 10; i++) {
      await authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2)',
        [attackerIpKey, emailKey],
      );
    }

    // Clean IP user is NOT hard-locked, only flagged with distributed_risk = true
    const cleanAdmission = await authPool.query<{
      allowed: boolean;
      retry_after_seconds: number;
      slot_id: string | null;
      distributed_risk: boolean;
    }>('SELECT * FROM public.auth_acquire_login_slot(1::smallint, $1, $2)', [
      cleanIpKey,
      emailKey,
    ]);
    expect(cleanAdmission.rows[0]?.allowed).toBe(true);
    expect(cleanAdmission.rows[0]?.retry_after_seconds).toBe(0);
    expect(cleanAdmission.rows[0]?.slot_id).toBeTruthy();
    expect(cleanAdmission.rows[0]?.distributed_risk).toBe(true);

    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [
      cleanAdmission.rows[0]!.slot_id,
    ]);

    // DB CHECK constraint explicitly forbids non-null locked_until on scope_type = 'email'
    await expect(
      adminPool.query(
        `UPDATE public.auth_login_lockouts
            SET locked_until = now() + INTERVAL '5 minutes'
          WHERE scope_type = 'email' AND key_version = 1 AND scope_key = $1`,
        [emailKey],
      ),
    ).rejects.toThrow(/chk_auth_login_lockouts_no_global_email_lock/);
  });

  it('uses singleton advisory lock 804213 for bounded cleanup and never deletes active lockouts or unexpired slots', async () => {
    const stale = makeTestKeys('cleanup-stale');
    const active = makeTestKeys('cleanup-active');

    // Insert one stale lockout (> 24h old), one active locked lockout, one expired slot, and one active slot
    await adminPool.query(
      `INSERT INTO public.auth_login_lockouts
         (scope_type, key_version, scope_key, failed_attempts, first_failed_at, last_failed_at, locked_until, updated_at)
       VALUES
         ('ip_email', 1, $1, 3, now() - INTERVAL '30 hours', now() - INTERVAL '25 hours', NULL, now() - INTERVAL '25 hours'),
         ('ip_email', 1, $2, 5, now() - INTERVAL '2 minutes', now(), now() + INTERVAL '5 minutes', now())`,
      [stale.ipEmailV1, active.ipEmailV1],
    );

    const expiredSlotRes = await adminPool.query<{ slot_id: string }>(
      `INSERT INTO public.auth_login_slots (key_version, ip_email_key, acquired_at, renewed_at, expires_at)
       VALUES (1, $1, now() - INTERVAL '30 seconds', now() - INTERVAL '20 seconds', now() - INTERVAL '10 seconds')
       RETURNING slot_id`,
      [stale.ipEmailV1],
    );
    const activeSlotRes = await adminPool.query<{ slot_id: string }>(
      `INSERT INTO public.auth_login_slots (key_version, ip_email_key, acquired_at, renewed_at, expires_at)
       VALUES (1, $1, now(), now(), now() + INTERVAL '10 seconds')
       RETURNING slot_id`,
      [active.ipEmailV1],
    );

    // Hold singleton advisory lock 804213 in another transaction -> concurrent cleanup skips immediately
    const locker = await adminPool.connect();
    try {
      await locker.query('BEGIN');
      await locker.query('SELECT pg_advisory_xact_lock(804213)');

      const skippedRes = await authPool.query<{
        deleted_lockouts: number;
        deleted_slots: number;
        skipped: boolean;
      }>("SELECT * FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 1000)");
      expect(skippedRes.rows[0]).toEqual({
        deleted_lockouts: 0,
        deleted_slots: 0,
        skipped: true,
      });

      await locker.query('COMMIT');
    } finally {
      await locker.query('ROLLBACK').catch(() => undefined);
      locker.release();
    }

    // Now cleanup acquires lock 804213, deletes stale/expired rows, and preserves active rows
    const pruneRes = await authPool.query<{
      deleted_lockouts: number;
      deleted_slots: number;
      skipped: boolean;
    }>("SELECT * FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 1000)");
    expect(pruneRes.rows[0]?.skipped).toBe(false);
    expect(pruneRes.rows[0]?.deleted_lockouts).toBeGreaterThanOrEqual(1);
    expect(pruneRes.rows[0]?.deleted_slots).toBeGreaterThanOrEqual(1);

    const staleLockoutLeft = await adminPool.query(
      'SELECT 1 FROM public.auth_login_lockouts WHERE scope_key = $1',
      [stale.ipEmailV1],
    );
    expect(staleLockoutLeft.rowCount).toBe(0);

    const activeLockoutLeft = await adminPool.query(
      'SELECT 1 FROM public.auth_login_lockouts WHERE scope_key = $1',
      [active.ipEmailV1],
    );
    expect(activeLockoutLeft.rowCount).toBe(1);

    const expiredSlotLeft = await adminPool.query(
      'SELECT 1 FROM public.auth_login_slots WHERE slot_id = $1::uuid',
      [expiredSlotRes.rows[0]!.slot_id],
    );
    expect(expiredSlotLeft.rowCount).toBe(0);

    const activeSlotLeft = await adminPool.query(
      'SELECT 1 FROM public.auth_login_slots WHERE slot_id = $1::uuid',
      [activeSlotRes.rows[0]!.slot_id],
    );
    expect(activeSlotLeft.rowCount).toBe(1);

    // Clean up our active test slot
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [
      activeSlotRes.rows[0]!.slot_id,
    ]);
  });

  it('A. cleanup skips a slot locked by a concurrent renewal transaction (FOR UPDATE SKIP LOCKED + EvalPlanQual safety)', async () => {
    const k = makeTestKeys('cleanup-vs-renew');
    const slotRes = await adminPool.query<{ slot_id: string }>(
      `INSERT INTO public.auth_login_slots (key_version, ip_email_key, acquired_at, renewed_at, expires_at)
       VALUES (1, $1, now() - INTERVAL '5 seconds', now() - INTERVAL '5 seconds', now() + INTERVAL '200 milliseconds')
       RETURNING slot_id`,
      [k.ipEmailV1],
    );
    const slotId = slotRes.rows[0]!.slot_id;

    const connA = await authPool.connect();
    const connB = await authPool.connect();
    try {
      // Transaction A renews the slot and holds its row lock open
      await connA.query('BEGIN');
      const renewRes = await connA.query<{ renewed: boolean }>(
        'SELECT public.auth_renew_login_slot($1::uuid, 10) AS renewed',
        [slotId],
      );
      expect(renewRes.rows[0]?.renewed).toBe(true);

      // Advance past the old committed expires_at (+200ms) so Transaction B's snapshot sees the old tuple as expired
      await new Promise((r) => setTimeout(r, 250));

      // Transaction B runs cleanup; FOR UPDATE SKIP LOCKED skips the locked slot without blocking or deleting
      const pruneRes = await connB.query<{ skipped: boolean }>(
        "SELECT skipped FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 1000)",
      );
      expect(pruneRes.rows[0]?.skipped).toBe(false);

      // Transaction A commits the renewal
      await connA.query('COMMIT');

      const check = await adminPool.query<{ future_ok: boolean }>(
        `SELECT (expires_at > now() + INTERVAL '5 seconds') AS future_ok
           FROM public.auth_login_slots
          WHERE slot_id = $1::uuid`,
        [slotId],
      );
      expect(check.rowCount).toBe(1);
      expect(check.rows[0]?.future_ok).toBe(true);
    } finally {
      await connA.query('ROLLBACK').catch(() => undefined);
      connA.release();
      connB.release();
      await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [slotId]);
    }
  });

  it('B. cleanup skips a stale lockout row locked by a concurrent failure update', async () => {
    const k = makeTestKeys('cleanup-vs-failure');
    await adminPool.query(
      `INSERT INTO public.auth_login_lockouts
         (scope_type, key_version, scope_key, failed_attempts, first_failed_at, last_failed_at, locked_until, updated_at)
       VALUES
         ('ip_email', 1, $1, 3, now() - INTERVAL '30 hours', now() - INTERVAL '25 hours', NULL, now() - INTERVAL '25 hours')`,
      [k.ipEmailV1],
    );

    const connA = await authPool.connect();
    const connB = await authPool.connect();
    try {
      // Transaction A updates the stale lockout row and holds the transaction open
      await connA.query('BEGIN');
      await connA.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2)',
        [k.ipEmailV1, k.emailV1],
      );

      // Transaction B runs cleanup while A holds the row lock
      const pruneRes = await connB.query<{ skipped: boolean }>(
        "SELECT skipped FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 1000)",
      );
      expect(pruneRes.rows[0]?.skipped).toBe(false);

      await connA.query('COMMIT');

      const row = await adminPool.query<{ failed_attempts: number; is_fresh: boolean }>(
        `SELECT failed_attempts, (last_failed_at >= now() - INTERVAL '1 minute') AS is_fresh
           FROM public.auth_login_lockouts
          WHERE scope_type = 'ip_email' AND key_version = 1 AND scope_key = $1`,
        [k.ipEmailV1],
      );
      expect(row.rowCount).toBe(1);
      expect(row.rows[0]).toEqual({ failed_attempts: 1, is_fresh: true });
    } finally {
      await connA.query('ROLLBACK').catch(() => undefined);
      connA.release();
      connB.release();
    }
  });

  it('C. serializes successful clearing racing with failure recording in both orders across Phase 1 and Phase 2', async () => {
    async function waitForAdvisoryWait(backendPid: number): Promise<void> {
      for (let i = 0; i < 100; i++) {
        const res = await adminPool.query<{ wait_event: string | null }>(
          'SELECT wait_event FROM pg_catalog.pg_stat_activity WHERE pid = $1',
          [backendPid],
        );
        if (res.rows[0]?.wait_event === 'advisory') return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for backend ${backendPid} to block on advisory lock`);
    }

    // Order 1: Failure #5 (Phase 1) holds lock -> Clear (Phase 2) waits -> commits -> final state is cleared
    const k1 = makeTestKeys('clear-race-1');
    for (let i = 0; i < 4; i++) {
      await authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k1.ipEmailV1, k1.emailV1, k1.ipEmailV2, k1.emailV2],
      );
    }

    const connA1 = await authPool.connect();
    const connB1 = await authPool.connect();
    try {
      const pidB1 = (await connB1.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await connA1.query('BEGIN');
      await connA1.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k1.ipEmailV1, k1.emailV1, k1.ipEmailV2, k1.emailV2],
      );

      const clearPromise = connB1.query(
        'SELECT public.auth_clear_login_lockout(NULL, 2::smallint, $1, 1::smallint, $2)',
        [k1.ipEmailV2, k1.ipEmailV1],
      );
      await waitForAdvisoryWait(pidB1);
      await connA1.query('COMMIT');
      await clearPromise;

      const remaining1 = await adminPool.query(
        `SELECT 1 FROM public.auth_login_lockouts
          WHERE scope_type = 'ip_email' AND scope_key IN ($1, $2)`,
        [k1.ipEmailV1, k1.ipEmailV2],
      );
      expect(remaining1.rowCount).toBe(0);
    } finally {
      await connA1.query('ROLLBACK').catch(() => undefined);
      connA1.release();
      connB1.release();
    }

    // Order 2: Clear (Phase 2) holds lock -> Failure (Phase 1) waits -> commits -> final state has count = 1, unlocked
    const k2 = makeTestKeys('clear-race-2');
    for (let i = 0; i < 5; i++) {
      await authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k2.ipEmailV1, k2.emailV1, k2.ipEmailV2, k2.emailV2],
      );
    }

    const connA2 = await authPool.connect();
    const connB2 = await authPool.connect();
    try {
      const pidB2 = (await connB2.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await connA2.query('BEGIN');
      await connA2.query(
        'SELECT public.auth_clear_login_lockout(NULL, 2::smallint, $1, 1::smallint, $2)',
        [k2.ipEmailV2, k2.ipEmailV1],
      );

      const failPromise = connB2.query<{ is_locked: boolean; retry_after_seconds: number }>(
        'SELECT is_locked, retry_after_seconds FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k2.ipEmailV1, k2.emailV1, k2.ipEmailV2, k2.emailV2],
      );
      await waitForAdvisoryWait(pidB2);
      await connA2.query('COMMIT');
      const failRes = await failPromise;

      expect(failRes.rows[0]).toEqual({ is_locked: false, retry_after_seconds: 0 });
      const rows2 = await adminPool.query<{ key_version: number; failed_attempts: number }>(
        `SELECT key_version, failed_attempts
           FROM public.auth_login_lockouts
          WHERE scope_type = 'ip_email' AND scope_key IN ($1, $2)
          ORDER BY key_version`,
        [k2.ipEmailV1, k2.ipEmailV2],
      );
      expect(rows2.rows).toEqual([
        { key_version: 1, failed_attempts: 1 },
        { key_version: 2, failed_attempts: 1 },
      ]);
    } finally {
      await connA2.query('ROLLBACK').catch(() => undefined);
      connA2.release();
      connB2.release();
    }
  });

  it('D. handles concurrent multi-IP failures on the same email across Phase 1 and Phase 2 with no lost updates or double-counting', async () => {
    const email = `spray.${randomUUID().slice(0, 8)}@crm.local`;
    const emailV1 = hmacHex(KEY_V1, `email:${email}`);
    const emailV2 = hmacHex(KEY_V2, `email:${email}`);

    const runWave = async (startIdx: number, count: number) => {
      await Promise.all(
        Array.from({ length: count }, (_, offset) => {
          const idx = startIdx + offset;
          const ipBucket = `198.51.${idx}.0/24`;
          const ipV1 = hmacHex(KEY_V1, `ip_email:${ipBucket}:${email}`);
          const ipV2 = hmacHex(KEY_V2, `ip_email:${ipBucket}:${email}`);
          const isPhase1 = idx % 2 === 0;
          return authPool.query(
            'SELECT * FROM public.auth_record_login_failure(NULL, $1::smallint, $2, $3, $4::smallint, $5, $6)',
            isPhase1 ? [1, ipV1, emailV1, 2, ipV2, emailV2] : [2, ipV2, emailV2, 1, ipV1, emailV1],
          );
        }),
      );
    };

    // Wave 1: 6 concurrent failures from 6 distinct IP buckets
    await runWave(1, 6);
    const wave1Rows = await adminPool.query<{ key_version: number; failed_attempts: number }>(
      `SELECT key_version, failed_attempts
         FROM public.auth_login_lockouts
        WHERE scope_type = 'email' AND scope_key IN ($1, $2)
        ORDER BY key_version`,
      [emailV1, emailV2],
    );
    expect(wave1Rows.rows).toEqual([
      { key_version: 1, failed_attempts: 6 },
      { key_version: 2, failed_attempts: 6 },
    ]);

    // At 6 mirrored failures, MAX = 6 (< 10) -> distributed_risk must be false (not SUM = 12!)
    const cleanIpV1 = hmacHex(KEY_V1, `ip_email:203.0.113.0/24:${email}`);
    const cleanIpV2 = hmacHex(KEY_V2, `ip_email:203.0.113.0/24:${email}`);
    const check6 = await authPool.query<{
      allowed: boolean;
      slot_id: string | null;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, slot_id, distributed_risk FROM public.auth_acquire_login_slot(2::smallint, $1, $2, 1::smallint, $3, $4)',
      [cleanIpV2, emailV2, cleanIpV1, emailV1],
    );
    expect(check6.rows[0]?.allowed).toBe(true);
    expect(check6.rows[0]?.distributed_risk).toBe(false);
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [
      check6.rows[0]!.slot_id,
    ]);

    // Wave 2: 4 more concurrent failures (total 10) -> distributed_risk becomes true
    await runWave(7, 4);
    const wave2Rows = await adminPool.query<{ key_version: number; failed_attempts: number }>(
      `SELECT key_version, failed_attempts
         FROM public.auth_login_lockouts
        WHERE scope_type = 'email' AND scope_key IN ($1, $2)
        ORDER BY key_version`,
      [emailV1, emailV2],
    );
    expect(wave2Rows.rows).toEqual([
      { key_version: 1, failed_attempts: 10 },
      { key_version: 2, failed_attempts: 10 },
    ]);

    const check10 = await authPool.query<{
      allowed: boolean;
      slot_id: string | null;
      distributed_risk: boolean;
    }>(
      'SELECT allowed, slot_id, distributed_risk FROM public.auth_acquire_login_slot(1::smallint, $1, $2, 2::smallint, $3, $4)',
      [cleanIpV1, emailV1, cleanIpV2, emailV2],
    );
    expect(check10.rows[0]?.allowed).toBe(true);
    expect(check10.rows[0]?.distributed_risk).toBe(true);
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [
      check10.rows[0]!.slot_id,
    ]);
  });

  it('E. resets stale failure counts to 1 and clears expired lockouts after the 1-hour decay window', async () => {
    const k = makeTestKeys('decay');
    for (let i = 0; i < 5; i++) {
      await authPool.query(
        'SELECT * FROM public.auth_record_login_failure(NULL, 1::smallint, $1, $2, 2::smallint, $3, $4)',
        [k.ipEmailV1, k.emailV1, k.ipEmailV2, k.emailV2],
      );
    }

    // Backdate both mirrored ip_email and email rows past the 1-hour inactivity decay cutoff
    await adminPool.query(
      `UPDATE public.auth_login_lockouts
          SET first_failed_at = now() - INTERVAL '2 hours',
              last_failed_at = now() - INTERVAL '61 minutes',
              locked_until = CASE WHEN scope_type = 'ip_email' THEN now() - INTERVAL '31 minutes' ELSE NULL END,
              updated_at = now() - INTERVAL '61 minutes'
        WHERE scope_key IN ($1, $2, $3, $4)`,
      [k.ipEmailV1, k.ipEmailV2, k.emailV1, k.emailV2],
    );

    const nextFail = await authPool.query<{
      is_locked: boolean;
      retry_after_seconds: number;
      distributed_risk: boolean;
    }>(
      'SELECT * FROM public.auth_record_login_failure(NULL, 2::smallint, $1, $2, 1::smallint, $3, $4)',
      [k.ipEmailV2, k.emailV2, k.ipEmailV1, k.emailV1],
    );
    expect(nextFail.rows[0]).toEqual({
      is_locked: false,
      retry_after_seconds: 0,
      distributed_risk: false,
    });

    const rows = await adminPool.query<{
      scope_type: string;
      key_version: number;
      failed_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT scope_type, key_version, failed_attempts, locked_until
         FROM public.auth_login_lockouts
        WHERE scope_key IN ($1, $2, $3, $4)
        ORDER BY scope_type, key_version`,
      [k.ipEmailV1, k.ipEmailV2, k.emailV1, k.emailV2],
    );
    expect(rows.rows).toEqual([
      { scope_type: 'email', key_version: 1, failed_attempts: 1, locked_until: null },
      { scope_type: 'email', key_version: 2, failed_attempts: 1, locked_until: null },
      { scope_type: 'ip_email', key_version: 1, failed_attempts: 1, locked_until: null },
      { scope_type: 'ip_email', key_version: 2, failed_attempts: 1, locked_until: null },
    ]);
  });

  it('F. enforces p_batch_size bound when pruning stale lockout rows', async () => {
    // Drain any pre-existing stale rows first so counts are deterministic
    await authPool.query("SELECT * FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 10000)");

    const keys = [makeTestKeys('batch-1'), makeTestKeys('batch-2'), makeTestKeys('batch-3')];
    await adminPool.query(
      `INSERT INTO public.auth_login_lockouts
         (scope_type, key_version, scope_key, failed_attempts, first_failed_at, last_failed_at, locked_until, updated_at)
       VALUES
         ('ip_email', 1, $1, 1, now() - INTERVAL '32 hours', now() - INTERVAL '30 hours', NULL, now() - INTERVAL '30 hours'),
         ('ip_email', 1, $2, 1, now() - INTERVAL '31 hours', now() - INTERVAL '29 hours', NULL, now() - INTERVAL '29 hours'),
         ('ip_email', 1, $3, 1, now() - INTERVAL '30 hours', now() - INTERVAL '28 hours', NULL, now() - INTERVAL '28 hours')`,
      [keys[0]!.ipEmailV1, keys[1]!.ipEmailV1, keys[2]!.ipEmailV1],
    );

    const pass1 = await authPool.query<{ deleted_lockouts: number; skipped: boolean }>(
      "SELECT deleted_lockouts, skipped FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 2)",
    );
    expect(pass1.rows[0]).toEqual({ deleted_lockouts: 2, skipped: false });

    const remaining = await adminPool.query<{ scope_key: string }>(
      'SELECT scope_key FROM public.auth_login_lockouts WHERE scope_key = ANY($1::text[])',
      [keys.map((k) => k.ipEmailV1)],
    );
    expect(remaining.rows).toEqual([{ scope_key: keys[2]!.ipEmailV1 }]);

    const pass2 = await authPool.query<{ deleted_lockouts: number; skipped: boolean }>(
      "SELECT deleted_lockouts, skipped FROM public.auth_prune_stale_login_lockouts(INTERVAL '24 hours', 2)",
    );
    expect(pass2.rows[0]).toEqual({ deleted_lockouts: 1, skipped: false });
  });

  it('G. enforces lease edge cases: released slot renewal returns false and active slot clamps strictly to 60s lifetime cap', async () => {
    const k = makeTestKeys('lease-edge');

    // 1. Renewal of an already released slot returns false
    const sReleased = await authPool.query<{ slot_id: string }>(
      'SELECT slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2)',
      [k.ipEmailV1, k.emailV1],
    );
    const releasedId = sReleased.rows[0]!.slot_id;
    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [releasedId]);
    const renewReleased = await authPool.query<{ renewed: boolean }>(
      'SELECT public.auth_renew_login_slot($1::uuid, 10) AS renewed',
      [releasedId],
    );
    expect(renewReleased.rows[0]?.renewed).toBe(false);

    // 2. Active slot at 57s age (still renewable) clamps expires_at strictly to acquired_at + 60s
    const sActive = await authPool.query<{ slot_id: string }>(
      'SELECT slot_id FROM public.auth_acquire_login_slot(1::smallint, $1, $2)',
      [k.ipEmailV1, k.emailV1],
    );
    const activeId = sActive.rows[0]!.slot_id;
    await adminPool.query(
      `UPDATE public.auth_login_slots
          SET acquired_at = now() - INTERVAL '57 seconds',
              renewed_at = now() - INTERVAL '2 seconds',
              expires_at = now() + INTERVAL '2 seconds'
        WHERE slot_id = $1::uuid`,
      [activeId],
    );

    const renewNearCap = await authPool.query<{ renewed: boolean }>(
      'SELECT public.auth_renew_login_slot($1::uuid, 15) AS renewed',
      [activeId],
    );
    expect(renewNearCap.rows[0]?.renewed).toBe(true);

    const bounds = await adminPool.query<{
      at_60s_cap: boolean;
      not_exceeds_60s: boolean;
      shorter_than_15s: boolean;
    }>(
      `SELECT (expires_at = acquired_at + INTERVAL '60 seconds') AS at_60s_cap,
              (expires_at <= acquired_at + INTERVAL '60 seconds') AS not_exceeds_60s,
              (expires_at < renewed_at + INTERVAL '10 seconds') AS shorter_than_15s
         FROM public.auth_login_slots
        WHERE slot_id = $1::uuid`,
      [activeId],
    );
    expect(bounds.rows[0]).toEqual({
      at_60s_cap: true,
      not_exceeds_60s: true,
      shorter_than_15s: true,
    });

    await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [activeId]);
  });
});
