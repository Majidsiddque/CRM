import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashRefreshToken } from '../src/auth/authRepository.js';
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
let staffA: TestAuthUser;
let viewerA: TestAuthUser;
let adminB: TestAuthUser;

beforeAll(async () => {
  ensureTestJwtEnv();
  const app = createApp(pool, { authPool });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  adminA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
  staffA = await createAuthenticatedTestUser(authPool, A, 'STAFF');
  viewerA = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
  adminB = await createAuthenticatedTestUser(authPool, B, 'ADMIN');
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

describe('Login Part 3.1 — Migration 010 & POST /api/auth/invitations', () => {
  it('migration 010 is idempotent, RDS-compatible, enforces FORCE RLS, and locks down privileges', async () => {
    const sqlPath = resolve(process.cwd(), 'db', 'migrations', '010_auth_invitations.sql');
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

    // Verify RLS + FORCE RLS + inst_isolation policy + institute_id index
    const rlsRes = await adminPool.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      `SELECT c.relrowsecurity, c.relforcerowsecurity
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'auth_invitations'`,
    );
    expect(rlsRes.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

    const polRes = await adminPool.query(
      `SELECT policyname FROM pg_catalog.pg_policies
        WHERE schemaname = 'public' AND tablename = 'auth_invitations' AND policyname = 'inst_isolation'`,
    );
    expect(polRes.rowCount).toBe(1);

    const idxRes = await adminPool.query(
      `SELECT indexname FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public' AND tablename = 'auth_invitations'
          AND indexname IN ('idx_auth_invitations_institute_id', 'uq_auth_invitations_active_institute_email', 'idx_auth_invitations_expires_at')`,
    );
    expect(idxRes.rowCount).toBe(3);

    // Function ownership, SECURITY DEFINER, pinned search_path, and least-privilege grants
    const fnRes = await adminPool.query<{
      owner: string;
      prosecdef: boolean;
      proconfig: string[] | null;
      public_exec: boolean;
      app_exec: boolean;
      auth_exec: boolean;
    }>(
      `SELECT pg_get_userbyid(p.proowner) AS owner,
              p.prosecdef,
              p.proconfig,
              has_function_privilege('public', p.oid, 'EXECUTE') AS public_exec,
              has_function_privilege('app_user', p.oid, 'EXECUTE') AS app_exec,
              has_function_privilege('auth_app_user', p.oid, 'EXECUTE') AS auth_exec
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.proname = 'auth_create_invitation'`,
    );
    expect(fnRes.rows).toEqual([
      {
        owner: 'auth_executor',
        prosecdef: true,
        proconfig: ['search_path=pg_catalog, pg_temp'],
        public_exec: false,
        app_exec: false,
        auth_exec: true,
      },
    ]);

    // Neither app_user nor auth_app_user may directly touch public.auth_invitations
    for (const restricted of [pool, authPool]) {
      await expect(restricted.query('SELECT * FROM public.auth_invitations')).rejects.toThrow(
        /permission denied/i,
      );
    }
    await expect(
      pool.query(
        'SELECT * FROM public.auth_create_invitation($1::uuid, $2::uuid, $3, $4, $5, 86400)',
        [adminA.sessionId, adminA.userId, 'forged@crm.local', 'STAFF', 'a'.repeat(64)],
      ),
    ).rejects.toThrow(/permission denied/i);

    // DB enforces 24-hour maximum TTL and ADMIN actor verification directly
    await expect(
      authPool.query(
        'SELECT * FROM public.auth_create_invitation($1::uuid, $2::uuid, $3, $4, $5, 86401)',
        [adminA.sessionId, adminA.userId, 'ttl.too.long@crm.local', 'STAFF', 'b'.repeat(64)],
      ),
    ).rejects.toThrow(/between 60 and 86400 seconds/i);

    await expect(
      authPool.query(
        'SELECT * FROM public.auth_create_invitation($1::uuid, $2::uuid, $3, $4, $5, 86400)',
        [staffA.sessionId, staffA.userId, 'staff.forged@crm.local', 'STAFF', 'c'.repeat(64)],
      ),
    ).rejects.toThrow(/active ADMIN session required/i);
  });

  it('creates a 24-hour hashed invitation for an ADMIN, returns raw token once with no-store, and never logs or persists raw token', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const invitedEmail = `  New.Invitee.${randomUUID().slice(0, 8)}@CRM.LOCAL  `;
      const res = await fetch(`${baseUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminA.accessToken}`,
          'content-type': 'application/json',
          // Client-supplied cross-institute header & body MUST be ignored
          'x-institute-id': B,
        },
        body: JSON.stringify({
          email: invitedEmail,
          role: 'staff',
          instituteId: B,
        }),
      });

      expect(res.status).toBe(201);
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('pragma')).toBe('no-cache');

      const body = (await res.json()) as {
        invitation: {
          id: string;
          instituteId: string;
          email: string;
          role: string;
          createdAt: string;
          expiresAt: string;
        };
        inviteToken: string;
      };

      expect(body.invitation.instituteId).toBe(A);
      expect(body.invitation.email).toBe(invitedEmail.trim().toLowerCase());
      expect(body.invitation.role).toBe('STAFF');
      expect(body.inviteToken).toBeTruthy();
      expect(Buffer.from(body.inviteToken, 'base64url').byteLength).toBe(32); // 256 bits

      // Exact 24-hour expiration
      const ttlMs =
        new Date(body.invitation.expiresAt).getTime() -
        new Date(body.invitation.createdAt).getTime();
      expect(ttlMs).toBe(24 * 60 * 60 * 1000);

      // Persisted row stores ONLY SHA-256 hash, never raw token
      const stored = await adminPool.query<{
        institute_id: string;
        invited_by_user_id: string;
        email: string;
        role: string;
        token_hash: string;
        consumed_at: Date | null;
        revoked_at: Date | null;
      }>(
        `SELECT institute_id, invited_by_user_id, email, role, token_hash, consumed_at, revoked_at
           FROM public.auth_invitations
          WHERE id = $1::uuid`,
        [body.invitation.id],
      );
      expect(stored.rowCount).toBe(1);
      expect(stored.rows[0]?.institute_id).toBe(A);
      expect(stored.rows[0]?.invited_by_user_id).toBe(adminA.userId);
      expect(stored.rows[0]?.token_hash).toBe(hashRefreshToken(body.inviteToken));
      expect(stored.rows[0]?.token_hash).not.toBe(body.inviteToken);
      expect(stored.rows[0]?.consumed_at).toBeNull();
      expect(stored.rows[0]?.revoked_at).toBeNull();

      // Raw token never appeared in any console log
      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ]
        .map(String)
        .join('\n');
      expect(allLogs).not.toContain(body.inviteToken);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('rejects unauthenticated, non-ADMIN, invalid email, and unauthorized role requests', async () => {
    // Unauthenticated -> 401
    const unauth = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'unauth@crm.local', role: 'STAFF' }),
    });
    expect(unauth.status).toBe(401);

    // STAFF -> 403
    const byStaff = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${staffA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'bystaff@crm.local', role: 'STAFF' }),
    });
    expect(byStaff.status).toBe(403);

    // VIEWER -> 403
    const byViewer = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${viewerA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: 'byviewer@crm.local', role: 'VIEWER' }),
    });
    expect(byViewer.status).toBe(403);

    // Invalid email -> 400
    for (const badEmail of ['', 'not-an-email', 123, `${'a'.repeat(250)}@crm.local`]) {
      const r = await fetch(`${baseUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminA.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: badEmail, role: 'STAFF' }),
      });
      expect(r.status).toBe(400);
    }

    // Unauthorized/invalid role -> 400
    for (const badRole of ['SUPERADMIN', 'OWNER', 'ROOT', '', 42]) {
      const r = await fetch(`${baseUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminA.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ email: 'valid.role.check@crm.local', role: badRole }),
      });
      expect(r.status).toBe(400);
    }
  });

  it('prevents duplicate active invitations per institute, allows re-invite after expiry, allows cross-institute invite, and rejects existing active members', async () => {
    const email = `dup.invite.${randomUUID().slice(0, 8)}@crm.local`;

    // 1. First invitation in Institute A succeeds (201)
    const first = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, role: 'VIEWER' }),
    });
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { invitation: { id: string } };

    // 2. Duplicate active invitation in Institute A is rejected (409)
    const dup = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, role: 'STAFF' }),
    });
    expect(dup.status).toBe(409);

    // 3. Same email CAN be invited to Institute B independently (201, instituteId = B)
    const instB = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminB.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, role: 'STAFF' }),
    });
    expect(instB.status).toBe(201);
    const instBBody = (await instB.json()) as { invitation: { instituteId: string } };
    expect(instBBody.invitation.instituteId).toBe(B);

    // 4. After first Institute A invitation expires, re-inviting revokes old row and creates new one (201)
    await adminPool.query(
      `UPDATE public.auth_invitations
          SET created_at = now() - INTERVAL '25 hours',
              expires_at = now() - INTERVAL '1 hour'
        WHERE id = $1::uuid`,
      [firstBody.invitation.id],
    );
    const reinvite = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email, role: 'STAFF' }),
    });
    expect(reinvite.status).toBe(201);

    const oldRow = await adminPool.query<{ revoked_at: Date | null }>(
      'SELECT revoked_at FROM public.auth_invitations WHERE id = $1::uuid',
      [firstBody.invitation.id],
    );
    expect(oldRow.rows[0]?.revoked_at).not.toBeNull();

    // 5. Inviting an already-active member of Institute A returns 409
    const existingMember = await fetch(`${baseUrl}/api/auth/invitations`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${adminA.accessToken}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ email: staffA.email, role: 'STAFF' }),
    });
    expect(existingMember.status).toBe(409);
  });

  it('serializes concurrent duplicate invitation creation via Promise.all with exactly one 201, one 409, one active DB row, and no logged raw token', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const email = `concurrent.invite.${randomUUID().slice(0, 8)}@crm.local`;
      const payload = JSON.stringify({ email, role: 'STAFF' });
      const headers = {
        authorization: `Bearer ${adminA.accessToken}`,
        'content-type': 'application/json',
      };

      const [res1, res2] = await Promise.all([
        fetch(`${baseUrl}/api/auth/invitations`, { method: 'POST', headers, body: payload }),
        fetch(`${baseUrl}/api/auth/invitations`, { method: 'POST', headers, body: payload }),
      ]);

      const statuses = [res1.status, res2.status].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 409]);

      const createdRes = res1.status === 201 ? res1 : res2;
      const createdBody = (await createdRes.json()) as {
        invitation: { id: string; instituteId: string; email: string; role: string };
        inviteToken: string;
      };
      expect(createdBody.invitation.instituteId).toBe(A);
      expect(createdBody.invitation.email).toBe(email);
      expect(createdBody.invitation.role).toBe('STAFF');
      expect(Buffer.from(createdBody.inviteToken, 'base64url').byteLength).toBe(32);

      // Exactly one active invitation row in PostgreSQL, no duplicates
      const dbRes = await adminPool.query<{ id: string; token_hash: string }>(
        `SELECT id, token_hash
           FROM public.auth_invitations
          WHERE institute_id = $1::uuid
            AND email = $2
            AND consumed_at IS NULL
            AND revoked_at IS NULL`,
        [A, email],
      );
      expect(dbRes.rowCount).toBe(1);
      expect(dbRes.rows[0]?.id).toBe(createdBody.invitation.id);
      expect(dbRes.rows[0]?.token_hash).toBe(hashRefreshToken(createdBody.inviteToken));

      // Raw token never appeared in logs
      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...warnSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ]
        .map(String)
        .join('\n');
      expect(allLogs).not.toContain(createdBody.inviteToken);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('enforces per-admin and per-IP rate limiting on POST /api/auth/invitations with 429 and Retry-After', async () => {
    const limitedApp = createApp(pool, {
      authPool,
      auth: {
        invitationAdminRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 2 }),
        invitationIpRateLimiter: createRateLimiter({ windowMs: 60_000, maxAttempts: 3 }),
      },
    });
    const limitedServer = limitedApp.listen(0, '127.0.0.1');
    await new Promise<void>((r) => limitedServer.once('listening', r));
    const limitedUrl = `http://127.0.0.1:${(limitedServer.address() as AddressInfo).port}`;

    try {
      // Admin A consumes its 2 per-admin attempts (also 2 IP attempts)
      for (let i = 0; i < 2; i += 1) {
        const res = await fetch(`${limitedUrl}/api/auth/invitations`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${adminA.accessToken}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            email: `rl.admina.${i}.${randomUUID().slice(0, 6)}@crm.local`,
            role: 'VIEWER',
          }),
        });
        expect(res.status).toBe(201);
      }

      // 3rd request from Admin A trips per-admin limiter -> 429 + Retry-After
      const adminLimited = await fetch(`${limitedUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminA.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email: `rl.admina.blocked.${randomUUID().slice(0, 6)}@crm.local`,
          role: 'VIEWER',
        }),
      });
      expect(adminLimited.status).toBe(429);
      expect(Number(adminLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);

      // Admin B (different admin, same IP) succeeds on IP attempt #3
      const adminBOk = await fetch(`${limitedUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminB.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email: `rl.adminb.ok.${randomUUID().slice(0, 6)}@crm.local`,
          role: 'VIEWER',
        }),
      });
      expect(adminBOk.status).toBe(201);

      // Admin B's 2nd request (IP attempt #4) trips per-IP limiter -> 429 + Retry-After
      const ipLimited = await fetch(`${limitedUrl}/api/auth/invitations`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${adminB.accessToken}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          email: `rl.adminb.blocked.${randomUUID().slice(0, 6)}@crm.local`,
          role: 'VIEWER',
        }),
      });
      expect(ipLimited.status).toBe(429);
      expect(Number(ipLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    } finally {
      await new Promise((r) => limitedServer.close(r));
    }
  });
});
