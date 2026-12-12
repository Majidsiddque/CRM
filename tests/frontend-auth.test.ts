import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import path from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { hashPassword } from '../src/auth/password.js';
import { createRateLimiter } from '../src/auth/rateLimit.js';
import {
  ensureTestJwtEnv,
  getTestAdminDatabaseUrl,
  getTestAuthDatabaseUrl,
  seedTestInstituteUser,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';
// @ts-expect-error ESM browser module without ambient .d.ts
import { createCrmAuthClient } from '../public/auth-client.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
let server: Server;
let base = '';

/**
 * Simulates a browser fetch with an opaque HttpOnly cookie jar that JS cannot inspect.
 */
function createBrowserCookieFetch(baseUrl: string) {
  let refreshCookie = '';
  let refreshCalls = 0;

  const fetchImpl = async (input: string, init: RequestInit = {}) => {
    const url = input.startsWith('http') ? input : `${baseUrl}${input}`;
    if (input === '/api/auth/refresh') {
      refreshCalls += 1;
    }

    const headers = new Headers(init.headers ?? {});
    if (init.credentials === 'include' && refreshCookie) {
      headers.set('cookie', `crm_refresh_token=${refreshCookie}`);
    }

    const res = await fetch(url, {
      ...init,
      headers,
    });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      const match = setCookie.match(/crm_refresh_token=([^;]*)/);
      if (match) {
        const val = match[1] ?? '';
        if (!val || /Max-Age=0/i.test(setCookie)) {
          refreshCookie = '';
        } else {
          refreshCookie = val;
        }
      }
    }

    return res;
  };

  return {
    fetchImpl,
    getRefreshCalls: () => refreshCalls,
    hasRefreshCookie: () => Boolean(refreshCookie),
    clearCookieJar: () => {
      refreshCookie = '';
    },
  };
}

