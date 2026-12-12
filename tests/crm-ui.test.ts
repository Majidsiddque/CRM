// @vitest-environment happy-dom
/**
 * The CRM screens (public/crm/) rendered in a DOM against the real API + test database:
 *  1. no HTML parsing APIs anywhere in the CRM code;
 *  2. hostile data (script tags, event-handler strings) shows up as plain text on every screen;
 *  3. the main flows work through the forms: add lead -> admit with fee plan -> collect fee -> receipt.
 */
import { readFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createAuthenticatedTestUser, getTestAuthDatabaseUrl, type TestAuthUser } from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const XSS = '<img src=x onerror="globalThis.__pwned=1">';
const XSS2 = '<script>globalThis.__pwned=1</script>';
const tag = randomUUID().slice(0, 6);

const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
let server: http.Server;
let port = 0;
let admin: TestAuthUser;

/** Node http client shaped like fetch's Response (happy-dom replaces global fetch). */
function nodeFetch(url: string, init: { method?: string; headers?: Record<string, string>; body?: string } = {}) {
  return new Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port, path: url, method: init.method ?? 'GET',
      headers: { ...(init.headers ?? {}), Authorization: `Bearer ${admin.accessToken}` } }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        done({ status: res.statusCode ?? 0, ok: (res.statusCode ?? 0) < 400, json: async () => (text ? JSON.parse(text) : {}) });
      });
    });
    req.on('error', fail);
    if (init.body) req.write(init.body);
    req.end();
  });
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const apiCall = async (method: string, url: string, body?: unknown): Promise<any> => {
  const res = await nodeFetch(url, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(data)}`);
  return data;
};

const seeded: Record<string, string> = {};

beforeAll(async () => {
  admin = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
  server = createApp(pool, { authPool }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  port = (server.address() as AddressInfo).port;

  // Hostile data on every kind of record.
  const course = await apiCall('POST', '/api/courses', { name: `${XSS} ${tag}`, description: XSS2, duration: XSS2, fee_paise: 100_000 });
  const batch = await apiCall('POST', '/api/batches', { course_id: course.id, name: XSS2, timing: XSS });
  const lead = await apiCall('POST', '/api/enquiries', { name: `${XSS} lead ${tag}`, course: XSS2, notes: XSS, next_follow_up: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10) });
  await apiCall('POST', `/api/enquiries/${lead.id}/activities`, { kind: 'note', body: XSS2 });
  const student = await apiCall('POST', `/api/enquiries/${lead.id}/convert`, {
    batch_id: batch.id, guardian_name: XSS, city: XSS2, notes: XSS,
    fee_plan: { title: XSS2, total_paise: 100_000, installments: [{ due_date: '2026-01-01', amount_paise: 100_000 }] },
  });
  const plan = (await apiCall('GET', `/api/students/${student.id}`)).fee_plans[0];
  const pay = await apiCall('POST', '/api/fee-payments', { student_id: student.id, fee_plan_id: plan.id, amount_paise: 40_000, mode: 'UPI', reference: XSS, notes: XSS2 });
  await apiCall('PATCH', `/api/students/${student.id}`, { attendance_pin: `9${Date.now().toString().slice(-7)}` });
  await apiCall('PUT', '/api/attendance', { marks: [{ student_id: student.id, status: 'Late', note: XSS }] });
  await apiCall('POST', '/api/attendance/devices', { serial: `UI${tag}`.toUpperCase(), name: XSS });
  await apiCall('POST', '/api/tasks', { title: `${XSS} task ${tag}`, notes: XSS2, lead_id: lead.id, assigned_to: admin.userId, due_date: '2026-01-01' });
  Object.assign(seeded, { course: course.id, lead: lead.id, student: student.id, payment: pay.id });

  document.body.innerHTML = '<nav id="nav"></nav><div id="page-head"></div><main id="view" tabindex="-1"></main><div id="toast"></div>';
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
  await authPool.end();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor<T>(fn: () => T | null | undefined | false, what: string, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}; view: ${document.getElementById('view')?.textContent?.slice(0, 300)}`);
    await sleep(20);
  }
}
const view = () => document.getElementById('view')!;
const heading = () => document.querySelector('#page-head h1')?.textContent ?? '';

async function open(hash: string, expectTitle: string | RegExp) {
  location.hash = hash;
  window.dispatchEvent(new Event('hashchange'));
  await waitFor(() => (typeof expectTitle === 'string' ? heading().includes(expectTitle) : expectTitle.test(heading())) && !view().querySelector('.loading'), `page ${hash}`);
  expect(view().querySelector('.error-box'), `${hash}: ${view().textContent}`).toBeNull();
}

