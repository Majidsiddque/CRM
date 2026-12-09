import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createPasswordReset,
  hashRefreshToken,
  revokePasswordReset,
  validatePasswordResetToken,
} from '../src/auth/authRepository.js';
import {
  createAuthenticatedTestUser,
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
  type TestAuthUser,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });

let userA: TestAuthUser;
let userB: TestAuthUser;

beforeAll(async () => {
  ensureTestJwtEnv();
  userA = await createAuthenticatedTestUser(authPool, A, 'STAFF');
  userB = await createAuthenticatedTestUser(authPool, B, 'VIEWER');
});

afterAll(async () => {
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

describe('Login Part 3.3A — Migration 012, FORCE RLS, Lookup Role & Password Reset Token Functions', () => {
  it('migration 012 is idempotent, RDS-compatible, enforces FORCE RLS, isolates lookup role, and locks down privileges', async () => {
    const sqlPath = resolve(process.cwd(), 'db', 'migrations', '012_auth_password_resets.sql');
    const sql = await readFile(sqlPath, 'utf8');
    expect(sql).toContain("EXECUTE format('GRANT auth_executor TO %I', current_user)");
    expect(sql).toContain("EXECUTE format('GRANT auth_password_reset_lookup TO %I', current_user)");

    // Idempotent re-execution inside a transaction
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // Table columns & foreign key to public.users(id) ON DELETE RESTRICT
    const colRes = await adminPool.query<{ column_name: string }>(
      `SELECT column_name
         FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'auth_password_resets'
        ORDER BY ordinal_position`,
    );
    expect(colRes.rows.map((r) => r.column_name)).toEqual([
      'id',
      'user_id',
      'token_hash',
      'created_at',
      'expires_at',
      'consumed_at',
      'revoked_at',
    ]);

    const fkRes = await adminPool.query<{ confdeltype: string; ref_table: string }>(
      `SELECT c.confdeltype, c.confrelid::regclass::text AS ref_table
         FROM pg_catalog.pg_constraint c
        WHERE c.conrelid = 'public.auth_password_resets'::regclass
          AND c.contype = 'f'`,
    );
    expect(fkRes.rows).toEqual([{ confdeltype: 'r', ref_table: 'users' }]);

    // Indexes
    const idxRes = await adminPool.query<{ indexname: string }>(
      `SELECT indexname
         FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public' AND tablename = 'auth_password_resets'
        ORDER BY indexname`,
    );
    expect(idxRes.rows.map((r) => r.indexname)).toEqual([
      'auth_password_resets_pkey',
      'idx_auth_password_resets_expires_at',
      'idx_auth_password_resets_user_id',
      'uq_auth_password_resets_active_user',
      'uq_auth_password_resets_token_hash',
    ]);

    // ENABLE RLS + FORCE RLS + both policies
    const rlsRes = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'auth_password_resets'`,
    );
    expect(rlsRes.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const polRes = await adminPool.query<{ policyname: string }>(
      `SELECT policyname
         FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'auth_password_resets'
        ORDER BY policyname`,
    );
    expect(polRes.rows.map((r) => r.policyname)).toEqual([
      'password_reset_token_hash_lookup',
      'password_reset_user_isolation',
    ]);

    // auth_password_reset_lookup role attributes: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOINHERIT
    const roleRes = await adminPool.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolinherit: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolinherit
         FROM pg_catalog.pg_roles
        WHERE rolname = 'auth_password_reset_lookup'`,
    );
    expect(roleRes.rows).toEqual([
      {
        rolname: 'auth_password_reset_lookup',
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
      },
    ]);

    // Column-level SELECT only (id, user_id, token_hash); no SELECT on expires_at; no write privileges
    const privRes = await adminPool.query<{
      sel_id: boolean;
      sel_uid: boolean;
      sel_hash: boolean;
      sel_exp: boolean;
      ins_tbl: boolean;
      upd_tbl: boolean;
      del_tbl: boolean;
    }>(
      `SELECT
         has_column_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'id', 'SELECT') AS sel_id,
         has_column_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'user_id', 'SELECT') AS sel_uid,
         has_column_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'token_hash', 'SELECT') AS sel_hash,
         has_column_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'expires_at', 'SELECT') AS sel_exp,
         has_table_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'INSERT') AS ins_tbl,
         has_table_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'UPDATE') AS upd_tbl,
         has_table_privilege('auth_password_reset_lookup', 'public.auth_password_resets', 'DELETE') AS del_tbl`,
    );
    expect(privRes.rows).toEqual([
      {
        sel_id: true,
        sel_uid: true,
        sel_hash: true,
        sel_exp: false,
        ins_tbl: false,
        upd_tbl: false,
        del_tbl: false,
      },
    ]);

    // Function ownership, SECURITY DEFINER, pinned search_path, and exact EXECUTE grants
    const fnRes = await adminPool.query<{
      proname: string;
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      pub_exec: boolean;
      app_exec: boolean;
      auth_app_exec: boolean;
      auth_exec_exec: boolean;
    }>(
      `SELECT p.proname,
              pg_get_userbyid(p.proowner) AS owner,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS pub_exec,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('auth_app_user', p.oid, 'EXECUTE') AS auth_app_exec,
              has_function_privilege('auth_executor', p.oid, 'EXECUTE') AS auth_exec_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname IN (
            'auth_resolve_password_reset_user',
            'auth_create_password_reset',
            'auth_validate_password_reset',
            'auth_revoke_password_reset'
          )
        ORDER BY p.proname`,
    );
    expect(fnRes.rows).toEqual([
      {
        proname: 'auth_create_password_reset',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_resolve_password_reset_user',
        owner: 'auth_password_reset_lookup',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: false,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_revoke_password_reset',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_validate_password_reset',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
    ]);

    // Direct access denied to both app_user and auth_app_user
    const dummyHash = 'a'.repeat(64);
    for (const restricted of [pool, authPool]) {
      await expect(restricted.query('SELECT * FROM public.auth_password_resets')).rejects.toThrow(
        /permission denied/i,
      );
      await expect(
        restricted.query('SELECT public.auth_resolve_password_reset_user($1)', [dummyHash]),
      ).rejects.toThrow(/permission denied/i);
    }
    await expect(
      pool.query('SELECT * FROM public.auth_create_password_reset($1, $2, 86400)', [
        userA.email,
        dummyHash,
      ]),
    ).rejects.toThrow(/permission denied/i);
    await expect(
      pool.query('SELECT * FROM public.auth_validate_password_reset($1)', [dummyHash]),
    ).rejects.toThrow(/permission denied/i);
  });

  it('enforces exact single-row RLS isolation for both auth_password_reset_lookup and auth_executor', async () => {
    const resetA = await createPasswordReset(authPool, { email: userA.email });
    const resetB = await createPasswordReset(authPool, { email: userB.email });
    expect(resetA).not.toBeNull();
    expect(resetB).not.toBeNull();
    const hashA = hashRefreshToken(resetA!.rawToken);

    // 1. auth_password_reset_lookup sees 0 rows without context, and ONLY exact token_hash row with context
    const lookupClient = await adminPool.connect();
    try {
      await lookupClient.query('BEGIN');
      await lookupClient.query('SET LOCAL ROLE auth_password_reset_lookup');

      const none = await lookupClient.query('SELECT id, user_id FROM public.auth_password_resets');
      expect(none.rowCount).toBe(0);

      await lookupClient.query(
        "SELECT set_config('app.password_reset_token_hash', $1, true)",
        [hashA],
      );
      const exact = await lookupClient.query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM public.auth_password_resets',
      );
      expect(exact.rows).toEqual([{ id: resetA!.resetId, user_id: userA.userId }]);
      expect(exact.rows.some((r) => r.user_id === userB.userId)).toBe(false);

      // Non-granted column denied
      await expect(
        lookupClient.query('SELECT expires_at FROM public.auth_password_resets'),
      ).rejects.toThrow(/permission denied/i);

      await lookupClient.query('ROLLBACK');
    } finally {
      lookupClient.release();
    }

    // 2. auth_executor sees 0 rows without app.password_reset_user_id and ONLY userA's rows when bound
    const execClient = await adminPool.connect();
    try {
      await execClient.query('BEGIN');
      await execClient.query('SET LOCAL ROLE auth_executor');

      const noCtx = await execClient.query('SELECT id FROM public.auth_password_resets');
      expect(noCtx.rowCount).toBe(0);

      await execClient.query("SELECT set_config('app.password_reset_user_id', $1, true)", [
        userA.userId,
      ]);
      const onlyA = await execClient.query<{ user_id: string }>(
        'SELECT user_id FROM public.auth_password_resets',
      );
      expect(onlyA.rowCount).toBeGreaterThanOrEqual(1);
      expect(onlyA.rows.every((r) => r.user_id === userA.userId)).toBe(true);

      await execClient.query('ROLLBACK');
    } finally {
      execClient.release();
    }
  });

  it('creates 24-hour hashed reset records, replaces prior active tokens atomically, returns null for unknown/inactive users, and enforces DB constraints', async () => {
    const target = await createAuthenticatedTestUser(authPool, A, 'STAFF');

    // 1. Valid creation stores ONLY SHA-256 hash with exact 24-hour expiry
    const first = await createPasswordReset(authPool, { email: `  ${target.email.toUpperCase()}  ` });
    expect(first).not.toBeNull();
    expect(first!.userId).toBe(target.userId);
    expect(Buffer.from(first!.rawToken, 'base64url').byteLength).toBe(32);
    expect(first!.expiresAt.getTime() - first!.createdAt.getTime()).toBe(24 * 60 * 60 * 1000);

    const stored = await adminPool.query<{ token_hash: string; consumed_at: Date | null; revoked_at: Date | null }>(
      'SELECT token_hash, consumed_at, revoked_at FROM public.auth_password_resets WHERE id = $1::uuid',
      [first!.resetId],
    );
    expect(stored.rows[0]?.token_hash).toBe(hashRefreshToken(first!.rawToken));
    expect(stored.rows[0]?.token_hash).not.toBe(first!.rawToken);
    expect(stored.rows[0]?.consumed_at).toBeNull();
    expect(stored.rows[0]?.revoked_at).toBeNull();

    // 2. Non-consuming validation succeeds twice
    const v1 = await validatePasswordResetToken(authPool, first!.rawToken);
    const v2 = await validatePasswordResetToken(authPool, first!.rawToken);
    expect(v1).toEqual({
      resetId: first!.resetId,
      userId: target.userId,
      expiresAt: first!.expiresAt,
    });
    expect(v2).toEqual(v1);

    // 3. Issuing a replacement revokes the prior active token atomically
    const second = await createPasswordReset(authPool, { email: target.email });
    expect(second).not.toBeNull();
    expect(second!.resetId).not.toBe(first!.resetId);

    const oldRow = await adminPool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.auth_password_resets WHERE id = $1::uuid',
      [first!.resetId],
    );
    expect(oldRow.rows[0]?.revoked_at).not.toBeNull();

    // Revoked token is rejected by validation; replacement token validates
    expect(await validatePasswordResetToken(authPool, first!.rawToken)).toBeNull();
    expect(await validatePasswordResetToken(authPool, second!.rawToken)).toEqual({
      resetId: second!.resetId,
      userId: target.userId,
      expiresAt: second!.expiresAt,
    });

    // 4. Concurrent reset creation serializes cleanly with exactly 1 active row remaining
    const [c1, c2] = await Promise.all([
      createPasswordReset(authPool, { email: target.email }),
      createPasswordReset(authPool, { email: target.email }),
    ]);
    expect(c1).not.toBeNull();
    expect(c2).not.toBeNull();
    const activeRows = await adminPool.query(
      `SELECT id FROM public.auth_password_resets
        WHERE user_id = $1::uuid AND consumed_at IS NULL AND revoked_at IS NULL`,
      [target.userId],
    );
    expect(activeRows.rowCount).toBe(1);

    // 5. Nonexistent email returns null without throwing
    const unknown = await createPasswordReset(authPool, {
      email: `nonexistent.${randomUUID().slice(0, 8)}@crm.local`,
    });
    expect(unknown).toBeNull();

    // 6. Inactive account returns null without creating any row
    const inactive = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
    await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1::uuid', [
      inactive.userId,
    ]);
    expect(await createPasswordReset(authPool, { email: inactive.email })).toBeNull();

    // 7. DB rejects TTL > 86400s and invalid token hashes
    await expect(
      authPool.query('SELECT * FROM public.auth_create_password_reset($1, $2, 86401)', [
        target.email,
        'b'.repeat(64),
      ]),
    ).rejects.toThrow(/between 60 and 86400 seconds/i);
    await expect(
      authPool.query('SELECT * FROM public.auth_validate_password_reset($1)', ['not-hex']),
    ).rejects.toThrow(/Invalid password reset token hash format/i);

    // 8. Table constraints enforce unique token_hash, max 24h lifetime, and mutual exclusion of consumed_at/revoked_at
    const currentActiveId = activeRows.rows[0]?.id as string;
    await expect(
      adminPool.query(
        `UPDATE public.auth_password_resets
            SET consumed_at = now(), revoked_at = now()
          WHERE id = $1::uuid`,
        [currentActiveId],
      ),
    ).rejects.toThrow(/chk_auth_password_resets_single_terminal/);

    await expect(
      adminPool.query(
        `UPDATE public.auth_password_resets
            SET expires_at = created_at + INTERVAL '25 hours'
          WHERE id = $1::uuid`,
        [currentActiveId],
      ),
    ).rejects.toThrow(/chk_auth_password_resets_max_lifetime/);
  });

  it('rejects unknown, expired, consumed, revoked, and inactive-user tokens in validatePasswordResetToken', async () => {
    // Unknown token -> null
    expect(await validatePasswordResetToken(authPool, randomBytes(32).toString('base64url'))).toBeNull();

    // Expired token -> null
    const u1 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const expReset = await createPasswordReset(authPool, { email: u1.email });
    await adminPool.query(
      `UPDATE public.auth_password_resets
          SET created_at = now() - INTERVAL '25 hours',
              expires_at = now() - INTERVAL '1 hour'
        WHERE id = $1::uuid`,
      [expReset!.resetId],
    );
    expect(await validatePasswordResetToken(authPool, expReset!.rawToken)).toBeNull();

    // Consumed token -> null
    const u2 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const consReset = await createPasswordReset(authPool, { email: u2.email });
    await adminPool.query(
      'UPDATE public.auth_password_resets SET consumed_at = now() WHERE id = $1::uuid',
      [consReset!.resetId],
    );
    expect(await validatePasswordResetToken(authPool, consReset!.rawToken)).toBeNull();

    // Inactive user with unexpired token -> null
    const u3 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const inactReset = await createPasswordReset(authPool, { email: u3.email });
    await adminPool.query('UPDATE public.users SET is_active = false WHERE id = $1::uuid', [
      u3.userId,
    ]);
    expect(await validatePasswordResetToken(authPool, inactReset!.rawToken)).toBeNull();
  });

  it('revokePasswordReset revokes only the specific targeted reset record under FORCE RLS without affecting other records', async () => {
    const u1 = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const u2 = await createAuthenticatedTestUser(authPool, B, 'STAFF');
    const r1 = await createPasswordReset(authPool, { email: u1.email });
    const r2 = await createPasswordReset(authPool, { email: u2.email });
    expect(r1).not.toBeNull();
    expect(r2).not.toBeNull();

    // Wrong user_id cannot revoke r1
    expect(
      await revokePasswordReset(authPool, { resetId: r1!.resetId, userId: u2.userId }),
    ).toBe(false);
    expect(await validatePasswordResetToken(authPool, r1!.rawToken)).not.toBeNull();

    // Correct (resetId, userId) revokes r1 only, returns true once and false on repeat
    expect(
      await revokePasswordReset(authPool, { resetId: r1!.resetId, userId: u1.userId }),
    ).toBe(true);
    expect(
      await revokePasswordReset(authPool, { resetId: r1!.resetId, userId: u1.userId }),
    ).toBe(false);

    // r1 is now invalid while r2 remains completely active and valid
    expect(await validatePasswordResetToken(authPool, r1!.rawToken)).toBeNull();
    expect(await validatePasswordResetToken(authPool, r2!.rawToken)).toEqual({
      resetId: r2!.resetId,
      userId: u2.userId,
      expiresAt: r2!.expiresAt,
    });
  });
});