beforeAll(async () => {
  ensureTestJwtEnv();
  const limiter = createRateLimiter({ windowMs: 60_000, maxAttempts: 50 });
  server = createApp(pool, { authPool, auth: { loginRateLimiter: limiter } }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
  await authPool.end();
});

describe('Frontend auth client (public/auth-client.js)', () => {
  it('handles login, protected API calls, institute header stripping, refresh rotation, and logout', async () => {
    const email = `fe.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-Frontend-Password-2026!';
    const hash = await hashPassword(password);
    await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'Frontend Test Admin',
      passwordHash: hash,
      role: 'ADMIN',
    });

    const browser = createBrowserCookieFetch(base);
    const authEvents: Array<unknown> = [];
    let expiredCount = 0;

    const client = createCrmAuthClient({
      fetchImpl: browser.fetchImpl,
      onAuthChange: (u: unknown) => authEvents.push(u),
      onSessionExpired: () => {
        expiredCount += 1;
      },
    });

    // Invalid login fails cleanly
    await expect(client.login(email, 'Wrong-Password-2026!')).rejects.toThrow(
      /invalid email or password/i,
    );
    expect(client.isAuthenticated()).toBe(false);
    expect(client.getUser()).toBeNull();

    // Valid login sets in-memory user & HttpOnly cookie (single-institute skips selection)
    const user = await client.login(email, password);
    expect(user).toMatchObject({
      email,
      role: 'ADMIN',
      instituteId: A,
      requiresInstituteSelection: false,
    });
    expect(client.isAuthenticated()).toBe(true);
    expect(browser.hasRefreshCookie()).toBe(true);

    // authFetch attaches Bearer token and strips any accidental X-Institute-Id header
    const res = await client.authFetch('/api/people', {
      headers: { 'X-Institute-Id': B },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { rows: Array<{ institute_id: string }> };
    expect(body.rows.every((r) => r.institute_id === A)).toBe(true);

    // Explicit refresh rotates the cookie and keeps user authenticated
    const refreshed = await client.refresh();
    expect(refreshed).toBe(true);
    expect(client.isAuthenticated()).toBe(true);

    // Logout clears in-memory state and revokes server session
    await client.logout();
    expect(client.isAuthenticated()).toBe(false);
    expect(client.getUser()).toBeNull();
    expect(browser.hasRefreshCookie()).toBe(false);

    // Subsequent refresh fails and triggers onSessionExpired
    const postLogoutRefresh = await client.refresh();
    expect(postLogoutRefresh).toBe(false);
    expect(expiredCount).toBeGreaterThanOrEqual(1);
    expect(authEvents.length).toBeGreaterThanOrEqual(2);
  });

  it('automatically refreshes once on 401 and deduplicates concurrent refresh calls', async () => {
    let refreshCount = 0;
    let protectedCallCount = 0;

    const mockFetch = async (url: string, init: RequestInit = {}) => {
      if (url === '/api/auth/login') {
        return new Response(
          JSON.stringify({
            accessToken: 'expired-token-1',
            user: { id: 'u1', email: 'a@b.com', fullName: 'A', role: 'ADMIN', instituteId: A },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url === '/api/auth/refresh') {
        refreshCount += 1;
        await new Promise((r) => setTimeout(r, 20));
        return new Response(
          JSON.stringify({
            accessToken: 'fresh-token-2',
            user: { id: 'u1', email: 'a@b.com', fullName: 'A', role: 'ADMIN', instituteId: A },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }

      if (url.startsWith('/api/students')) {
        protectedCallCount += 1;
        const headers = new Headers(init.headers ?? {});
        const auth = headers.get('authorization');
        expect(headers.get('x-institute-id')).toBeNull();
        if (auth === 'Bearer expired-token-1') {
          return new Response(JSON.stringify({ error: 'Expired' }), { status: 401 });
        }
        if (auth === 'Bearer fresh-token-2') {
          return new Response(JSON.stringify({ ok: true }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
      }

      return new Response('Not found', { status: 404 });
    };

    const client = createCrmAuthClient({ fetchImpl: mockFetch });
    await client.login('a@b.com', 'password123456');

    // Fire 3 concurrent requests that all initially get 401
    const responses = await Promise.all([
      client.authFetch('/api/students?q=1', { headers: { 'X-Institute-Id': B } }),
      client.authFetch('/api/students?q=2', { headers: { 'x-institute-id': B } }),
      client.authFetch('/api/students?q=3'),
    ]);

    expect(responses.every((r) => r.status === 200)).toBe(true);
    // Deduplicated: only 1 refresh request despite 3 simultaneous 401s
    expect(refreshCount).toBe(1);
    // 3 initial 401s + 3 retried 200s
    expect(protectedCallCount).toBe(6);
  });

  it('triggers onSessionExpired and throws when refresh fails after 401', async () => {
    let expiredCalls = 0;

    const mockFetch = async (url: string) => {
      if (url === '/api/auth/login') {
        return new Response(
          JSON.stringify({
            accessToken: 'stale-token',
            user: { id: 'u1', email: 'a@b.com', fullName: 'A', role: 'STAFF', instituteId: A },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url === '/api/auth/refresh') {
        return new Response(JSON.stringify({ error: 'Session revoked' }), { status: 401 });
      }
      return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    };

    const client = createCrmAuthClient({
      fetchImpl: mockFetch,
      onSessionExpired: () => {
        expiredCalls += 1;
      },
    });

    await client.login('a@b.com', 'password123456');
    await expect(client.authFetch('/api/people')).rejects.toThrow(/Session expired/);
    expect(expiredCalls).toBe(1);
    expect(client.isAuthenticated()).toBe(false);
    expect(client.getUser()).toBeNull();
  });

  it('supports multi-institute login selection, blocks foreign/revoked institutes, and preserves refresh/logout', async () => {
    const email = `fe.multi.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-Frontend-Multi-Password-2026!';
    const hash = await hashPassword(password);
    const seeded = await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'Frontend Multi User',
      passwordHash: hash,
      role: 'ADMIN',
    });

    const adminPool = new pg.Pool({ connectionString: getTestAdminDatabaseUrl() });
    try {
      await adminPool.query(
        "INSERT INTO public.institute_memberships (user_id, institute_id, role) VALUES ($1, $2, 'STAFF')",
        [seeded.id, B],
      );

      const browser = createBrowserCookieFetch(base);
      const sentBodies: Array<{ url: string; body: string }> = [];
      const trackingFetch = async (input: string, init: RequestInit = {}) => {
        if (typeof init.body === 'string') {
          sentBodies.push({ url: input, body: init.body });
        }
        return browser.fetchImpl(input, init);
      };
      const client = createCrmAuthClient({ fetchImpl: trackingFetch });

      // Step 1: login verifies password and returns single-use challenge + memberships (with institute names) WITHOUT creating a session or cookie
      const step1 = await client.login(email, password);
      expect(step1.requiresInstituteSelection).toBe(true);
      expect(step1.expiresIn).toBe(300);
      expect(step1.memberships).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ instituteId: A, instituteName: expect.any(String), role: 'ADMIN' }),
          expect.objectContaining({ instituteId: B, instituteName: expect.any(String), role: 'STAFF' }),
        ]),
      );
      expect(client.isAuthenticated()).toBe(false);
      expect(browser.hasRefreshCookie()).toBe(false);

      // Client-side guard blocks selecting an arbitrary institute not in server list
      const foreignInst = randomUUID();
      await expect(client.selectInstitute(foreignInst)).rejects.toThrow(
        /not available for this account/i,
      );
      expect(client.isAuthenticated()).toBe(false);
      expect(browser.hasRefreshCookie()).toBe(false);

      // Cancel clears temporary in-memory selection state cleanly
      client.cancelInstituteSelection();
      expect(client.getPendingMemberships()).toEqual([]);
      await expect(client.selectInstitute(B)).rejects.toThrow(/sign in again/i);

      // Re-initiate and complete selection for Institute B via /api/auth/select-institute (password MUST NOT be re-sent)
      const step1Again = await client.login(email, password);
      expect(step1Again.requiresInstituteSelection).toBe(true);

      const selected = await client.selectInstitute(B);
      expect(selected).toMatchObject({
        email,
        instituteId: B,
        role: 'STAFF',
        requiresInstituteSelection: false,
      });
      expect(client.isAuthenticated()).toBe(true);
      expect(client.getPendingMemberships()).toEqual([]);
      expect(browser.hasRefreshCookie()).toBe(true);

      const selectCall = sentBodies.find((b) => b.url === '/api/auth/select-institute');
      expect(selectCall).toBeDefined();
      expect(selectCall!.body).not.toContain(password);
      expect(selectCall!.body).toContain('"challenge"');

      // Protected API call returns ONLY Institute B rows
      const peopleRes = await client.authFetch('/api/people');
      expect(peopleRes.status).toBe(200);
      const peopleJson = (await peopleRes.json()) as { rows: Array<{ institute_id: string }> };
      expect(peopleJson.rows.every((r) => r.institute_id === B)).toBe(true);

      // Refresh rotation & logout work cleanly after multi-institute login
      expect(await client.refresh()).toBe(true);
      await client.logout();
      expect(client.isAuthenticated()).toBe(false);
      expect(browser.hasRefreshCookie()).toBe(false);

      // If Institute B membership is disabled between step 1 and step 2, server rejects selection & clears pending state
      const step1Revoke = await client.login(email, password);
      expect(step1Revoke.requiresInstituteSelection).toBe(true);
      await adminPool.query(
        'UPDATE public.institute_memberships SET is_active = false WHERE user_id = $1 AND institute_id = $2',
        [seeded.id, B],
      );
      await expect(client.selectInstitute(B)).rejects.toThrow(
        /unable to sign in to the selected institute/i,
      );
      expect(client.isAuthenticated()).toBe(false);
      expect(client.getPendingMemberships()).toEqual([]);
      expect(browser.hasRefreshCookie()).toBe(false);
    } finally {
      await adminPool.end();
    }
  });
});

