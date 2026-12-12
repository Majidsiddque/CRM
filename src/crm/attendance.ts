import express from 'express';
import type { PoolClient } from 'pg';
import { requireRole } from '../auth/middleware.js';
import {
  type CrmDeps,
  badRequest,
  body,
  notFound,
  oneOf,
  optDate,
  optInt,
  optText,
  optUuid,
  route,
  text,
  todayIst,
  uuidParam,
} from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');
const ADMIN = requireRole('ADMIN');

export const ATTENDANCE_STATUSES = ['Present', 'Absent', 'Late', 'Leave'] as const;
const TZ = 'Asia/Kolkata';

/**
 * Punches for this institute: only from machines linked in attendance_devices
 * (RLS limits that table to the institute), matched to students by PIN.
 * $from / $to are IST dates; the range is [from 00:00, to+1 00:00) IST.
 */
const PUNCH_RANGE = (from: string, to: string) => `
  p.device_serial in (select d.serial from attendance_devices d)
  and p.corrected_time >= (${from}::date::timestamp at time zone '${TZ}')
  and p.corrected_time < ((${to}::date + 1)::timestamp at time zone '${TZ}')`;

/** A student's status for a day: a manual mark wins; otherwise any punch means Present. */
export function effectiveStatus(mark: string | null | undefined, punchCount: number): string | null {
  if (mark) return mark;
  return punchCount > 0 ? 'Present' : null;
}

export function attendanceSummary(days: { status: string | null }[]) {
  const s = { present: 0, late: 0, absent: 0, leave: 0, recorded: 0, percent: null as number | null };
  for (const d of days) {
    if (d.status === 'Present') s.present++;
    else if (d.status === 'Late') s.late++;
    else if (d.status === 'Absent') s.absent++;
    else if (d.status === 'Leave') s.leave++;
    else continue;
    s.recorded++;
  }
  const counted = s.present + s.late + s.absent;
  s.percent = counted ? Math.round(((s.present + s.late) / counted) * 100) : null;
  return s;
}

function dateParam(value: unknown, field: string): string {
  const d = optDate(value, field) ?? todayIst();
  if (d > todayIst()) throw badRequest(`${field} cannot be in the future`);
  return d;
}

const PIN_RE = /^[A-Za-z0-9]{1,50}$/;
export function optPin(value: unknown): string | null {
  const v = optText(value, 50, 'Attendance PIN');
  if (v && !PIN_RE.test(v)) throw badRequest('Attendance PIN must be letters and digits only');
  return v;
}

async function studentDays(c: PoolClient, studentId: string, from: string, to: string) {
  const r = await c.query(
    `with days as (select generate_series($2::date, $3::date, interval '1 day')::date as day),
     marks as (select day, status, note from attendance_marks where student_id = $1 and day between $2 and $3),
     pins as (
       select (p.corrected_time at time zone '${TZ}')::date as day, count(*)::int as n,
              to_char(min(p.corrected_time at time zone '${TZ}'), 'HH24:MI') as first_in,
              to_char(max(p.corrected_time at time zone '${TZ}'), 'HH24:MI') as last_out
         from punches p join students s on s.id = $1 and s.attendance_pin = p.employee_pin
        where ${PUNCH_RANGE('$2', '$3')}
        group by 1)
     select to_char(d.day, 'YYYY-MM-DD') as date, m.status as mark, m.note, coalesce(p.n, 0) as punches, p.first_in, p.last_out
       from days d left join marks m on m.day = d.day left join pins p on p.day = d.day
      order by d.day desc`,
    [studentId, from, to],
  );
  return r.rows.map((row) => ({ ...row, status: effectiveStatus(row.mark, row.punches) }));
}

