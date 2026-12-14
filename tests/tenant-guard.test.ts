/**
 * Tenant guard tests for the Express CRM backend.
 * Port of the NestJS isolation suite (institute-erp/tests/isolation) to Express + vitest.
 *
 * What this adds on top of tests/isolation.test.ts and tests/experiment-isolation.test.ts:
 *  A. Every table is checked automatically (RLS enabled + forced + policy + institute_id).
 *     Tables that are not protected yet are listed in KNOWN_GAPS (a to-do list that must shrink).
 *  B. Every route is found automatically and must reject a call with no login (401/403),
 *     except the short, explained PUBLIC list. Webhooks must reject unsigned calls.
 *  C. A forged x-institute-id header must have no effect on a logged-in request.
 *
 * Needs the same test database as the other tests (docker compose db + migrations 004-008).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { Express } from 'express';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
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
const DUMMY_UUID = '00000000-0000-4000-8000-000000000000';

// ---------------------------------------------------------------- lists to maintain
/** Protected by other means (SECURITY DEFINER functions, no direct privileges). */
const AUTH_TABLES = [
  'users',
  'institute_memberships',
  'auth_sessions',
  'auth_refresh_tokens',
  'auth_login_challenges',
  'auth_login_lockouts',
  'auth_login_slots',
  'auth_invitations',
  'auth_password_resets',
];

/** Tables with NO institute row-level security yet. Fix each one, then delete it from here. */
const KNOWN_GAPS: Record<string, string> = {
  institutes: 'decide policy (id = current institute) like the NestJS design',
  webhook_events: 'add institute_id + RLS, or keep global with a written reason',
  raw_punches: 'machine data: add institute_id from the registered device',
  punches: 'machine data: add institute_id from the registered device',
  processed_raw_punches: 'machine data: add institute_id',
  storage_usage: 'add institute_id + RLS',
  video_objects: 'add institute_id + RLS',
  jobs: 'add institute_id + RLS, or keep as ops-only with a written reason',
  failed_jobs: 'add institute_id + RLS, or keep as ops-only with a written reason',
  outbox_events: 'global hand-off ledger; enqueue/dispatch is service-only and inspection is ops-only',
  website_enquiries: 'prospects from the public website, before any institute exists; insert-only from the form, read is ops-only',
  pending_video_uploads: 'global quota reservations; creation/completion is ops-only and records contain no institute rows',
};

const IGNORED_TABLES = ['schema_migrations', '_migrations', 'migrations'];

/** Routes that are public on purpose. Keep this list short. */
const PUBLIC_ROUTES: Record<string, string> = {
  'GET /': 'public marketing website (static page)',
  'GET /coaching': 'public marketing website (static page)',
  'GET /invite': 'staff invitation page (static; the token stays in the URL fragment and is checked by the invitation API)',
  'GET /app': 'CRM login page (static); its data calls need login',
  'GET /login': 'redirect to /app',
  'POST /api/website/enquiries': 'public website demo/trial form: insert-only, validated, honeypot + IP rate limit; reads are ops-only',
  'GET /pay': 'public payment page',
  'GET /health': 'health check',
  'GET /ready': 'readiness check',
  'GET /api/site-config': 'non-secret page settings (WhatsApp chat number); reads no database rows',
  'GET /ops': 'static page; its data calls need x-ops-token',
  'GET /ops/jobs/failed': 'static page; its data calls need x-ops-token',
  'POST /api/auth/login': 'login flow (own checks + rate limit)',
  'POST /api/auth/select-institute': 'login flow (needs login challenge)',
  'POST /api/auth/refresh': 'login flow (needs refresh cookie)',
  'POST /api/auth/logout': 'login flow',
  'POST /api/auth/invitations/validate': 'public invitation token validation (SHA-256 hash lookup + rate limit)',
  'POST /api/auth/invitations/accept': 'public new-user invitation acceptance (single-use 256-bit token + rate limit)',
  'POST /api/auth/password-reset/request': 'public password-reset request (anti-enumeration + IP/email rate limit)',
  'POST /api/auth/password-reset/confirm': 'public password-reset confirmation (256-bit single-use token + rate limit)',
  'POST /api/attack': 'test-only route, exists only when NODE_ENV=test',
};
/** Webhooks have their own signature check: an unsigned call must never succeed. */
const isWebhook = (path: string) => /webhook/i.test(path);