describe('Frontend HTML & auth-client static security checks', () => {
  const root = process.cwd();
  const authClientJs = readFileSync(path.join(root, 'public', 'auth-client.js'), 'utf8');
  const crmHtml = readFileSync(path.join(root, 'public', 'crm.html'), 'utf8');
  const payHtml = readFileSync(path.join(root, 'public', 'pay.html'), 'utf8');

  it('public/auth-client.js never persists tokens to localStorage or sessionStorage', () => {
    expect(authClientJs).not.toMatch(/localStorage\.(setItem|getItem|removeItem)/);
    expect(authClientJs).not.toMatch(/sessionStorage\.(setItem|getItem|removeItem)/);
    expect(authClientJs).toContain("credentials: 'include'");
  });

  it('public/crm.html renders login & institute-selection UI, displays role/institute badge, and removes client institute switcher', () => {
    expect(crmHtml).toContain('id="auth-screen"');
    expect(crmHtml).toContain('id="login-form"');
    expect(crmHtml).toContain('id="login-email"');
    expect(crmHtml).toContain('id="login-password"');
    expect(crmHtml).toContain('id="institute-select-card"');
    expect(crmHtml).toContain('id="institute-select-heading"');
    expect(crmHtml).toContain('id="institute-list"');
    expect(crmHtml).toContain('id="institute-select-error"');
    expect(crmHtml).toContain('id="institute-back-btn"');
    expect(crmHtml).toContain('auth.selectInstitute');
    expect(crmHtml).toContain('auth.cancelInstituteSelection');
    expect(crmHtml).toContain('id="auth-badge"');
    expect(crmHtml).toContain('id="logout-btn"');
    expect(crmHtml).toContain("from '/auth-client.js'");
    expect(crmHtml).not.toContain('<select id="institute"');
    expect(crmHtml).not.toContain('X-Institute-Id');
  });

  it('public/pay.html preserves TEST MODE banner, removes client institute selector, displays auth badge, and does not send client institute_id', () => {
    expect(payHtml).toContain('TEST MODE');
    expect(payHtml).toContain("from '/auth-client.js'");
    expect(payHtml).toContain('auth.authFetch');
    expect(payHtml).toContain('id="auth-badge"');
    expect(payHtml).toContain('id="auth-role"');
    expect(payHtml).toContain('id="auth-inst"');
    expect(payHtml).toContain('id="auth-required-banner"');
    expect(payHtml).toContain('auth.refresh()');
    expect(payHtml).not.toContain('<select id="institute"');
    expect(payHtml).not.toContain('institute_id: inst');
    expect(payHtml).not.toContain('?institute=${encodeURIComponent(inst)}');
  });

  it('serves /, /app, /pay, and /auth-client.js live and emits HttpOnly/SameSite/Secure cookie attributes', async () => {
    const [siteRes, crmRes, payRes, jsRes] = await Promise.all([
      fetch(`${base}/`),
      fetch(`${base}/app`),
      fetch(`${base}/pay`),
      fetch(`${base}/auth-client.js`),
    ]);
    expect(siteRes.status).toBe(200);
    expect(crmRes.status).toBe(200);
    expect(await crmRes.text()).toContain("from '/auth-client.js'");
    expect(payRes.status).toBe(200);
    expect(jsRes.status).toBe(200);
    expect(await jsRes.text()).toContain('createCrmAuthClient');

    // No console.log of accessToken or refreshToken in frontend assets
    expect(authClientJs).not.toMatch(/console\.(log|info|debug)\s*\([^)]*(token|accessToken|refreshToken)/i);
    expect(crmHtml).not.toMatch(/console\.(log|info|debug)\s*\([^)]*(token|accessToken|refreshToken)/i);
    expect(payHtml).not.toMatch(/console\.(log|info|debug)\s*\([^)]*(token|accessToken|refreshToken)/i);

    // Verify Secure cookie attribute is emitted when NODE_ENV=production
    const email = `prod-cookie.${randomUUID().slice(0, 8)}@crm.local`;
    const password = 'Strong-Cookie-Password-2026!';
    await seedTestInstituteUser({
      instituteId: A,
      email,
      fullName: 'Cookie Attr User',
      passwordHash: await hashPassword(password),
      role: 'ADMIN',
    });

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const loginRes = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      expect(loginRes.status).toBe(200);
      const setCookie = loginRes.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Lax');
      expect(setCookie).toContain('Path=/api/auth');
      expect(setCookie).toContain('Secure');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
