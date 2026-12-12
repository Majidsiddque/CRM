/**
 * Attendance (machines, PINs, daily register, manual marks), team management
 * (members, roles, deactivation, invitations) and tasks, with institute
 * separation for every route. Needs the test database (migrations incl. 017).
 */
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { attendanceSummary, effectiveStatus } from '../src/crm/attendance.js';
import { todayIst } from '../src/crm/http.js';
import { createAuthenticatedTestUser, getTestAuthDatabaseUrl } from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const pool = new pg.Pool({ connectionString: getTestDatabaseUrl() });
const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });

let server: Server;
let base = '';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
const users: Record<string, J> = {};
const tag = randomUUID().slice(0, 8);
const serial = `TEST${tag}`.toUpperCase();

beforeAll(async () => {
  users.adminA = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
  users.admin2A = await createAuthenticatedTestUser(authPool, A, 'ADMIN');
  users.staffA = await createAuthenticatedTestUser(authPool, A, 'STAFF');
  users.viewerA = await createAuthenticatedTestUser(authPool, A, 'VIEWER');
  users.adminB = await createAuthenticatedTestUser(authPool, B, 'ADMIN');
  server = createApp(pool, { authPool }).listen(0, '127.0.0.1');
  await new Promise<void>((r) => server.once('listening', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((r) => server.close(r));
  await pool.end();
  await authPool.end();
});

async function call(method: string, path: string, who: string, payload?: unknown): Promise<{ status: number; data: J }> {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', Authorization: `Bearer ${users[who].accessToken}` },
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
  const t = await res.text();
  return { status: res.status, data: t ? JSON.parse(t) : null };
}

/** Stores one machine punch at hh:mm IST today, the way the machine route would. */
async function punch(deviceSerial: string, pin: string, hhmm: string) {
  const local = `${todayIst()} ${hhmm}:00`;
  const raw = await pool.query(
    `insert into raw_punches (device_serial, method, url, headers, body) values ($1, 'POST', '/iclock/cdata', '{}', $2) returning id`,
    [deviceSerial, Buffer.from(`${pin}\t${local}\t0\t1`)],
  );
  await pool.query(
    `insert into punches (raw_punch_id, device_serial, employee_pin, device_time, received_at, batch_size,
                          device_time_utc, lag_seconds, corrected_time, clock_flag)
     values ($1, $2, $3, $4::timestamp, now(), 1, ($4::timestamp at time zone 'Asia/Kolkata'), 0,
             ($4::timestamp at time zone 'Asia/Kolkata'), 'ok')`,
    [raw.rows[0].id, deviceSerial, pin, local],
  );
}

describe('attendance', () => {
  it('works out a day status and a summary', () => {
    expect(effectiveStatus(null, 0)).toBeNull();
    expect(effectiveStatus(null, 2)).toBe('Present');
    expect(effectiveStatus('Absent', 2)).toBe('Absent');
    expect(attendanceSummary([{ status: 'Present' }, { status: 'Late' }, { status: 'Absent' }, { status: 'Leave' }, { status: null }]))
      .toMatchObject({ present: 1, late: 1, absent: 1, leave: 1, recorded: 4, percent: 67 });
  });

  it('links a machine once, admin only', async () => {
    expect((await call('POST', '/api/attendance/devices', 'staffA', { serial })).status).toBe(403);
    const d = await call('POST', '/api/attendance/devices', 'adminA', { serial, name: 'Front desk' });
    expect(d.status).toBe(201);
    const again = await call('POST', '/api/attendance/devices', 'adminB', { serial });
    expect(again.status).toBe(400);
    expect(again.data.error).toMatch(/already linked/);
    expect((await call('POST', '/api/attendance/devices', 'adminA', { serial: 'bad serial!' })).status).toBe(400);
    expect((await call('GET', '/api/attendance/devices', 'viewerA')).data.map((x: J) => x.serial)).toContain(serial);
    expect((await call('GET', '/api/attendance/devices', 'adminB')).data.map((x: J) => x.serial)).not.toContain(serial);
    expect((await call('DELETE', `/api/attendance/devices/${d.data.id}`, 'adminB')).status).toBe(404);
  });

  it('builds the daily register from punches and manual marks', async () => {
    const pin1 = `7${tag.replace(/\D/g, '').slice(0, 4)}1`;
    const pin2 = `7${tag.replace(/\D/g, '').slice(0, 4)}2`;
    const s1 = await call('POST', '/api/students', 'staffA', { name: `Punch One ${tag}`, status: 'Active', attendance_pin: pin1 });
    const s2 = await call('POST', '/api/students', 'staffA', { name: `Mark Two ${tag}`, status: 'Active', attendance_pin: pin2 });
    expect(s1.status).toBe(201);
    expect(s1.data.attendance_pin).toBe(pin1);
    const dup = await call('POST', '/api/students', 'staffA', { name: 'Dup pin', attendance_pin: pin1 });
    expect(dup.status).toBe(400);
    expect(dup.data.error).toMatch(/PIN is already used/);
    expect((await call('POST', '/api/students', 'staffA', { name: 'Bad pin', attendance_pin: '12 34' })).status).toBe(400);

    await punch(serial, pin1, '09:05');
    await punch(serial, pin1, '13:40');
    await punch(serial, `99${tag.slice(0, 3)}`, '09:10'); // an unknown PIN
    await punch('SOMEONE-ELSES-MACHINE', pin2, '09:00'); // not linked: must be ignored

    const day = await call('GET', '/api/attendance', 'viewerA');
    expect(day.status).toBe(200);
    const one = day.data.rows.find((r: J) => r.id === s1.data.id);
    const two = day.data.rows.find((r: J) => r.id === s2.data.id);
    expect(one).toMatchObject({ status: 'Present', punches: 2, first_in: '09:05', last_out: '13:40', mark: null });
    expect(two).toMatchObject({ status: null, punches: 0 });
    expect(day.data.unknown_pins.map((p: J) => p.pin)).toContain(`99${tag.slice(0, 3)}`);

    // Manual marks: viewer cannot, staff can; a mark wins over punches; null clears.
    const marks = { date: todayIst(), marks: [{ student_id: s2.data.id, status: 'Late', note: 'Bus' }, { student_id: s1.data.id, status: 'Absent' }] };
    expect((await call('PUT', '/api/attendance', 'viewerA', marks)).status).toBe(403);
    expect((await call('PUT', '/api/attendance', 'staffA', marks)).status).toBe(200);
    let after = (await call('GET', '/api/attendance', 'staffA')).data.rows;
    expect(after.find((r: J) => r.id === s1.data.id).status).toBe('Absent');
    expect(after.find((r: J) => r.id === s2.data.id)).toMatchObject({ status: 'Late', note: 'Bus' });
    await call('PUT', '/api/attendance', 'staffA', { date: todayIst(), marks: [{ student_id: s1.data.id, status: null }] });
    after = (await call('GET', '/api/attendance', 'staffA')).data.rows;
    expect(after.find((r: J) => r.id === s1.data.id).status).toBe('Present');

    // Profile history.
    const hist = await call('GET', `/api/attendance/students/${s2.data.id}?days=7`, 'viewerA');
    expect(hist.data.days).toHaveLength(7);
    expect(hist.data.days[0]).toMatchObject({ date: todayIst(), status: 'Late' });
    expect(hist.data.summary).toMatchObject({ late: 1, percent: 100 });

    // Other institute: sees none of it and cannot mark A's students.
    const dayB = await call('GET', '/api/attendance', 'adminB');
    expect(dayB.data.rows.map((r: J) => r.id)).not.toContain(s1.data.id);
    expect(dayB.data.unknown_pins.map((p: J) => p.pin)).not.toContain(`99${tag.slice(0, 3)}`);
    expect((await call('PUT', '/api/attendance', 'adminB', { date: todayIst(), marks: [{ student_id: s1.data.id, status: 'Present' }] })).status).toBe(400);
    expect((await call('GET', `/api/attendance/students/${s1.data.id}`, 'adminB')).status).toBe(404);
  });

  it('refuses future dates and bad input', async () => {
    expect((await call('GET', '/api/attendance?date=2999-01-01', 'staffA')).status).toBe(400);
    expect((await call('PUT', '/api/attendance', 'staffA', { marks: [] })).status).toBe(400);
    expect((await call('PUT', '/api/attendance', 'staffA', { marks: [{ student_id: randomUUID(), status: 'Sick' }] })).status).toBe(400);
  });
});

describe('team', () => {
  it('lists only this institute\'s members', async () => {
    const t = await call('GET', '/api/team', 'staffA');
    expect(t.status).toBe(200);
    const emails = t.data.members.map((m: J) => m.email);
    expect(emails).toContain(users.adminA.email);
    expect(emails).not.toContain(users.adminB.email);
    expect(t.data.invitations).toEqual([]); // not an admin
    expect(t.data.members.find((m: J) => m.email === users.staffA.email).is_me).toBe(true);
  });

  it('changes roles and deactivates, with guard rails', async () => {
    const team = (await call('GET', '/api/team', 'adminA')).data.members;
    const viewer = team.find((m: J) => m.email === users.viewerA.email);
    const me = team.find((m: J) => m.email === users.adminA.email);

    expect((await call('PATCH', `/api/team/members/${viewer.membership_id}`, 'staffA', { role: 'ADMIN' })).status).toBe(403);
    const self = await call('PATCH', `/api/team/members/${me.membership_id}`, 'adminA', { role: 'VIEWER' });
    expect(self.status).toBe(400);
    expect(self.data.error).toMatch(/own access/);
    expect((await call('PATCH', `/api/team/members/${viewer.membership_id}`, 'adminB', { role: 'ADMIN' })).status).toBe(404);
    expect((await call('PATCH', `/api/team/members/${viewer.membership_id}`, 'adminA', { role: 'OWNER' })).status).toBe(400);

    const up = await call('PATCH', `/api/team/members/${viewer.membership_id}`, 'adminA', { role: 'STAFF' });
    expect(up.data).toMatchObject({ role: 'STAFF', is_active: true });
    // The new role applies on the very next request.
    expect((await call('POST', '/api/tasks', 'viewerA', { title: `Now staff ${tag}` })).status).toBe(201);

    // Deactivating revokes their session at once.
    const off = await call('PATCH', `/api/team/members/${viewer.membership_id}`, 'adminA', { is_active: false });
    expect(off.data.is_active).toBe(false);
    expect((await call('GET', '/api/dashboard', 'viewerA')).status).toBe(401);
  });

  it('lists and cancels invitations, admin only', async () => {
    const email = `invitee.${tag}@crm.local`;
    const inv = await call('POST', '/api/auth/invitations', 'admin2A', { email, role: 'STAFF' });
    expect(inv.status).toBe(201);
    const listed = (await call('GET', '/api/team', 'adminA')).data.invitations;
    const row = listed.find((i: J) => i.email === email);
    expect(row).toMatchObject({ role: 'STAFF' });
    expect(row.token_hash).toBeUndefined();
    expect((await call('GET', '/api/team', 'adminB')).data.invitations.map((i: J) => i.email)).not.toContain(email);
    expect((await call('DELETE', `/api/team/invitations/${row.id}`, 'adminB')).status).toBe(404);
    expect((await call('DELETE', `/api/team/invitations/${row.id}`, 'staffA')).status).toBe(403);
    expect((await call('DELETE', `/api/team/invitations/${row.id}`, 'adminA')).status).toBe(204);
    expect((await call('GET', '/api/team', 'adminA')).data.invitations.map((i: J) => i.email)).not.toContain(email);
  });
});

describe('tasks', () => {
  it('creates, assigns, completes and filters tasks', async () => {
    const lead = await call('POST', '/api/enquiries', 'staffA', { name: `Task Lead ${tag}`, course: 'Any' });
    const today = todayIst();
    const t = await call('POST', '/api/tasks', 'staffA', {
      title: `Call back ${tag}`, due_date: today, priority: 'High', assigned_to: users.adminA.userId, lead_id: lead.data.id,
    });
    expect(t.status).toBe(201);
    expect(t.data).toMatchObject({ title: `Call back ${tag}`, priority: 'High', assigned_to_name: expect.stringMatching(/^Test ADMIN/), lead_name: `Task Lead ${tag}`, done_at: null });

    expect((await call('POST', '/api/tasks', 'viewerA', { title: 'x' })).status).toBe(401); // deactivated above
    expect((await call('POST', '/api/tasks', 'staffA', { title: '' })).status).toBe(400);
    expect((await call('POST', '/api/tasks', 'staffA', { title: 'x', assigned_to: users.adminB.userId })).status).toBe(400);
    expect((await call('POST', '/api/tasks', 'adminB', { title: 'x', lead_id: lead.data.id })).status).toBe(400);

    const mine = await call('GET', '/api/tasks?who=me&due=today', 'adminA');
    expect(mine.data.rows.map((r: J) => r.id)).toContain(t.data.id);
    expect((await call('GET', `/api/tasks?lead_id=${lead.data.id}`, 'staffA')).data.rows).toHaveLength(1);
    expect((await call('GET', '/api/dashboard', 'adminA')).data.my_tasks.map((r: J) => r.id)).toContain(t.data.id);

    const done = await call('PATCH', `/api/tasks/${t.data.id}`, 'adminA', { done: true });
    expect(done.data.done_at).not.toBeNull();
    expect((await call('GET', '/api/tasks', 'adminA')).data.rows.map((r: J) => r.id)).not.toContain(t.data.id);
    expect((await call('GET', '/api/tasks?view=done', 'adminA')).data.rows.map((r: J) => r.id)).toContain(t.data.id);

    // Other institute: invisible.
    expect((await call('GET', '/api/tasks?view=all', 'adminB')).data.rows.map((r: J) => r.id)).not.toContain(t.data.id);
    expect((await call('PATCH', `/api/tasks/${t.data.id}`, 'adminB', { done: false })).status).toBe(404);
    expect((await call('DELETE', `/api/tasks/${t.data.id}`, 'adminB')).status).toBe(404);

    // Only the creator or an admin may delete.
    const other = await call('POST', '/api/tasks', 'admin2A', { title: `Admin task ${tag}` });
    expect((await call('DELETE', `/api/tasks/${other.data.id}`, 'staffA')).status).toBe(403);
    expect((await call('DELETE', `/api/tasks/${t.data.id}`, 'staffA')).status).toBe(204);
  });

  it('shows attendance and tasks on the dashboard', async () => {
    const d = await call('GET', '/api/dashboard', 'staffA');
    expect(d.data.attendance_today).toMatchObject({ total: expect.any(Number), present: expect.any(Number) });
    expect(d.data.tasks).toMatchObject({ open: expect.any(Number), due: expect.any(Number), mine: expect.any(Number) });
  });
});