export function attendanceRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();

  // The daily register.
  r.get('/api/attendance', authenticated, READ, route(async (req, res) => {
    const date = dateParam(req.query.date, 'Date');
    const batchId = optUuid(req.query.batch_id, 'Batch');
    const course = optText(req.query.course, 100, 'Course');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const params: unknown[] = [date];
      const where = [`(s.status = 'Active' or m.id is not null)`];
      if (batchId) { params.push(batchId); where.push(`s.batch_id = $${params.length}`); }
      if (course) { params.push(course); where.push(`s.course = $${params.length}`); }
      const rows = await c.query(
        `with pins as (
           select p.employee_pin, count(*)::int as n,
                  to_char(min(p.corrected_time at time zone '${TZ}'), 'HH24:MI') as first_in,
                  to_char(max(p.corrected_time at time zone '${TZ}'), 'HH24:MI') as last_out
             from punches p where ${PUNCH_RANGE('$1', '$1')} group by p.employee_pin)
         select s.id, s.name, s.course, s.phone, s.attendance_pin, b.name as batch_name,
                m.status as mark, m.note, m.marked_by_name, coalesce(pins.n, 0) as punches, pins.first_in, pins.last_out
           from students s
           left join batches b on b.id = s.batch_id
           left join attendance_marks m on m.student_id = s.id and m.day = $1
           left join pins on pins.employee_pin = s.attendance_pin
          where ${where.join(' and ')}
          order by b.name nulls last, s.name`,
        params,
      );
      const list = rows.rows.map((row) => ({ ...row, status: effectiveStatus(row.mark, row.punches) }));
      const totals = { present: 0, late: 0, absent: 0, leave: 0, unmarked: 0, total: list.length };
      for (const s of list) {
        if (s.status === 'Present') totals.present++;
        else if (s.status === 'Late') totals.late++;
        else if (s.status === 'Absent') totals.absent++;
        else if (s.status === 'Leave') totals.leave++;
        else totals.unmarked++;
      }
      // PINs that punched on our machines today but belong to no student (helps setup).
      const unknown = await c.query(
        `select p.employee_pin as pin, count(*)::int as punches,
                to_char(min(p.corrected_time at time zone '${TZ}'), 'HH24:MI') as first_in
           from punches p
          where ${PUNCH_RANGE('$1', '$1')}
            and not exists (select 1 from students s where s.attendance_pin = p.employee_pin)
          group by p.employee_pin order by p.employee_pin limit 50`,
        [date],
      );
      const devices = (await c.query('select count(*)::int as n from attendance_devices')).rows[0].n as number;
      return { date, rows: list, totals, unknown_pins: unknown.rows, devices };
    });
    res.json(out);
  }));

  // Save manual marks for one day. status null clears the mark (punches then decide).
  r.put('/api/attendance', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    const date = dateParam(b.date, 'Date');
    if (!Array.isArray(b.marks) || b.marks.length === 0 || b.marks.length > 500) throw badRequest('Send between 1 and 500 marks');
    const marks = b.marks.map((m: unknown) => {
      const x = (m && typeof m === 'object' ? m : {}) as Record<string, unknown>;
      const id = optUuid(x.student_id, 'Student');
      if (!id) throw badRequest('Student is required');
      return {
        id,
        status: x.status === null || x.status === '' ? null : oneOf(x.status, ATTENDANCE_STATUSES, 'Status'),
        note: optText(x.note, 300, 'Note'),
      };
    });
    const ids = [...new Set(marks.map((m) => m.id))];
    if (ids.length !== marks.length) throw badRequest('Each student can be marked once');
    const saved = await asInstitute(req.auth.instituteId, async (c) => {
      // Foreign keys ignore RLS, so check every student belongs to this institute.
      const seen = await c.query('select count(*)::int as n from students where id = any($1::uuid[])', [ids]);
      if (seen.rows[0].n !== ids.length) throw badRequest('Student not found');
      for (const m of marks) {
        if (m.status === null) {
          await c.query('delete from attendance_marks where student_id = $1 and day = $2', [m.id, date]);
        } else {
          await c.query(
            `insert into attendance_marks (institute_id, student_id, day, status, note, marked_by, marked_by_name)
             values ($1, $2, $3, $4, $5, $6, $7)
             on conflict (institute_id, student_id, day)
             do update set status = excluded.status, note = excluded.note, marked_by = excluded.marked_by,
                           marked_by_name = excluded.marked_by_name, updated_at = now()`,
            [req.auth.instituteId, m.id, date, m.status, m.note, req.auth.userId, req.auth.fullName || req.auth.email],
          );
        }
      }
      await c.query('commit');
      return marks.length;
    });
    res.json({ date, saved });
  }));

  // One student's attendance over the last N days.
  r.get('/api/attendance/students/:id', authenticated, READ, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Student');
    const days = optInt(req.query.days, 'Days', 1, 366) ?? 30;
    const to = todayIst();
    const fromD = new Date(`${to}T00:00:00Z`);
    fromD.setUTCDate(fromD.getUTCDate() - (days - 1));
    const from = fromD.toISOString().slice(0, 10);
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const s = await c.query('select id, attendance_pin from students where id = $1', [id]);
      if (!s.rowCount) throw notFound('Student');
      const list = await studentDays(c, id, from, to);
      return { from, to, pin: s.rows[0].attendance_pin, days: list, summary: attendanceSummary(list) };
    });
    res.json(out);
  }));

  // Machines.
  r.get('/api/attendance/devices', authenticated, READ, route(async (req, res) => {
    const today = todayIst();
    const rows = await asInstitute(req.auth.instituteId, async (c) => (await c.query(
      `select d.id, d.serial, d.name, d.created_at,
              (select max(p.received_at) from punches p where p.device_serial = d.serial) as last_punch_at,
              (select count(*)::int from punches p where p.device_serial = d.serial
                 and p.corrected_time >= ($1::date::timestamp at time zone '${TZ}')
                 and p.corrected_time < (($1::date + 1)::timestamp at time zone '${TZ}')) as punches_today
         from attendance_devices d order by d.name`,
      [today],
    )).rows);
    res.json(rows);
  }));

  r.post('/api/attendance/devices', authenticated, ADMIN, route(async (req, res) => {
    const b = body(req);
    const serial = text(b.serial, 100, 'Serial number');
    if (!/^[A-Za-z0-9._-]{3,100}$/.test(serial)) throw badRequest('Serial number must be 3-100 letters, digits, dots or dashes');
    const name = optText(b.name, 100, 'Name') ?? 'Attendance machine';
    const row = await asInstitute(req.auth.instituteId, async (c) => {
      const ins = await c.query(
        'insert into attendance_devices (institute_id, serial, name) values ($1, $2, $3) returning id, serial, name, created_at',
        [req.auth.instituteId, serial, name],
      );
      await c.query('commit');
      return ins.rows[0];
    });
    res.status(201).json(row);
  }));

  r.delete('/api/attendance/devices/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Machine');
    await asInstitute(req.auth.instituteId, async (c) => {
      const d = await c.query('delete from attendance_devices where id = $1', [id]);
      if (!d.rowCount) throw notFound('Machine');
      await c.query('commit');
    });
    res.status(204).end();
  }));

  return r;
}
