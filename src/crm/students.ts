import express from 'express';
import type { PoolClient } from 'pg';
import { requireRole } from '../auth/middleware.js';
import { optPin } from './attendance.js';
import { createFeePlan, loadPlans } from './fees.js';
import {
  type Body,
  type CrmDeps,
  badRequest,
  body,
  has,
  notFound,
  oneOf,
  optDate,
  optEmail,
  optInt,
  optPhone,
  optText,
  optUuid,
  route,
  text,
  uuidParam,
} from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');
const ADMIN = requireRole('ADMIN');

export const STUDENT_STATUSES = ['Active', 'Pending', 'Inactive', 'Completed'] as const;

const BALANCE = `greatest(0,
  coalesce((select sum(p.total_paise - p.discount_paise) from fee_plans p where p.student_id = s.id), 0)
  - coalesce((select sum(f.amount_paise) from fee_payments f join fee_plans p on p.id = f.fee_plan_id
              where p.student_id = s.id and f.voided_at is null), 0))::float8`;

const STUDENT_COLUMNS = `s.id, s.name, s.city, s.course, s.status, to_char(s.joined, 'YYYY-MM-DD') as joined, s.phone, s.email,
  s.guardian_name, s.guardian_phone, s.address, to_char(s.date_of_birth, 'YYYY-MM-DD') as date_of_birth,
  s.batch_id, b.name as batch_name, b.timing as batch_timing, s.notes, s.attendance_pin, ${BALANCE} as balance_paise`;
const STUDENT_FROM = 'students s left join batches b on b.id = s.batch_id';

/** Fields shared by create and edit. Only keys present in the body are returned. */
function studentFields(b: Body) {
  const out: Record<string, unknown> = {};
  if (has(b, 'name')) out.name = text(b.name, 100, 'Name');
  if (has(b, 'city')) out.city = optText(b.city, 100, 'City');
  if (has(b, 'course')) out.course = optText(b.course, 100, 'Course');
  if (has(b, 'status')) out.status = oneOf(b.status, STUDENT_STATUSES, 'Status', 'Pending');
  if (has(b, 'phone')) out.phone = optPhone(b.phone, 'Phone');
  if (has(b, 'email')) out.email = optEmail(b.email, 'Email');
  if (has(b, 'guardian_name')) out.guardian_name = optText(b.guardian_name, 100, 'Parent / guardian name');
  if (has(b, 'guardian_phone')) out.guardian_phone = optPhone(b.guardian_phone, 'Parent / guardian phone');
  if (has(b, 'address')) out.address = optText(b.address, 500, 'Address');
  if (has(b, 'date_of_birth')) out.date_of_birth = optDate(b.date_of_birth, 'Date of birth');
  if (has(b, 'joined')) out.joined = optDate(b.joined, 'Joining date');
  if (has(b, 'notes')) out.notes = optText(b.notes, 2000, 'Notes');
  if (has(b, 'batch_id')) out.batch_id = optUuid(b.batch_id, 'Batch');
  if (has(b, 'attendance_pin')) out.attendance_pin = optPin(b.attendance_pin);
  return out;
}

/** The batch must belong to this institute; when it does, its course becomes the student's course. */
async function applyBatch(c: PoolClient, f: Record<string, unknown>) {
  if (!f.batch_id) return;
  const batch = await c.query('select c.name as course from batches b join courses c on c.id = b.course_id where b.id = $1', [f.batch_id]);
  if (!batch.rowCount) throw badRequest('Batch not found');
  f.course = batch.rows[0].course;
}

/** Creates a student (and optionally their fee plan) inside an open institute transaction. */
export async function createStudent(c: PoolClient, instituteId: string, userId: string, b: Body): Promise<string> {
  const f = studentFields({ status: 'Pending', ...b, name: b.name });
  await applyBatch(c, f);
  if (!f.joined) delete f.joined; // column default: today
  const cols = Object.keys(f);
  const ins = await c.query(
    `insert into students (institute_id, ${cols.join(', ')}) values ($1, ${cols.map((_, i) => `$${i + 2}`).join(', ')}) returning id`,
    [instituteId, ...cols.map((k) => f[k])],
  );
  const id = ins.rows[0].id as string;
  if (b.fee_plan && typeof b.fee_plan === 'object') await createFeePlan(c, instituteId, userId, id, b.fee_plan as Body);
  return id;
}

export async function getStudent(c: PoolClient, id: string) {
  const s = await c.query(`select ${STUDENT_COLUMNS} from ${STUDENT_FROM} where s.id = $1`, [id]);
  return s.rows[0] ?? null;
}

