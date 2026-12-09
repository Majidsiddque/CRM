import { randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashRefreshToken } from '../src/auth/authRepository.js';
import { hashPassword } from '../src/auth/password.js';
import { createRateLimiter } from '../src/auth/rateLimit.js';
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

let server: Server;
let baseUrl = '';
let adminA: TestAuthUser;
let adminB: TestAuthUser;

async function issueInvitation(
  admin: TestAuthUser,
  email: string,
  role: 'ADMIN' | 'STAFF' | 'VIEWER' = 'STAFF',
): Promise<{ id: string; token: string; instituteId: string }> {
  const res = await fetch(`${baseUrl}/api/auth/invitations`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${admin.accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ email, role }),
  });
  expect(res.status).toBe(201);
  const body = (await res.json()) as {
    invitation: { id: string; instituteId: string };
    inviteToken: string;
  };
  return {
    id: body.invitation.id,
    token: body.inviteToken,
    instituteId: body.invitation.instituteId,
  };
}

beforeAll(async () => {
  ensureTestJwtEnv();
  const app = createApp(pool, {
    authPool,
    auth: {
      invitationAdminRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
      invitationIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 200 }),
      invitationValidateRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
      invitationAcceptRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 100 }),
    },
  });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  adminA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
  adminB = await createAuthenticatedTestUser(authPool, B, 'ADMIN');
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