// ---------------------------------------------------------------- setup
const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() }); // test-only

let app: Express;
let server: Server;
let base = '';
let userA: TestAuthUser;

const previousDeviceToken = process.env.ATTENDANCE_DEVICE_TOKEN;

beforeAll(async () => {
  ensureTestJwtEnv();
  // The attendance-machine routes are protected by the device token. Without a
  // token configured they are open outside production, which would make the
  // "rejects a call with no login" scan below meaningless for them. Set one so
  // the scan proves that a call without the device token is refused.
  process.env.ATTENDANCE_DEVICE_TOKEN = 'tenant-guard-test-device-token';
  app = createApp(pool, { authPool });
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  userA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
});

afterAll(async () => {
  if (previousDeviceToken === undefined) delete process.env.ATTENDANCE_DEVICE_TOKEN;
  else process.env.ATTENDANCE_DEVICE_TOKEN = previousDeviceToken;
  await new Promise((r) => server.close(r));
  await Promise.all([pool.end(), authPool.end(), adminPool.end()]);
});

// ---------------------------------------------------------------- A. tables
interface TableRow {
  table_name: string;
  rls: boolean;
  forced: boolean;
  policies: number;
  has_institute_id: boolean;
}

async function loadTables(): Promise<TableRow[]> {
  const r = await adminPool.query<TableRow>(`
    SELECT c.relname AS table_name,
           c.relrowsecurity AS rls,
           c.relforcerowsecurity AS forced,
           (SELECT count(*) FROM pg_policy p WHERE p.polrelid = c.oid)::int AS policies,
           EXISTS (SELECT 1 FROM information_schema.columns col
                   WHERE col.table_schema = 'public' AND col.table_name = c.relname
                     AND col.column_name = 'institute_id') AS has_institute_id
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'r'`);
  return r.rows.filter((t) => !IGNORED_TABLES.includes(t.table_name));
}

describe('A. tables', () => {
  it('every business table has institute_id + RLS (enabled, forced) + a policy', async () => {
    const bad = (await loadTables())
      .filter((t) => !AUTH_TABLES.includes(t.table_name) && !(t.table_name in KNOWN_GAPS))
      .filter((t) => !(t.has_institute_id && t.rls && t.forced && t.policies > 0))
      .map((t) => t.table_name);
    // A new table lands here until it has institute_id + RLS (or is added to KNOWN_GAPS with a reason).
    expect(bad).toEqual([]);
  });

  it('KNOWN_GAPS stays honest: a listed table that is now protected must be removed from the list', async () => {
    const tables = await loadTables();
    const nowFixed = tables
      .filter((t) => t.table_name in KNOWN_GAPS)
      .filter((t) => t.has_institute_id && t.rls && t.forced && t.policies > 0)
      .map((t) => t.table_name);
    expect(nowFixed).toEqual([]);
  });

  it('auth tables cannot be touched directly by the runtime roles', async () => {
    const privs = ['SELECT', 'INSERT', 'UPDATE', 'DELETE'];
    const leaks: string[] = [];
    for (const role of ['app_user', 'auth_app_user']) {
      for (const t of AUTH_TABLES) {
        for (const p of privs) {
          const r = await adminPool.query(`SELECT has_table_privilege($1, $2, $3) AS ok`, [
            role,
            `public.${t}`,
            p,
          ]);
          if (r.rows[0].ok) leaks.push(`${role} can ${p} ${t}`);
        }
      }
    }
    expect(leaks).toEqual([]);
  });

  it('runtime role cannot bypass RLS', async () => {
    const r = await adminPool.query(
      `SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname IN ('app_user','auth_app_user')`,
    );
    expect(r.rows.length).toBeGreaterThan(0);
    for (const row of r.rows) {
      expect({ role: row.rolname, super: row.rolsuper, bypass: row.rolbypassrls }).toEqual({
        role: row.rolname,
        super: false,
        bypass: false,
      });
    }
  });
});