function assertInert(where: string) {
  for (const el of Array.from(document.body.querySelectorAll('*'))) {
    expect(['IMG', 'SCRIPT', 'IFRAME', 'OBJECT'].includes(el.tagName), `${where}: <${el.tagName}> element`).toBe(false);
    for (const attr of Array.from(el.attributes)) {
      expect(/^on/i.test(attr.name), `${where}: ${attr.name} attribute on <${el.tagName}>`).toBe(false);
      expect(/^\s*javascript:/i.test(attr.value), `${where}: javascript: URL`).toBe(false);
    }
  }
  expect((globalThis as { __pwned?: number }).__pwned).toBeUndefined();
}

describe('CRM code never parses HTML', () => {
  const files = [
    ...readdirSync(resolve('public/crm')).filter((f) => f.endsWith('.js')).map((f) => join('public/crm', f)),
    ...readdirSync(resolve('public/crm/views')).map((f) => join('public/crm/views', f)),
  ];
  it.each(files)('%s', (file) => {
    const src = readFileSync(resolve(file), 'utf8');
    expect(src).not.toMatch(/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\(|new Function\(|createContextualFragment|DOMParser/);
  });

  it('crm.html script uses no HTML parsing and no inline handlers', () => {
    const html = readFileSync(resolve('public/crm.html'), 'utf8');
    expect(html).not.toMatch(/\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write/);
    expect(html).not.toMatch(/\son[a-z]+=["']/i);
  });
});

describe('ui helpers', () => {
  it('h() puts strings in as text, refuses inline handlers and unsafe links', async () => {
    const { h } = await import('../public/crm/ui.js');
    const el = h('div', { title: XSS }, XSS, h('a', { href: 'javascript:alert(1)' }, 'x'), h('a', { href: '/ok' }, 'y'));
    expect(el.children.length).toBe(2);
    expect(el.textContent).toContain(XSS);
    expect(el.querySelector('a')?.getAttribute('href')).toBeNull();
    expect(el.querySelectorAll('a')[1].getAttribute('href')).toBe('/ok');
    expect(() => h('div', { onclick: 'alert(1)' })).toThrow();
  });

  it('money helpers format and parse rupees', async () => {
    const { money, moneyShort, toPaise } = await import('../public/crm/ui.js');
    expect(money(123456789)).toBe('₹12,34,567.89');
    expect(moneyShort(250_000_00)).toBe('₹2.5L');
    expect(toPaise('12,500.5')).toBe(1_250_050);
    expect(toPaise('')).toBeNull();
    expect(Number.isNaN(toPaise('12abc'))).toBe(true);
  });
});

describe('every screen renders hostile data as text', () => {
  beforeAll(async () => {
    const { startApp } = await import('../public/crm/app.js');
    location.hash = '#/dashboard';
    const app = startApp({ authFetch: nodeFetch, user: { id: admin.userId, email: 'a@x', fullName: 'Asha Admin', instituteId: A, role: 'ADMIN' } });
    await app.ready;
  });

  it.each([
    ['#/dashboard', /Good (morning|afternoon|evening), Asha/],
    ['#/leads', 'Leads'],
    ['#/leads?mode=list&view=all', 'Leads'],
    ['#/students', 'Students'],
    ['#/courses', 'Courses'],
    ['#/fees', 'Fees'],
    ['#/fees?tab=payments', 'Fees'],
    ['#/attendance', 'Attendance'],
    ['#/tasks', 'Tasks'],
    ['#/tasks?who=all&view=all', 'Tasks'],
    ['#/team', 'Team'],
  ])('%s', async (hash, title) => {
    await open(hash, title);
    assertInert(hash);
  });

  it('lead, student and receipt pages', async () => {
    await open(`#/leads/${seeded.lead}`, XSS);
    expect(view().textContent).toContain(XSS2); // activity body + course as text
    assertInert('lead');
    await open(`#/students/${seeded.student}`, XSS);
    expect(view().textContent).toContain(XSS2);
    assertInert('student');
    await open(`#/receipts/${seeded.payment}`, 'Receipt #');
    expect(view().textContent).toContain(XSS);
    assertInert('receipt');
  });

  it('shows a clear message for a record that does not exist', async () => {
    location.hash = `#/students/${randomUUID()}`;
    window.dispatchEvent(new Event('hashchange'));
    await waitFor(() => view().querySelector('.error-box'), 'error box');
    expect(view().textContent).toContain('does not exist');
  });
});

describe('main flows through the forms', () => {
  const fill = (root: ParentNode, name: string, value: string) => {
    const el = root.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLSelectElement;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  const clickButton = (root: ParentNode, label: string) => {
    const b = Array.from(root.querySelectorAll('button')).find((x) => x.textContent?.trim() === label);
    if (!b) throw new Error(`no button "${label}"`);
    b.click();
  };
  const dialog = () => waitFor(() => document.querySelector('dialog.modal') as HTMLDialogElement | null, 'dialog');
  const submit = async (dlg: HTMLElement) => {
    (dlg.querySelector('form') as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }));
    await waitFor(() => !document.body.contains(dlg) || dlg.querySelector('.form-error')?.textContent, 'dialog to close');
    const err = dlg.querySelector('.form-error')?.textContent;
    if (document.body.contains(dlg)) throw new Error(`form error: ${err}`);
  };

  it('adds a lead, admits it with a 3-instalment fee plan, collects a fee and opens the receipt', async () => {
    const name = `Flow Student ${tag}`;
    await open('#/leads', 'Leads');
    clickButton(document.getElementById('page-head')!, 'Add lead');
    let dlg = await dialog();
    fill(dlg, 'name', name);
    fill(dlg, 'phone', '98765 43210');
    fill(dlg, 'course', 'Spoken English');
    fill(dlg, 'source', 'Referral');
    await submit(dlg);
    await waitFor(() => heading() === name, 'lead page');

    clickButton(document.getElementById('page-head')!, 'Admit as student');
    dlg = await dialog();
    const editor = dlg.querySelector('.fee-editor') as HTMLElement;
    const inputs = editor.querySelectorAll('.form-grid input');
    (inputs[1] as HTMLInputElement).value = '30000'; // total
    inputs[1].dispatchEvent(new Event('input'));
    (inputs[2] as HTMLInputElement).value = '3000'; // discount
    inputs[2].dispatchEvent(new Event('input'));
    (inputs[3] as HTMLInputElement).value = '3'; // instalments
    inputs[3].dispatchEvent(new Event('change'));
    expect(editor.querySelectorAll('.inst-row')).toHaveLength(3);
    expect(editor.querySelector('.inst-sum')?.textContent).toContain('✓');
    await submit(dlg);
    await waitFor(() => heading() === name && view().querySelector('.plan'), 'student page');
    expect(view().textContent).toContain('₹27,000');

    clickButton(document.getElementById('page-head')!, 'Collect fee');
    dlg = await dialog();
    expect((dlg.querySelector('[name=amount]') as HTMLInputElement).value).toBe('9000'); // first instalment
    fill(dlg, 'mode', 'Cash');
    await submit(dlg);
    await waitFor(() => heading().startsWith('Receipt #'), 'receipt');
    expect(view().textContent).toContain('₹9,000');
    expect(view().textContent).toContain(name);

    const s = (await apiCall('GET', `/api/students?search=${encodeURIComponent(name)}`)).rows[0];
    expect(s).toMatchObject({ status: 'Active', balance_paise: 1_800_000 });
  });
  it('marks attendance in the register and adds a task', async () => {
    const name = `Register Kid ${tag}`;
    const kid = await apiCall('POST', '/api/students', { name, status: 'Active' });
    await open('#/attendance', 'Attendance');
    const row = await waitFor(() => Array.from(view().querySelectorAll('.register li')).find((li) => li.textContent?.includes(name)), 'register row');
    (row.querySelector('button[data-v="Absent"]') as HTMLButtonElement).click();
    expect(row.querySelector('button[data-v="Absent"]')?.getAttribute('aria-pressed')).toBe('true');
    clickButton(document.getElementById('page-head')!, 'Save attendance (1)');
    let marked = null;
    for (let i = 0; i < 100 && !marked; i++) {
      await sleep(30);
      const day = await apiCall('GET', '/api/attendance');
      marked = day.rows.find((r: { id: string; status: string }) => r.id === kid.id && r.status === 'Absent') ?? null;
    }
    expect(marked).toBeTruthy();

    await open('#/tasks', 'Tasks');
    clickButton(document.getElementById('page-head')!, 'Add task');
    const dlg = await dialog();
    fill(dlg, 'title', `Ring parents of ${name}`);
    fill(dlg, 'priority', 'High');
    await submit(dlg);
    await waitFor(() => view().textContent?.includes(`Ring parents of ${name}`), 'task in list');
    const box = Array.from(view().querySelectorAll('.task')).find((li) => li.textContent?.includes(name))!.querySelector('input') as HTMLInputElement;
    box.click();
    await waitFor(() => !view().textContent?.includes(`Ring parents of ${name}`), 'task to leave the open list');
  }, 30_000);
});