describe('Login Part 3.2 — Migration 011, RLS Token Lookup, Validation & Acceptance', () => {
  it('migration 011 is idempotent, enforces FORCE RLS, isolates auth_invitation_lookup, and locks down function ownership & grants', async () => {
    const sqlPath = resolve(
      process.cwd(),
      'db',
      'migrations',
      '011_auth_invitation_acceptance.sql',
    );
    const sql = await readFile(sqlPath, 'utf8');
    expect(sql).toContain("EXECUTE format('GRANT auth_executor TO %I', current_user)");
    expect(sql).toContain("EXECUTE format('GRANT auth_invitation_lookup TO %I', current_user)");

    // Idempotent re-execution inside a transaction
    const client = await adminPool.connect();
    try {
      await client.query('BEGIN');
      await client.query(sql);
      await client.query('COMMIT');
    } finally {
      client.release();
    }

    // auth_invitation_lookup role attributes: NOLOGIN, NOSUPERUSER, NOBYPASSRLS, NOINHERIT
    const roleRes = await adminPool.query<{
      rolname: string;
      rolcanlogin: boolean;
      rolsuper: boolean;
      rolbypassrls: boolean;
      rolinherit: boolean;
    }>(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolinherit
         FROM pg_catalog.pg_roles
        WHERE rolname = 'auth_invitation_lookup'`,
    );
    expect(roleRes.rows).toEqual([
      {
        rolname: 'auth_invitation_lookup',
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
      },
    ]);

    // Column-level SELECT only (id, institute_id, token_hash) — no SELECT on email/role, no INSERT/UPDATE/DELETE
    const privRes = await adminPool.query<{
      sel_id: boolean;
      sel_inst: boolean;
      sel_hash: boolean;
      sel_email: boolean;
      ins_tbl: boolean;
      upd_tbl: boolean;
      del_tbl: boolean;
    }>(
      `SELECT
         has_column_privilege('auth_invitation_lookup', 'public.auth_invitations', 'id', 'SELECT') AS sel_id,
         has_column_privilege('auth_invitation_lookup', 'public.auth_invitations', 'institute_id', 'SELECT') AS sel_inst,
         has_column_privilege('auth_invitation_lookup', 'public.auth_invitations', 'token_hash', 'SELECT') AS sel_hash,
         has_column_privilege('auth_invitation_lookup', 'public.auth_invitations', 'email', 'SELECT') AS sel_email,
         has_table_privilege('auth_invitation_lookup', 'public.auth_invitations', 'INSERT') AS ins_tbl,
         has_table_privilege('auth_invitation_lookup', 'public.auth_invitations', 'UPDATE') AS upd_tbl,
         has_table_privilege('auth_invitation_lookup', 'public.auth_invitations', 'DELETE') AS del_tbl`,
    );
    expect(privRes.rows).toEqual([
      {
        sel_id: true,
        sel_inst: true,
        sel_hash: true,
        sel_email: false,
        ins_tbl: false,
        upd_tbl: false,
        del_tbl: false,
      },
    ]);

    // FORCE RLS remains enabled + both inst_isolation and inv_token_hash_lookup policies exist
    const rlsRes = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'auth_invitations'`,
    );
    expect(rlsRes.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const polRes = await adminPool.query<{ policyname: string }>(
      `SELECT policyname
         FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'auth_invitations'
        ORDER BY policyname`,
    );
    expect(polRes.rows.map((r) => r.policyname)).toEqual([
      'inst_isolation',
      'inv_token_hash_lookup',
    ]);

    // Verify exact single-row RLS behavior as auth_invitation_lookup
    const invA = await issueInvitation(adminA, `rls.a.${randomUUID().slice(0, 8)}@crm.local`);
    const invB = await issueInvitation(adminB, `rls.b.${randomUUID().slice(0, 8)}@crm.local`);
    const hashA = hashRefreshToken(invA.token);
    const lookupClient = await adminPool.connect();
    try {
      await lookupClient.query('BEGIN');
      await lookupClient.query('SET LOCAL ROLE auth_invitation_lookup');

      // Without app.invitation_token_hash set, zero rows are visible
      const emptyRes = await lookupClient.query(
        'SELECT id, institute_id FROM public.auth_invitations',
      );
      expect(emptyRes.rowCount).toBe(0);

      // With exact token_hash set, ONLY that single invitation row is visible (invB remains invisible)
      await lookupClient.query("SELECT set_config('app.invitation_token_hash', $1, true)", [hashA]);
      const matchRes = await lookupClient.query<{ id: string; institute_id: string }>(
        'SELECT id, institute_id FROM public.auth_invitations',
      );
      expect(matchRes.rows).toEqual([{ id: invA.id, institute_id: A }]);
      expect(matchRes.rows.some((r) => r.id === invB.id)).toBe(false);

      // Attempting to read non-granted column (email) fails with permission denied
      await expect(
        lookupClient.query('SELECT email FROM public.auth_invitations'),
      ).rejects.toThrow(/permission denied/i);

      await lookupClient.query('ROLLBACK');
    } finally {
      lookupClient.release();
    }

    // Function ownership, SECURITY DEFINER, search_path, and exact EXECUTE grants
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
            'auth_resolve_invitation_institute',
            'auth_validate_invitation',
            'auth_accept_invitation_new_user',
            'auth_accept_invitation_existing_user'
          )
        ORDER BY p.proname`,
    );
    expect(fnRes.rows).toEqual([
      {
        proname: 'auth_accept_invitation_existing_user',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_accept_invitation_new_user',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_resolve_invitation_institute',
        owner: 'auth_invitation_lookup',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: false,
        auth_exec_exec: true,
      },
      {
        proname: 'auth_validate_invitation',
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        pub_exec: false,
        app_exec: false,
        auth_app_exec: true,
        auth_exec_exec: true,
      },
    ]);

    // Direct app_user & auth_app_user access to auth_invitations and internal helper rejected
    for (const restricted of [pool, authPool]) {
      await expect(restricted.query('SELECT * FROM public.auth_invitations')).rejects.toThrow(
        /permission denied/i,
      );
      await expect(
        restricted.query('SELECT public.auth_resolve_invitation_institute($1)', [hashA]),
      ).rejects.toThrow(/permission denied/i);
    }
  });

  it('validates invitations without consuming them, rejects invalid/malformed/expired/revoked/consumed tokens generically, sets no-store, and logs zero raw tokens', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const email = `validate.${randomUUID().slice(0, 8)}@crm.local`;
      const inv = await issueInvitation(adminA, email, 'VIEWER');

      // Valid token succeeds twice (validation does NOT consume)
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: inv.token }),
        });
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(res.headers.get('pragma')).toBe('no-cache');
        const body = (await res.json()) as {
          valid: boolean;
          invitation: {
            instituteId: string;
            email: string;
            role: string;
            expiresAt: string;
            userExists: boolean;
          };
        };
        expect(body.valid).toBe(true);
        expect(body.invitation.instituteId).toBe(A);
        expect(body.invitation.email).toBe(email);
        expect(body.invitation.role).toBe('VIEWER');
        expect(body.invitation.userExists).toBe(false);
        expect(JSON.stringify(body)).not.toContain(inv.token);
      }

      // Malformed tokens -> uniform 400
      for (const badToken of ['', 'short', 'invalid!chars$here'.repeat(3), 123, null]) {
        const res = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: badToken }),
        });
        expect(res.status).toBe(400);
        expect(res.headers.get('cache-control')).toBe('no-store');
        expect(await res.json()).toEqual({ error: 'invalid or expired invitation' });
      }

      // Unknown valid-format 256-bit token -> uniform 400
      const unknownToken = randomBytes(32).toString('base64url');
      const unknownRes = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: unknownToken }),
      });
      expect(unknownRes.status).toBe(400);
      expect(await unknownRes.json()).toEqual({ error: 'invalid or expired invitation' });

      // Expired invitation -> uniform 400
      const expInv = await issueInvitation(adminA, `expired.${randomUUID().slice(0, 8)}@crm.local`);
      await adminPool.query(
        `UPDATE public.auth_invitations
            SET created_at = now() - INTERVAL '25 hours',
                expires_at = now() - INTERVAL '1 hour'
          WHERE id = $1::uuid`,
        [expInv.id],
      );
      const expRes = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: expInv.token }),
      });
      expect(expRes.status).toBe(400);
      expect(await expRes.json()).toEqual({ error: 'invalid or expired invitation' });

      // Revoked invitation -> uniform 400
      const revInv = await issueInvitation(adminA, `revoked.${randomUUID().slice(0, 8)}@crm.local`);
      await adminPool.query(
        'UPDATE public.auth_invitations SET revoked_at = now() WHERE id = $1::uuid',
        [revInv.id],
      );
      const revRes = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: revInv.token }),
      });
      expect(revRes.status).toBe(400);
      expect(await revRes.json()).toEqual({ error: 'invalid or expired invitation' });

      // Consumed invitation -> uniform 400
      const consInv = await issueInvitation(
        adminA,
        `consumed.${randomUUID().slice(0, 8)}@crm.local`,
      );
      await adminPool.query(
        'UPDATE public.auth_invitations SET consumed_at = now(), consumed_by_user_id = $2::uuid WHERE id = $1::uuid',
        [consInv.id, adminA.userId],
      );
      const consRes = await fetch(`${baseUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: consInv.token }),
      });
      expect(consRes.status).toBe(400);
      expect(await consRes.json()).toEqual({ error: 'invalid or expired invitation' });

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ]
        .map(String)
        .join('\n');
      for (const tok of [inv.token, unknownToken, expInv.token, revInv.token, consInv.token]) {
        expect(allLogs).not.toContain(tok);
      }
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('accepts a new-user invitation atomically, ignores client-supplied role, hashes with Argon2id, refuses weak passwords without partial rows, and blocks replay', async () => {
    const email = `newuser.${randomUUID().slice(0, 8)}@crm.local`;
    const inv = await issueInvitation(adminA, email, 'VIEWER');

    // Weak password rejected with 400; zero partial user created and invitation remains unconsumed
    const weakRes = await fetch(`${baseUrl}/api/auth/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: inv.token, password: 'short' }),
    });
    expect(weakRes.status).toBe(400);
    const noPartialUser = await adminPool.query('SELECT id FROM public.users WHERE email = $1', [
      email,
    ]);
    expect(noPartialUser.rowCount).toBe(0);

    // Valid new-user acceptance (attempts to escalate role to ADMIN in body -> MUST be ignored!)
    const strongPassword = 'New-User-Strong-2026!';
    const acceptRes = await fetch(`${baseUrl}/api/auth/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: inv.token,
        password: strongPassword,
        fullName: 'Invited Viewer',
        role: 'ADMIN',
        instituteId: B,
      }),
    });
    expect(acceptRes.status).toBe(201);
    expect(acceptRes.headers.get('cache-control')).toBe('no-store');
    expect(acceptRes.headers.get('set-cookie')).toBeNull(); // Does not auto-issue session

    const body = (await acceptRes.json()) as {
      user: { id: string; email: string; fullName: string };
      membership: { id: string; instituteId: string; role: string };
    };
    expect(body.user.email).toBe(email);
    expect(body.user.fullName).toBe('Invited Viewer');
    expect(body.membership.instituteId).toBe(A);
    expect(body.membership.role).toBe('VIEWER'); // Stored invitation role, NOT client-supplied ADMIN

    // Verify Argon2id password hash in DB + actual login works
    const userRow = await adminPool.query<{ password_hash: string }>(
      'SELECT password_hash FROM public.users WHERE id = $1::uuid',
      [body.user.id],
    );
    expect(userRow.rows[0]?.password_hash.startsWith('$argon2id$')).toBe(true);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: strongPassword }),
    });
    expect(loginRes.status).toBe(200);

    // Replaying consumed token fails with 400
    const replayRes = await fetch(`${baseUrl}/api/auth/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: inv.token, password: 'Another-Password-2026!' }),
    });
    expect(replayRes.status).toBe(400);
  });

  it('rejects existing email on POST /api/auth/invitations/accept with 409 without overwriting password or consuming invitation', async () => {
    const existing = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const beforeHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;

    // Admin B invites existing user (who belongs to Institute A) into Institute B
    const inv = await issueInvitation(adminB, existing.email, 'VIEWER');

    const res = await fetch(`${baseUrl}/api/auth/invitations/accept`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: inv.token,
        password: 'Attacker-Overwrite-2026!',
      }),
    });
    expect(res.status).toBe(409);

    // Password hash MUST be completely untouched
    const afterHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;
    expect(afterHash).toBe(beforeHash);

    // Invitation MUST remain unconsumed so existing user can still accept via /accept-existing
    const invRow = await adminPool.query<{ consumed_at: Date | null }>(
      'SELECT consumed_at FROM public.auth_invitations WHERE id = $1::uuid',
      [inv.id],
    );
    expect(invRow.rows[0]?.consumed_at).toBeNull();
  });

  it('serializes concurrent new-user acceptance via Promise.all so only one succeeds and no duplicate user/membership is created', async () => {
    const email = `race.accept.${randomUUID().slice(0, 8)}@crm.local`;
    const inv = await issueInvitation(adminA, email, 'STAFF');

    const [r1, r2] = await Promise.all([
      fetch(`${baseUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: inv.token, password: 'Race-Password-One-2026!' }),
      }),
      fetch(`${baseUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: inv.token, password: 'Race-Password-Two-2026!' }),
      }),
    ]);

    expect([r1.status, r2.status].sort((a, b) => a - b)).toEqual([201, 400]);

    const users = await adminPool.query('SELECT id FROM public.users WHERE email = $1', [email]);
    expect(users.rowCount).toBe(1);

    const memberships = await adminPool.query(
      'SELECT id, institute_id, role FROM public.institute_memberships WHERE user_id = $1::uuid',
      [users.rows[0]?.id],
    );
    expect(memberships.rowCount).toBe(1);
    expect(memberships.rows[0]?.institute_id).toBe(A);
    expect(memberships.rows[0]?.role).toBe('STAFF');
  });

  it('accepts an existing-user invitation only for the matching authenticated user, preserves password & memberships, blocks mismatch/unauth/duplicates, and handles concurrency', async () => {
    const existing = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const otherUser = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
    const beforeHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;

    const invB = await issueInvitation(adminB, existing.email, 'ADMIN');

    // 1. Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: invB.token }),
    });
    expect(unauth.status).toBe(401);

    // 2. Mismatched authenticated user -> 403 and invitation remains unconsumed
    const mismatch = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${otherUser.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invB.token }),
    });
    expect(mismatch.status).toBe(403);

    // 3. Concurrent authenticated acceptance by matching user -> exactly one 200 and one 400
    const [acc1, acc2] = await Promise.all([
      fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${existing.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: invB.token }),
      }),
      fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${existing.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ token: invB.token }),
      }),
    ]);
    expect([acc1.status, acc2.status].sort((a, b) => a - b)).toEqual([200, 400]);

    const okRes = acc1.status === 200 ? acc1 : acc2;
    expect(okRes.headers.get('cache-control')).toBe('no-store');
    const okBody = (await okRes.json()) as {
      user: { id: string; email: string };
      membership: { id: string; instituteId: string; role: string };
    };
    expect(okBody.user.id).toBe(existing.userId);
    expect(okBody.membership.instituteId).toBe(B);
    expect(okBody.membership.role).toBe('ADMIN');

    // Password preserved untouched
    const afterHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;
    expect(afterHash).toBe(beforeHash);

    // Both Institute A (STAFF) and Institute B (ADMIN) memberships are active
    const memberships = await adminPool.query<{
      institute_id: string;
      role: string;
      is_active: boolean;
    }>(
      `SELECT institute_id, role, is_active
         FROM public.institute_memberships
        WHERE user_id = $1::uuid
        ORDER BY institute_id`,
      [existing.userId],
    );
    expect(memberships.rows).toEqual([
      { institute_id: A, role: 'STAFF', is_active: true },
      { institute_id: B, role: 'ADMIN', is_active: true },
    ]);

    // Duplicate active membership protection: if a pending invitation existed before user joined, accepting returns 409
    const dupUser = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
    const invBeforeJoin = await issueInvitation(adminB, dupUser.email, 'STAFF');
    // Manually add active membership in B before user accepts invBeforeJoin
    await adminPool.query(
      `INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
       VALUES ($1::uuid, $2::uuid, 'VIEWER', true)`,
      [dupUser.userId, B],
    );
    const dupAccept = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${dupUser.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invBeforeJoin.token }),
    });
    expect(dupAccept.status).toBe(409);
  });

  it('enforces rate limiting on invitation validation and acceptance endpoints', async () => {
    const rlApp = createApp(pool, {
      authPool,
      auth: {
        invitationValidateRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 1 }),
        invitationAcceptRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 1 }),
      },
    });
    const rlServer = rlApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => rlServer.once('listening', r));
    const rlUrl = `http://127.0.0.1:${(rlServer.address() as AddressInfo).port}`;

    try {
      const dummyToken = randomBytes(32).toString('base64url');
      const v1 = await fetch(`${rlUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: dummyToken }),
      });
      expect(v1.status).toBe(400);

      const v2 = await fetch(`${rlUrl}/api/auth/invitations/validate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: dummyToken }),
      });
      expect(v2.status).toBe(429);
      expect(Number(v2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      const a1 = await fetch(`${rlUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: dummyToken, password: 'Strong-Password-2026!' }),
      });
      expect(a1.status).toBe(400);

      const a2 = await fetch(`${rlUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: dummyToken, password: 'Strong-Password-2026!' }),
      });
      expect(a2.status).toBe(429);
      expect(Number(a2.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise((r) => rlServer.close(r));
    }
  });

  it('does not invoke Argon2id hashPassword for invalid, expired, or existing-user invitations, and invokes it once for a valid new-user invitation (M-1)', async () => {
    const hashSpy = vi.fn(hashPassword);
    const spyApp = createApp(pool, {
      authPool,
      auth: {
        hashPasswordFn: hashSpy,
        invitationAcceptRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 50 }),
      },
    });
    const spyServer = spyApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => spyServer.once('listening', r));
    const spyUrl = `http://127.0.0.1:${(spyServer.address() as AddressInfo).port}`;

    try {
      // 1. Unknown valid-format token -> 400, zero Argon2id calls
      const unknownToken = randomBytes(32).toString('base64url');
      const invalidRes = await fetch(`${spyUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: unknownToken, password: 'Valid-Password-2026!' }),
      });
      expect(invalidRes.status).toBe(400);
      expect(hashSpy).not.toHaveBeenCalled();

      // 2. Existing user invitation -> 409, zero Argon2id calls
      const existing = await createAuthenticatedTestUser(authPool, A, 'STAFF');
      const invExisting = await issueInvitation(adminB, existing.email, 'VIEWER');
      const existingRes = await fetch(`${spyUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token: invExisting.token, password: 'Valid-Password-2026!' }),
      });
      expect(existingRes.status).toBe(409);
      expect(hashSpy).not.toHaveBeenCalled();

      // 3. Valid new-user invitation -> 201, Argon2id invoked exactly once
      const newEmail = `precheck.ok.${randomUUID().slice(0, 8)}@crm.local`;
      const invValid = await issueInvitation(adminA, newEmail, 'STAFF');
      const okRes = await fetch(`${spyUrl}/api/auth/invitations/accept`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: invValid.token,
          password: 'Valid-Password-2026!',
          fullName: 'Precheck Passed',
        }),
      });
      expect(okRes.status).toBe(201);
      expect(hashSpy).toHaveBeenCalledTimes(1);
    } finally {
      await new Promise((r) => spyServer.close(r));
    }
  });

  it('rejects POST /api/auth/invitations/accept-existing with 401 when the user session is revoked in PostgreSQL, creating no membership and leaving invitation unconsumed (M-2)', async () => {
    const existing = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const invB = await issueInvitation(adminB, existing.email, 'VIEWER');

    // Revoke the user's session directly in PostgreSQL
    await adminPool.query(
      `UPDATE public.auth_sessions
          SET revoked_at = now(),
              revoked_reason = 'test_revocation'
        WHERE id = $1::uuid`,
      [existing.sessionId],
    );

    // Attempt accept-existing with previously issued JWT -> 401
    const res = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${existing.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invB.token }),
    });
    expect(res.status).toBe(401);

    // Also verify DB function directly rejects revoked session with 42501
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_accept_invitation_existing_user($1::uuid, $2::uuid, $3)',
        [existing.sessionId, existing.userId, hashRefreshToken(invB.token)],
      ),
    ).rejects.toThrow(/active session required/i);

    // No membership created in Institute B
    const memB = await adminPool.query(
      'SELECT id FROM public.institute_memberships WHERE user_id = $1::uuid AND institute_id = $2::uuid',
      [existing.userId, B],
    );
    expect(memB.rowCount).toBe(0);

    // Invitation remains unconsumed
    const invRow = await adminPool.query<{ consumed_at: Date | null }>(
      'SELECT consumed_at FROM public.auth_invitations WHERE id = $1::uuid',
      [invB.id],
    );
    expect(invRow.rows[0]?.consumed_at).toBeNull();
  });

  it('reactivates an inactive institute membership with the stored invitation role, preserves password, and consumes the invitation once (M-2)', async () => {
    // 1. Existing user with active membership in Institute A
    const existing = await createAuthenticatedTestUser(authPool, A, 'STAFF');
    const beforeHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;

    // Add an INACTIVE membership in Institute B with an older role (VIEWER)
    const inactiveMem = await adminPool.query<{ id: string }>(
      `INSERT INTO public.institute_memberships (user_id, institute_id, role, is_active)
       VALUES ($1::uuid, $2::uuid, 'VIEWER', false)
       RETURNING id`,
      [existing.userId, B],
    );
    const inactiveMemId = inactiveMem.rows[0]?.id;
    expect(inactiveMemId).toBeTruthy();

    // 2. Admin B issues a valid invitation for the user's normalized email with role ADMIN
    const invB = await issueInvitation(adminB, existing.email, 'ADMIN');

    // 3. User authenticates via Institute A session and accepts the Institute B invitation
    const res = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${existing.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invB.token }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      membership: { id: string; instituteId: string; role: string };
    };
    expect(body.membership.id).toBe(inactiveMemId);
    expect(body.membership.instituteId).toBe(B);
    expect(body.membership.role).toBe('ADMIN');

    // 4. Verify previously inactive membership is now active with stored invitation role
    const memRow = await adminPool.query<{ id: string; role: string; is_active: boolean }>(
      'SELECT id, role, is_active FROM public.institute_memberships WHERE id = $1::uuid',
      [inactiveMemId],
    );
    expect(memRow.rows).toEqual([{ id: inactiveMemId, role: 'ADMIN', is_active: true }]);

    // 5. Password hash remains completely unchanged
    const afterHash = (
      await adminPool.query<{ password_hash: string }>(
        'SELECT password_hash FROM public.users WHERE id = $1::uuid',
        [existing.userId],
      )
    ).rows[0]?.password_hash;
    expect(afterHash).toBe(beforeHash);

    // 6. Invitation consumed exactly once (replay rejected with 400)
    const invRow = await adminPool.query<{
      consumed_at: Date | null;
      consumed_by_user_id: string | null;
    }>(
      'SELECT consumed_at, consumed_by_user_id FROM public.auth_invitations WHERE id = $1::uuid',
      [invB.id],
    );
    expect(invRow.rows[0]?.consumed_at).not.toBeNull();
    expect(invRow.rows[0]?.consumed_by_user_id).toBe(existing.userId);

    const replay = await fetch(`${baseUrl}/api/auth/invitations/accept-existing`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${existing.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ token: invB.token }),
    });
    expect(replay.status).toBe(400);
  });
});
