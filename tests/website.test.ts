import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import type pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { normaliseMobile, parseEnquiry } from '../src/websiteEnquiries.js';

// In-memory stand-in for the database: records every insert into website_enquiries.
const inserts: unknown[][] = [];
let failInsert = false;
const query = async (sql: string, params: unknown[] = []) => {
  if (sql.includes('insert into website_enquiries')) {
    if (failInsert) throw new Error('relation "website_enquiries" does not exist');
    inserts.push(params);
    return { rows: [], rowCount: 1 };
  }
  if (sql.includes('from website_enquiries')) {
    return { rows: [{ id: 'e1', kind: 'demo_call', mobile: '+919876543210', source_page: '/', created_at: '2026-12-12' }] };
  }
  return { rows: [] };
};
const pool = { query, connect: async () => ({ query, release: () => undefined }) } as unknown as pg.Pool;

let server: Server;
let base = '';
const oldToken = process.env.OPS_TOKEN;

beforeAll(async () => {
  process.env.OPS_TOKEN = 'website-test-ops-token';
  server = createServer(createApp(pool));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  if (oldToken === undefined) delete process.env.OPS_TOKEN;
  else process.env.OPS_TOKEN = oldToken;
});
beforeEach(() => {
  inserts.length = 0;
  failInsert = false;
});

// Each test request comes from a different (forwarded) IP so the per-IP limit does not interfere.
let ipCounter = 1;
const post = (body: unknown, ip = `203.0.113.${ipCounter++}`) =>
  fetch(`${base}/api/website/enquiries`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    body: JSON.stringify(body),
  });

describe('public website pages', () => {
  it('serves the marketing site at / and /coaching, and the CRM at /app', async () => {
    const [home, coaching, app] = await Promise.all(['/', '/coaching', '/app'].map((p) => fetch(base + p)));
    expect(home.status).toBe(200);
    expect(await home.text()).toContain('Clientory');
    expect(coaching.status).toBe(200);
    expect(await coaching.text()).toContain('Clientory');
    expect(app.status).toBe(200);
    expect(await app.text()).toContain("from '/auth-client.js'");
  });

  it('redirects /login to the CRM app', async () => {
    const res = await fetch(`${base}/login`, { redirect: 'manual' });
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/app');
  });

  for (const page of ['home.html', 'coaching.html']) {
    const html = readFileSync(resolve('public', page), 'utf8');

    it(`${page}: Login goes to the CRM, forms post to the backend, no preview placeholders`, () => {
      expect(html).not.toContain('claude.ai');
      expect(html).toContain('href="/app"');
      expect(html).toContain("fetch('/api/website/enquiries'");
      expect(html).not.toMatch(/in this preview/i);
      expect(html).toContain('name="website"'); // honeypot
      expect(html).toContain('<script src="/whatsapp-widget.js" defer></script>');
      expect(html).not.toMatch(/href="(index|coaching)\.html/);
    });

    it(`${page}: every local asset it references exists`, async () => {
      const refs = new Set<string>();
      for (const m of html.matchAll(/\/assets\/(v-\$\{[^}]+\}\.(?:mp4|jpg)|[\w.-]+)/g)) refs.add(m[1]!);
      expect(refs.size).toBeGreaterThan(0);
      const industries = ['salon', 'gym', 'clinic', 'coaching', 'school', 'training', 'realestate', 'restaurant'];
      const files = [...refs].flatMap((r) =>
        r.includes('${') ? industries.map((id) => r.replace(/\$\{[^}]+\}/, id)) : [r],
      );
      for (const f of files) expect(existsSync(resolve('public/assets', f)), f).toBe(true);
      const res = await fetch(`${base}/assets/clientory-logo.png`);
      expect(res.status).toBe(200);
    });
  }
});

describe('POST /api/website/enquiries', () => {
  it('saves a demo-call request with a normalised mobile number', async () => {
    const res = await post({ kind: 'demo_call', mobile: '98765 43210', page: '/', website: '' });
    expect(res.status).toBe(201);
    expect(inserts).toEqual([['demo_call', null, '+919876543210', null, null, null, '/']]);
  });

  it('saves a free-trial request with all fields, trimmed and capped', async () => {
    const res = await post({
      kind: 'free_trial',
      name: '  Priya\n Sharma ',
      mobile: '+91 91234-56789',
      business: 'Glow Salon',
      industry: 'Salon & spa',
      team_size: 'x'.repeat(200),
      page: '/coaching',
    });
    expect(res.status).toBe(201);
    expect(inserts[0]).toEqual(['free_trial', 'Priya Sharma', '+919123456789', 'Glow Salon', 'Salon & spa', 'x'.repeat(60), '/coaching']);
  });

  it.each([
    [{ kind: 'demo_call', mobile: '12345' }, 'mobile'],
    [{ kind: 'demo_call', mobile: '5876543210' }, 'mobile'],
    [{ kind: 'free_trial', mobile: '9876543210' }, 'name'],
    [{ kind: 'spam', mobile: '9876543210' }, 'request type'],
  ])('rejects invalid input %j', async (body, word) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain(word);
    expect(inserts).toHaveLength(0);
  });

  it('silently drops bot submissions that fill the honeypot', async () => {
    const res = await post({ kind: 'demo_call', mobile: '9876543210', website: 'http://spam.example' });
    expect(res.status).toBe(201);
    expect(inserts).toHaveLength(0);
  });

  it('limits each IP to 5 submissions per 10 minutes', async () => {
    const ip = '198.51.100.77';
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await post({ kind: 'demo_call', mobile: '9876543210' }, ip)).status);
    expect(statuses).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('returns a friendly error without database details when saving fails', async () => {
    failInsert = true;
    const res = await post({ kind: 'demo_call', mobile: '9876543210' });
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(text).toContain('could not send');
    expect(text).not.toContain('relation');
  });
});

describe('GET /api/ops/enquiries', () => {
  it('requires the ops token', async () => {
    expect((await fetch(`${base}/api/ops/enquiries`)).status).toBe(401);
  });

  it('lists enquiries for operators', async () => {
    const res = await fetch(`${base}/api/ops/enquiries`, { headers: { 'x-ops-token': 'website-test-ops-token' } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { rows: unknown[] }).rows).toHaveLength(1);
  });

  it('is shown on the ops page', () => {
    const ops = readFileSync(resolve('public/ops.html'), 'utf8');
    expect(ops).toContain('id="enquiries"');
    expect(ops).toContain("api('/api/ops/enquiries')");
  });
});

describe('enquiry parsing', () => {
  it.each([
    ['9876543210', '+919876543210'],
    ['09876543210', '+919876543210'],
    ['919876543210', '+919876543210'],
    ['+91 (98765) 43210', '+919876543210'],
    ['98765abc10', null],
    ['', null],
  ])('normaliseMobile(%j) = %j', (input, out) => {
    expect(normaliseMobile(input)).toBe(out);
  });

  it('maps unknown source pages to "other"', () => {
    const r = parseEnquiry({ kind: 'demo_call', mobile: '9876543210', page: '/evil' });
    expect('enquiry' in r && r.enquiry.sourcePage).toBe('other');
  });
});