export function studentRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();

  r.get('/api/students', authenticated, READ, route(async (req, res) => {
    const q = req.query;
    const search = String(q.search ?? q.q ?? '').trim().toLowerCase().slice(0, 100);
    const status = q.status ? oneOf(q.status, STUDENT_STATUSES, 'Status') : null;
    const course = optText(q.course, 100, 'Course');
    const batchId = optUuid(q.batch_id, 'Batch');
    const dues = q.dues === '1';
    const sortMap: Record<string, string> = {
      name: 's.name', city: 's.city', course: 's.course', status: 's.status', joined: 's.joined', balance: 'balance_paise',
    };
    const sortField = sortMap[String(q.sortBy ?? 'joined')] ?? 's.joined';
    const sortDir = q.sortOrder === 'asc' ? 'asc' : 'desc';
    const page = Math.max(0, optInt(q.page, 'Page', 0, 100_000) ?? 0);
    const pageSize = Math.min(100, Math.max(1, optInt(q.pageSize, 'Page size', 1, 1000) ?? 8));

    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (search) {
        params.push(`%${search}%`);
        where.push(`(lower(s.name) like $${params.length} or lower(coalesce(s.city, '')) like $${params.length}
          or lower(coalesce(s.course, '')) like $${params.length} or coalesce(s.phone, '') like $${params.length}
          or lower(coalesce(s.email, '')) like $${params.length})`);
      }
      if (status) { params.push(status); where.push(`s.status = $${params.length}`); }
      if (course) { params.push(course); where.push(`s.course = $${params.length}`); }
      if (batchId) { params.push(batchId); where.push(`s.batch_id = $${params.length}`); }
      if (dues) where.push(`${BALANCE} > 0`);
      const w = where.length ? `where ${where.join(' and ')}` : '';
      const total = (await c.query(`select count(*)::int as n from students s ${w}`, params)).rows[0].n as number;
      params.push(pageSize, page * pageSize);
      const rows = await c.query(
        `select ${STUDENT_COLUMNS} from ${STUDENT_FROM} ${w}
         order by ${sortField} ${sortDir} nulls last, s.id limit $${params.length - 1} offset $${params.length}`,
        params,
      );
      return { total, rows: rows.rows, page, pageSize };
    });
    res.json(out);
  }));

  r.get('/api/students/:id', authenticated, READ, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Student');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const student = await getStudent(c, id);
      if (!student) throw notFound('Student');
      const plans = await loadPlans(c, id);
      const payments = await c.query(
        `select f.id, f.receipt_no, f.fee_plan_id, p.title as fee_title, f.amount_paise::float8 as amount_paise, f.mode, f.reference,
                to_char(f.paid_on, 'YYYY-MM-DD') as paid_on, f.received_by_name, f.voided_at, f.void_reason
           from fee_payments f left join fee_plans p on p.id = f.fee_plan_id
          where f.student_id = $1 order by f.paid_on desc, f.receipt_no desc`,
        [id],
      );
      const lead = await c.query(
        "select id, source, to_char(created_at, 'YYYY-MM-DD') as created_on from enquiries where student_id = $1 limit 1",
        [id],
      );
      return { ...student, fee_plans: plans, payments: payments.rows, lead: lead.rows[0] ?? null };
    });
    res.json(out);
  }));

  r.post('/api/students', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    if (!has(b, 'name')) throw badRequest('Name is required');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const id = await createStudent(c, req.auth.instituteId, req.auth.userId, b);
      const row = await getStudent(c, id);
      await c.query('commit');
      return row;
    });
    res.status(201).json(out);
  }));

  r.patch('/api/students/:id', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Student');
    const f = studentFields(body(req));
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      await applyBatch(c, f);
      if (has(f, 'joined') && !f.joined) delete f.joined;
      const cols = Object.keys(f);
      const sets = [...cols.map((k, i) => `${k} = $${i + 2}`), 'updated_at = now()'];
      const upd = await c.query(`update students set ${sets.join(', ')} where id = $1`, [id, ...cols.map((k) => f[k])]);
      if (!upd.rowCount) throw notFound('Student');
      const row = await getStudent(c, id);
      await c.query('commit');
      return row;
    });
    res.json(out);
  }));

  r.delete('/api/students/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Student');
    await asInstitute(req.auth.instituteId, async (c) => {
      const money = await c.query('select 1 from fee_plans where student_id = $1 union all select 1 from fee_payments where student_id = $1 limit 1', [id]);
      if (money.rowCount) throw badRequest('This student has fees or payments on record. Mark them Inactive instead of deleting.');
      const del = await c.query('delete from students where id = $1', [id]);
      if (!del.rowCount) throw notFound('Student');
      await c.query('commit');
    });
    res.status(204).send();
  }));

  return r;
}
