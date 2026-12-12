/**
 * Core CRM: leads -> admission -> fee plan -> payments -> receipts -> dues -> dashboard,
 * plus courses & batches, roles, and institute separation for every new route.
 * Needs the test database (schema + migrations incl. 016).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { summarisePlan } from '../src/crm/fees.js';
import { todayIst } from '../src/crm/http.js';
import { createAuthenticatedTestUser, getTestAuthDatabaseUrl } from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });

let server: Server;
let base = '';
const tok: Record<string, string> = {};
const tag = randomUUID().slice(0, 6);
const uniquePhone = `9${String(Date.now()).slice(-9)}`;

beforeAll(async () => {
  tok.adminA = (await createAuthenticatedTestUser(authPool, A, 'ADMIN')).accessToken;
  tok.staffA = (await createAuthenticatedTestUser(authPool, A, 'STAFF')).accessToken;
  tok.viewerA = (await createAuthenticatedTestUser(authPool, A, 'VIEWER')).accessToken;
  tok.adminB = (await createAuthenticatedTestUser(authPool, B, 'ADMIN')).accessToken;
  server = createApp(pool, { authPool }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
  await authPool.end();
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
async function call(method: string, path: string, who: string, payload?: unknown): Promise<{ status: number; data: J }> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${tok[who]}` },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const textBody = await res.text();
  return { status: res.status, data: textBody ? JSON.parse(textBody) : null };
}
const plusDays = (n: number) => {
  const d = new Date(`${todayIst()}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe('courses and batches', () => {
  it('creates, renames (carrying students and leads along) and deletes a course', async () => {
    const created = await call('POST', '/api/courses', 'adminA', { name: `Java ${tag}`, fee_paise: 2_400_000, duration: '6 months' });
    expect(created.status).toBe(201);
    expect(created.data).toMatchObject({ name: `Java ${tag}`, fee_paise: 2_400_000, fees: '₹24,000', duration: '6 months', active: true });

    expect((await call('POST', '/api/courses', 'adminA', { name: `java ${tag}` })).status).toBe(400); // duplicate name
    const stu = await call('POST', '/api/students', 'staffA', { name: 'Rename Follower', course: `Java ${tag}` });
    const lead = await call('POST', '/api/enquiries', 'staffA', { name: 'Lead Follower', course: `Java ${tag}` });

    const renamed = await call('PATCH', `/api/courses/${created.data.id}`, 'adminA', { name: `Java Pro ${tag}` });
    expect(renamed.status).toBe(200);
    expect((await call('GET', `/api/students/${stu.data.id}`, 'adminA')).data.course).toBe(`Java Pro ${tag}`);
    expect((await call('GET', `/api/enquiries/${lead.data.id}`, 'adminA')).data.course).toBe(`Java Pro ${tag}`);

    expect((await call('PATCH', `/api/courses/${created.data.id}`, 'staffA', { name: 'x' })).status).toBe(403); // ADMIN only
    expect((await call('DELETE', `/api/courses/${created.data.id}`, 'adminA')).status).toBe(204);
  });

  it('creates a batch, and a student placed in it takes the batch course', async () => {
    const course = await call('POST', '/api/courses', 'adminA', { name: `Python ${tag}` });
    const batch = await call('POST', '/api/batches', 'staffA', {
      course_id: course.data.id, name: 'Morning A', timing: '7-9 AM', start_date: plusDays(3), capacity: 30,
    });
    expect(batch.status).toBe(201);
    expect(batch.data).toMatchObject({ name: 'Morning A', course_name: `Python ${tag}`, students_count: 0, capacity: 30 });

    const stu = await call('POST', '/api/students', 'staffA', { name: 'Batch Kid', batch_id: batch.data.id, course: 'ignored' });
    expect(stu.status).toBe(201);
    expect(stu.data).toMatchObject({ course: `Python ${tag}`, batch_name: 'Morning A', batch_timing: '7-9 AM' });

    const list = await call('GET', `/api/batches?course_id=${course.data.id}`, 'viewerA');
    expect(list.data.rows[0].students_count).toBe(1);
  });

  it("does not let another institute use or see A's courses and batches", async () => {
    const course = await call('POST', '/api/courses', 'adminA', { name: `Private ${tag}` });
    const batch = await call('POST', '/api/batches', 'adminA', { course_id: course.data.id, name: 'Secret batch' });
    expect((await call('POST', '/api/batches', 'adminB', { course_id: course.data.id, name: 'Hijack' })).status).toBe(400);
    expect((await call('PATCH', `/api/courses/${course.data.id}`, 'adminB', { name: 'Hijack' })).status).toBe(404);
    expect((await call('DELETE', `/api/batches/${batch.data.id}`, 'adminB')).status).toBe(404);
    expect((await call('POST', '/api/students', 'adminB', { name: 'B kid', batch_id: batch.data.id })).status).toBe(400);
    const bCourses = await call('GET', '/api/courses', 'adminB');
    expect(bCourses.data.rows.map((c: J) => c.name)).not.toContain(`Private ${tag}`);
  });
});

describe('leads pipeline', () => {
  it('creates a lead, logs a call (moving it to Contacted), sets a follow-up, and lists it as due', async () => {
    const lead = await call('POST', '/api/enquiries', 'staffA', {
      name: `Aarav ${tag}`, course: 'Full Stack Web', phone: '+91 98765 43210', source: 'Website', next_follow_up: todayIst(),
    });
    expect(lead.status).toBe(201);
    expect(lead.data).toMatchObject({ stage: 0, source: 'Website', phone: '+91 98765 43210', next_follow_up: todayIst() });

    const due = await call('GET', '/api/enquiries?due=today', 'viewerA');
    expect(due.data.rows.map((r: J) => r.id)).toContain(lead.data.id);

    const act = await call('POST', `/api/enquiries/${lead.data.id}/activities`, 'staffA', {
      kind: 'call', body: 'Interested in evening batch', next_follow_up: plusDays(2),
    });
    expect(act.status).toBe(201);
    expect(act.data).toMatchObject({ stage: 1, next_follow_up: plusDays(2) });

    const detail = await call('GET', `/api/enquiries/${lead.data.id}`, 'viewerA');
    const bodies = detail.data.activities.map((a: J) => a.body);
    expect(bodies).toEqual(expect.arrayContaining(['Lead created', 'Interested in evening batch', 'Moved to Contacted', `Follow-up set for ${plusDays(2)}`]));
  });

  it('validates lead input', async () => {
    expect((await call('POST', '/api/enquiries', 'staffA', { name: 'X', course: 'Y', phone: 'call me' })).status).toBe(400);
    expect((await call('POST', '/api/enquiries', 'staffA', { name: 'X', course: 'Y', source: 'Carrier pigeon' })).status).toBe(400);
    expect((await call('POST', '/api/enquiries', 'staffA', { name: 'X', course: 'Y', next_follow_up: '31-12-2026' })).status).toBe(400);
    expect((await call('POST', '/api/enquiries', 'viewerA', { name: 'X', course: 'Y' })).status).toBe(403);
  });

  it('marks a lead lost and reopens it', async () => {
    const lead = await call('POST', '/api/enquiries', 'staffA', { name: `Lost ${tag}`, course: 'Data Analytics', next_follow_up: plusDays(1) });
    const lost = await call('POST', `/api/enquiries/${lead.data.id}/lost`, 'staffA', { reason: 'Fees too high' });
    expect(lost.data).toMatchObject({ lost_reason: 'Fees too high', next_follow_up: null });
    expect((await call('GET', '/api/enquiries?view=lost', 'staffA')).data.rows.map((r: J) => r.id)).toContain(lead.data.id);
    expect((await call('POST', `/api/enquiries/${lead.data.id}/convert`, 'staffA', {})).status).toBe(400);
    const reopened = await call('POST', `/api/enquiries/${lead.data.id}/reopen`, 'staffA');
    expect(reopened.data.lost_at).toBeNull();
  });

  it("hides A's leads from B", async () => {
    const lead = await call('POST', '/api/enquiries', 'staffA', { name: `Hidden ${tag}`, course: 'X' });
    for (const [m, p, b] of [
      ['GET', `/api/enquiries/${lead.data.id}`, undefined],
      ['PATCH', `/api/enquiries/${lead.data.id}`, { name: 'hijack' }],
      ['POST', `/api/enquiries/${lead.data.id}/activities`, { body: 'hijack' }],
      ['POST', `/api/enquiries/${lead.data.id}/lost`, { reason: 'hijack' }],
      ['POST', `/api/enquiries/${lead.data.id}/convert`, {}],
      ['DELETE', `/api/enquiries/${lead.data.id}`, undefined],
    ] as const) {
      expect((await call(m, p, 'adminB', b)).status, `${m} ${p}`).toBe(404);
    }
    expect((await call('GET', `/api/enquiries?q=${encodeURIComponent(`Hidden ${tag}`)}`, 'adminB')).data.total).toBe(0);
  });
});

describe('admission, fees, payments and receipts', () => {
  let studentId = '';
  let planId = '';

  it('converts a lead into a student with a fee plan in one step', async () => {
    const lead = await call('POST', '/api/enquiries', 'staffA', { name: `Isha ${tag}`, course: 'Cyber Security', phone: '9123456789' });
    const conv = await call('POST', `/api/enquiries/${lead.data.id}/convert`, 'staffA', {
      guardian_name: 'Mr Joshi', guardian_phone: '9876500000',
      fee_plan: {
        title: 'Cyber Security 2027', total_paise: 3_000_000, discount_paise: 300_000,
        installments: [
          { due_date: plusDays(-10), amount_paise: 1_000_000 },
          { due_date: plusDays(20), amount_paise: 1_000_000 },
          { due_date: plusDays(50), amount_paise: 700_000 },
        ],
      },
    });
    expect(conv.status).toBe(201);
    expect(conv.data).toMatchObject({ name: `Isha ${tag}`, course: 'Cyber Security', phone: '9123456789', status: 'Active', balance_paise: 2_700_000 });
    studentId = conv.data.id;

    const lead2 = await call('GET', `/api/enquiries/${lead.data.id}`, 'staffA');
    expect(lead2.data).toMatchObject({ stage: 3, student_id: studentId });
    expect((await call('POST', `/api/enquiries/${lead.data.id}/convert`, 'staffA', {})).status).toBe(400); // only once

    const profile = await call('GET', `/api/students/${studentId}`, 'viewerA');
    expect(profile.data.lead).toMatchObject({ id: lead.data.id });
    const plan = profile.data.fee_plans[0];
    planId = plan.id;
    expect(plan).toMatchObject({ net_paise: 2_700_000, paid_paise: 0, balance_paise: 2_700_000, due_now_paise: 1_000_000, overdue_days: 10 });
    expect(plan.installments.map((i: J) => i.status)).toEqual(['Overdue', 'Upcoming', 'Upcoming']);

    const dues = await call('GET', '/api/fees/dues?filter=overdue', 'viewerA');
    expect(dues.data.rows.find((r: J) => r.id === planId)).toMatchObject({ student: { name: `Isha ${tag}` } });
  });

  it('rejects a fee plan whose instalments do not add up', async () => {
    const r = await call('POST', '/api/fee-plans', 'staffA', {
      student_id: studentId, title: 'Bad', total_paise: 100_000, installments: [{ due_date: plusDays(1), amount_paise: 50_000 }],
    });
    expect(r.status).toBe(400);
    expect(r.data.error).toContain('add up');
  });

  it('records payments with sequential receipt numbers, applies them to instalments, and blocks overpayment', async () => {
    const p1 = await call('POST', '/api/fee-payments', 'staffA', { student_id: studentId, fee_plan_id: planId, amount_paise: 1_000_000, mode: 'UPI', reference: 'UTR123' });
    expect(p1.status).toBe(201);
    const p2 = await call('POST', '/api/fee-payments', 'staffA', { student_id: studentId, fee_plan_id: planId, amount_paise: 500_000, mode: 'Cash' });
    expect(p2.data.receipt_no).toBe(p1.data.receipt_no + 1);
    expect(p1.data).toMatchObject({ student_name: `Isha ${tag}`, fee_title: 'Cyber Security 2027', mode: 'UPI', reference: 'UTR123', paid_on: todayIst() });

    const plan = (await call('GET', `/api/students/${studentId}`, 'staffA')).data.fee_plans[0];
    expect(plan).toMatchObject({ paid_paise: 1_500_000, balance_paise: 1_200_000, due_now_paise: 0, overdue_days: 0 });
    expect(plan.installments.map((i: J) => i.status)).toEqual(['Paid', 'Part paid', 'Upcoming']);

    const over = await call('POST', '/api/fee-payments', 'staffA', { student_id: studentId, fee_plan_id: planId, amount_paise: 1_200_001 });
    expect(over.status).toBe(400);
    expect((await call('POST', '/api/fee-payments', 'staffA', { student_id: studentId, amount_paise: 100, paid_on: plusDays(1) })).status).toBe(400);
    expect((await call('POST', '/api/fee-payments', 'viewerA', { student_id: studentId, amount_paise: 100 })).status).toBe(403);

    const receipt = await call('GET', `/api/fee-payments/${p1.data.id}`, 'viewerA');
    expect(receipt.data).toMatchObject({ payment: { receipt_no: p1.data.receipt_no, amount_paise: 1_000_000 }, plan: { balance_paise: 1_200_000 } });
    expect(typeof receipt.data.institute_name).toBe('string');
  });

  it('voids a payment (ADMIN only), which restores the balance', async () => {
    const pay = await call('POST', '/api/fee-payments', 'staffA', { student_id: studentId, fee_plan_id: planId, amount_paise: 200_000, mode: 'Card' });
    expect((await call('POST', `/api/fee-payments/${pay.data.id}/void`, 'staffA', { reason: 'typo' })).status).toBe(403);
    const v = await call('POST', `/api/fee-payments/${pay.data.id}/void`, 'adminA', { reason: 'Entered twice' });
    expect(v.status).toBe(200);
    expect(v.data.void_reason).toBe('Entered twice');
    expect((await call('POST', `/api/fee-payments/${pay.data.id}/void`, 'adminA', { reason: 'again' })).status).toBe(400);
    expect((await call('GET', `/api/students/${studentId}`, 'staffA')).data.fee_plans[0].balance_paise).toBe(1_200_000);
  });

  it('lists payments with a total that leaves out voided ones', async () => {
    const list = await call('GET', `/api/fee-payments?student_id=${studentId}`, 'viewerA');
    expect(list.data.count).toBe(2);
    expect(list.data.total_paise).toBe(1_500_000);
    expect(list.data.rows).toHaveLength(3);
  });

  it('will not delete a student or fee plan that has payments', async () => {
    expect((await call('DELETE', `/api/students/${studentId}`, 'adminA')).status).toBe(400);
    expect((await call('DELETE', `/api/fee-plans/${planId}`, 'adminA')).status).toBe(400);
  });

  it("keeps A's fees away from B", async () => {
    expect((await call('GET', `/api/students/${studentId}`, 'adminB')).status).toBe(404);
    expect((await call('POST', '/api/fee-payments', 'adminB', { student_id: studentId, amount_paise: 100 })).status).toBe(400);
    expect((await call('POST', '/api/fee-plans', 'adminB', { student_id: studentId, title: 'x', total_paise: 100 })).status).toBe(400);
    const bPayments = await call('GET', '/api/fee-payments', 'adminB');
    expect(bPayments.data.rows.map((p: J) => p.student_id)).not.toContain(studentId);
    const bDues = await call('GET', '/api/fees/dues', 'adminB');
    expect(bDues.data.rows.map((p: J) => p.id)).not.toContain(planId);
  });

  it('shows real collections and dues on the dashboard', async () => {
    const d = await call('GET', '/api/dashboard', 'viewerA');
    expect(d.status).toBe(200);
    expect(d.data.collected_today_paise).toBeGreaterThanOrEqual(1_500_000);
    expect(d.data.outstanding_paise).toBeGreaterThanOrEqual(1_200_000);
    expect(d.data).toMatchObject({
      open_leads: expect.any(Number), follow_ups_due: expect.any(Number), fees_collected: expect.any(Number),
      leads_by_source: expect.any(Array), follow_ups: expect.any(Array), recent_payments: expect.any(Array),
    });
    const dB = await call('GET', '/api/dashboard', 'adminB');
    expect(dB.data.recent_payments.map((p: J) => p.student_name)).not.toContain(`Isha ${tag}`);
  });

  it('names only the signed-in institute', async () => {
    const a = await call('GET', '/api/institute', 'viewerA');
    const b = await call('GET', '/api/institute', 'adminB');
    expect(a.status).toBe(200);
    expect(typeof a.data.name).toBe('string');
    expect(a.data.id).not.toBe(b.data.id);
    expect(a.data.name).not.toBe(b.data.name);
  });
});

describe('students', () => {
  it('edits a profile and searches by phone', async () => {
    const s = await call('POST', '/api/students', 'staffA', { name: `Edit Me ${tag}`, phone: uniquePhone });
    const e = await call('PATCH', `/api/students/${s.data.id}`, 'staffA', { status: 'Active', email: 'Kid@Example.com', date_of_birth: '2008-05-01' });
    expect(e.data).toMatchObject({ status: 'Active', email: 'kid@example.com', date_of_birth: '2008-05-01', phone: uniquePhone });
    expect((await call('PATCH', `/api/students/${s.data.id}`, 'staffA', { status: 'Graduated?' })).status).toBe(400);
    const found = await call('GET', `/api/students?search=${uniquePhone}`, 'viewerA');
    expect(found.data.rows.map((r: J) => r.id)).toEqual([s.data.id]);
    expect((await call('PATCH', `/api/students/${s.data.id}`, 'adminB', { name: 'hijack' })).status).toBe(404);
  });
});

describe('summarisePlan', () => {
  const plan = { id: 'p', student_id: 's', title: 't', total_paise: 1000, discount_paise: 0, created_at: '2026-01-01', paid_paise: 0 };
  const inst = (due: string, amt: number) => ({ id: due, fee_plan_id: 'p', due_date: due, amount_paise: amt });

  it('treats a plan without instalments as due in full', () => {
    expect(summarisePlan(plan, [], '2026-02-01')).toMatchObject({ due_now_paise: 1000, balance_paise: 1000, next_due_date: '2026-01-01' });
  });

  it('applies payments oldest instalment first', () => {
    const s = summarisePlan({ ...plan, paid_paise: 600 }, [inst('2026-03-01', 500), inst('2026-01-01', 500)], '2026-02-01');
    expect(s.installments.map((i) => [i.due_date, i.paid_paise, i.status])).toEqual([
      ['2026-01-01', 500, 'Paid'], ['2026-03-01', 100, 'Part paid'],
    ]);
    expect(s).toMatchObject({ due_now_paise: 0, balance_paise: 400, next_due_date: '2026-03-01', overdue_days: 0 });
  });

  it('counts overdue days from the oldest unpaid instalment', () => {
    const s = summarisePlan(plan, [inst('2026-01-10', 400), inst('2026-02-01', 600)], '2026-02-01');
    expect(s).toMatchObject({ due_now_paise: 1000, overdue_days: 22 });
    expect(s.installments.map((i) => i.status)).toEqual(['Overdue', 'Due']);
  });

  it('reports nothing due once fully paid', () => {
    expect(summarisePlan({ ...plan, paid_paise: 1000 }, [inst('2026-01-01', 1000)], '2026-02-01')).toMatchObject({
      balance_paise: 0, due_now_paise: 0, next_due_date: null,
    });
  });
});

describe('website enquiries become leads', () => {
  it('adds a website form enquiry to the configured institute as a Website lead due today', async () => {
    const old = process.env.WEBSITE_LEADS_INSTITUTE_ID;
    process.env.WEBSITE_LEADS_INSTITUTE_ID = A;
    try {
      const name = `Web Visitor ${tag}`;
      const res = await fetch(`${base}/api/website/enquiries`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-forwarded-for': '198.51.100.201' },
        body: JSON.stringify({ kind: 'free_trial', name, mobile: '98765 11111', business: 'Glow Salon', industry: 'Salon & spa', page: '/' }),
      });
      expect(res.status).toBe(201);
      let lead: J;
      for (let i = 0; i < 20 && !lead; i++) {
        lead = (await call('GET', `/api/enquiries?q=${encodeURIComponent(name)}`, 'viewerA')).data.rows[0];
        if (!lead) await new Promise((r) => setTimeout(r, 50));
      }
      expect(lead).toMatchObject({ name, course: 'Salon & spa', phone: '+919876511111', source: 'Website', next_follow_up: todayIst() });
      expect(lead.notes).toContain('Business: Glow Salon');
      expect((await call('GET', `/api/enquiries?q=${encodeURIComponent(name)}`, 'adminB')).data.total).toBe(0);
    } finally {
      if (old === undefined) delete process.env.WEBSITE_LEADS_INSTITUTE_ID;
      else process.env.WEBSITE_LEADS_INSTITUTE_ID = old;
    }
  });
});