// ---------------------------------------------------------------- B. routes
interface RouteInfo { method: string; path: string }

// Minimal shape of Express's internal router stack (only what the scan reads).
interface RouterLayer {
  route?: { path: string | string[]; methods: Record<string, boolean> };
  handle?: { stack?: RouterLayer[] };
}

function listRoutes(): RouteInfo[] {
  const out: RouteInfo[] = [];
  const walk = (stack: RouterLayer[]) => {
    for (const layer of stack) {
      if (layer.route) {
        // A route can be registered under several paths (e.g. the machine receiver);
        // each path is its own route and must be checked on its own.
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const m of Object.keys(layer.route.methods)) {
          for (const path of paths) out.push({ method: m.toUpperCase(), path: String(path) });
        }
      } else if (layer.handle?.stack) {
        walk(layer.handle.stack); // routers mounted at the root (machine, video, auth, ...)
      }
    }
  };
  walk((app as unknown as { router: { stack: RouterLayer[] } }).router.stack);
  const seen = new Set<string>();
  return out.filter((r) => {
    const k = `${r.method} ${r.path}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function call(r: RouteInfo, headers: Record<string, string> = {}) {
  const hasBody = ['POST', 'PUT', 'PATCH'].includes(r.method);
  return fetch(base + r.path.replace(/:\w+/g, DUMMY_UUID), {
    method: r.method,
    headers: { 'content-type': 'application/json', ...headers },
    body: hasBody ? '{}' : undefined,
    redirect: 'manual',
  });
}

describe('B. routes', () => {
  it('finds the routes (guards against an empty scan)', () => {
    expect(listRoutes().length).toBeGreaterThanOrEqual(10);
  });

  it('every route rejects a call with no login (401/403), except the explained public list', async () => {
    const wrong: string[] = [];
    for (const r of listRoutes()) {
      const key = `${r.method} ${r.path}`;
      if (key in PUBLIC_ROUTES || isWebhook(r.path)) continue;
      const res = await call(r);
      if (![401, 403].includes(res.status)) wrong.push(`${key} -> ${res.status}`);
    }
    // A new route that is not protected shows up here. Add auth, or add it to PUBLIC_ROUTES with a reason.
    expect(wrong).toEqual([]);
  });

  it('webhooks reject an unsigned call (never 2xx)', async () => {
    const hooks = listRoutes().filter((r) => isWebhook(r.path));
    expect(hooks.length).toBeGreaterThan(0);
    for (const r of hooks) {
      const res = await call(r);
      expect({ route: `${r.method} ${r.path}`, ok: res.status < 400 }).toEqual({
        route: `${r.method} ${r.path}`,
        ok: false,
      });
    }
  });

  it('every public route is on the list for a reason (no silent additions)', () => {
    const found = new Set(listRoutes().map((r) => `${r.method} ${r.path}`));
    const missing = Object.keys(PUBLIC_ROUTES).filter((k) => !found.has(k) && k !== 'POST /api/attack');
    expect(missing).toEqual([]); // remove entries for routes that no longer exist
  });
});

// ---------------------------------------------------------------- C. forged institute
describe('C. forged institute header', () => {
  it('x-institute-id / ?institute= cannot switch a logged-in user to another institute', async () => {
    const auth = { authorization: `Bearer ${userA.accessToken}` };
    const plain = await fetch(`${base}/api/students`, { headers: auth });
    const forgedHeader = await fetch(`${base}/api/students`, { headers: { ...auth, 'x-institute-id': B } });
    const forgedQuery = await fetch(`${base}/api/students?institute=${B}`, { headers: auth });
    expect(plain.status).toBe(200);
    const body = await plain.text();
    expect(forgedHeader.status).toBe(200);
    expect(await forgedHeader.text()).toBe(body);
    expect(forgedQuery.status).toBe(200);
    expect(await forgedQuery.text()).toBe(body);
  });
});
