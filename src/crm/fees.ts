import express from 'express';
import type { PoolClient } from 'pg';
import { requireRole } from '../auth/middleware.js';
import {
  type Body,
  type CrmDeps,
  badRequest,
  body,
  notFound,
  oneOf,
  optDate,
  optInt,
  optText,
  optUuid,
  paise,
  route,
  text,
  todayIst,
  uuidParam,
} from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');
const ADMIN = requireRole('ADMIN');

export const PAYMENT_MODES = ['Cash', 'UPI', 'Card', 'Bank transfer', 'Cheque', 'Online'] as const;

export interface InstallmentRow { id: string; fee_plan_id: string; due_date: string; amount_paise: number }
export interface PlanRow {
  id: string;
  student_id: string;
  title: string;
  total_paise: number;
  discount_paise: number;
  created_at: string;
  paid_paise: number;
}
export interface PlanSummary extends PlanRow {
  net_paise: number;
  balance_paise: number;
  /** Amount whose due date has passed (or is today) and is still unpaid. */
  due_now_paise: number;
  next_due_date: string | null;
  overdue_days: number;
  installments: (InstallmentRow & { paid_paise: number; status: 'Paid' | 'Part paid' | 'Due' | 'Overdue' | 'Upcoming' })[];
}

const dayDiff = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);

/**
 * Applies payments to instalments oldest first and works out what is due.
 * A plan with no instalments is due in full from its creation.
 */
export function summarisePlan(plan: PlanRow, installments: InstallmentRow[], today = todayIst()): PlanSummary {
  const net = Number(plan.total_paise) - Number(plan.discount_paise);
  const paid = Number(plan.paid_paise);
  const balance = Math.max(0, net - paid);
  const sorted = [...installments].sort((a, b) => a.due_date.localeCompare(b.due_date));
  let remaining = paid;
  let dueNow = 0;
  let nextDue: string | null = null;
  let oldestUnpaid: string | null = null;
  const rows = sorted.map((i) => {
    const amount = Number(i.amount_paise);
    const covered = Math.min(amount, Math.max(0, remaining));
    remaining -= covered;
    const unpaid = amount - covered;
    let status: PlanSummary['installments'][number]['status'];
    if (unpaid === 0) status = 'Paid';
    else if (i.due_date < today) status = 'Overdue';
    else if (i.due_date === today) status = 'Due';
    else status = covered > 0 ? 'Part paid' : 'Upcoming';
    if (unpaid > 0) {
      if (i.due_date <= today) dueNow += unpaid;
      if (!nextDue) nextDue = i.due_date;
      if (!oldestUnpaid && i.due_date < today) oldestUnpaid = i.due_date;
    }
    return { ...i, amount_paise: amount, paid_paise: covered, status };
  });
  if (!sorted.length && balance > 0) {
    dueNow = balance;
    nextDue = String(plan.created_at).slice(0, 10);
  }
  return {
    ...plan,
    total_paise: Number(plan.total_paise),
    discount_paise: Number(plan.discount_paise),
    paid_paise: paid,
    net_paise: net,
    balance_paise: balance,
    due_now_paise: Math.min(dueNow, balance),
    next_due_date: balance > 0 ? nextDue : null,
    overdue_days: oldestUnpaid ? dayDiff(today, oldestUnpaid) : 0,
    installments: rows,
  };
}

/** Loads fee plans (optionally for one student) with their instalments and paid totals. */
export async function loadPlans(c: PoolClient, studentId: string | null): Promise<PlanSummary[]> {
  const plans = await c.query<PlanRow>(
    `select p.id, p.student_id, p.title, p.total_paise::float8 as total_paise, p.discount_paise::float8 as discount_paise,
            p.created_at, coalesce((select sum(amount_paise) from fee_payments f
              where f.fee_plan_id = p.id and f.voided_at is null), 0)::float8 as paid_paise
       from fee_plans p where ($1::uuid is null or p.student_id = $1) order by p.created_at`,
    [studentId],
  );
  if (!plans.rowCount) return [];
  const inst = await c.query<InstallmentRow>(
    `select id, fee_plan_id, to_char(due_date, 'YYYY-MM-DD') as due_date, amount_paise::float8 as amount_paise
       from fee_installments where fee_plan_id = any($1::uuid[])`,
    [plans.rows.map((p) => p.id)],
  );
  const today = todayIst();
  return plans.rows.map((p) => summarisePlan(p, inst.rows.filter((i) => i.fee_plan_id === p.id), today));
}

/** Validates and creates a fee plan with instalments inside an open institute transaction. */
export async function createFeePlan(c: PoolClient, instituteId: string, userId: string, studentId: string, b: Body) {
  const title = text(b.title, 120, 'Fee title');
  const total = paise(b.total_paise, 'Total fee');
  const discount = optInt(b.discount_paise, 'Discount', 0, total) ?? 0;
  const net = total - discount;
  if (net <= 0) throw badRequest('The fee after discount must be more than zero');
  const raw = Array.isArray(b.installments) ? b.installments : [];
  if (raw.length > 60) throw badRequest('A fee plan can have at most 60 instalments');
  const installments = raw.map((x, i) => {
    const o = (x && typeof x === 'object' ? x : {}) as Body;
    const due = optDate(o.due_date, `Instalment ${i + 1} due date`);
    if (!due) throw badRequest(`Instalment ${i + 1} needs a due date`);
    return { due_date: due, amount_paise: paise(o.amount_paise, `Instalment ${i + 1} amount`) };
  });
  if (installments.length && installments.reduce((s, x) => s + x.amount_paise, 0) !== net) {
    throw badRequest('The instalments must add up to the fee after discount');
  }
  if (!(await c.query('select 1 from students where id = $1', [studentId])).rowCount) throw badRequest('Student not found');
  const plan = await c.query(
    `insert into fee_plans (institute_id, student_id, title, total_paise, discount_paise, created_by)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [instituteId, studentId, title, total, discount, userId],
  );
  const planId = plan.rows[0].id as string;
  for (const x of installments) {
    await c.query(
      'insert into fee_installments (institute_id, fee_plan_id, due_date, amount_paise) values ($1, $2, $3, $4)',
      [instituteId, planId, x.due_date, x.amount_paise],
    );
  }
  return planId;
}

const PAYMENT_COLUMNS = `f.id, f.receipt_no, f.student_id, s.name as student_name, s.phone as student_phone, s.course as student_course,
  f.fee_plan_id, p.title as fee_title, f.amount_paise::float8 as amount_paise, f.mode, f.reference,
  to_char(f.paid_on, 'YYYY-MM-DD') as paid_on, f.notes, f.received_by_name, f.voided_at, f.void_reason, f.created_at`;
const PAYMENT_FROM = 'fee_payments f join students s on s.id = f.student_id left join fee_plans p on p.id = f.fee_plan_id';

export function feeRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();

  // Fee plans with something still to pay, most urgent first.
  r.get('/api/fees/dues', authenticated, READ, route(async (req, res) => {
    const filter = oneOf(req.query.filter, ['all', 'due', 'overdue'] as const, 'Filter', 'all');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const plans = (await loadPlans(c, null)).filter((p) => p.balance_paise > 0);
      const students = await c.query(
        'select id, name, phone, course, status from students where id = any($1::uuid[])',
        [plans.map((p) => p.student_id)],
      );
      const byId = new Map(students.rows.map((s) => [s.id as string, s]));
      return plans
        .filter((p) => filter === 'all' || (filter === 'due' ? p.due_now_paise > 0 : p.overdue_days > 0))
        .map((p) => ({ ...p, installments: undefined, student: byId.get(p.student_id) ?? null }))
        .sort((a, b) => b.overdue_days - a.overdue_days || (a.next_due_date ?? '9').localeCompare(b.next_due_date ?? '9'));
    });
    const totals = out.reduce(
      (t, p) => ({ balance_paise: t.balance_paise + p.balance_paise, due_now_paise: t.due_now_paise + p.due_now_paise }),
      { balance_paise: 0, due_now_paise: 0 },
    );
    res.json({ total: out.length, totals, rows: out });
  }));

  r.post('/api/fee-plans', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    const studentId = optUuid(b.student_id, 'Student');
    if (!studentId) throw badRequest('Student is required');
    const plan = await asInstitute(req.auth.instituteId, async (c) => {
      const id = await createFeePlan(c, req.auth.instituteId, req.auth.userId, studentId, b);
      const plans = await loadPlans(c, studentId);
      await c.query('commit');
      return plans.find((p) => p.id === id);
    });
    res.status(201).json(plan);
  }));

  r.delete('/api/fee-plans/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Fee plan');
    await asInstitute(req.auth.instituteId, async (c) => {
      const paid = await c.query('select 1 from fee_payments where fee_plan_id = $1 limit 1', [id]);
      if (paid.rowCount) throw badRequest('This fee plan has payments, so it cannot be deleted.');
      const del = await c.query('delete from fee_plans where id = $1', [id]);
      if (!del.rowCount) throw notFound('Fee plan');
      await c.query('commit');
    });
    res.status(204).send();
  }));

  r.get('/api/fee-payments', authenticated, READ, route(async (req, res) => {
    const from = optDate(req.query.from, 'From date');
    const to = optDate(req.query.to, 'To date');
    const mode = req.query.mode ? oneOf(req.query.mode, PAYMENT_MODES, 'Mode') : null;
    const studentId = optUuid(req.query.student_id, 'Student');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const where = `where ($1::date is null or f.paid_on >= $1) and ($2::date is null or f.paid_on <= $2)
        and ($3::text is null or f.mode = $3) and ($4::uuid is null or f.student_id = $4)`;
      const params = [from, to, mode, studentId];
      const rows = await c.query(`select ${PAYMENT_COLUMNS} from ${PAYMENT_FROM} ${where} order by f.paid_on desc, f.receipt_no desc limit 500`, params);
      const sum = await c.query(
        `select coalesce(sum(f.amount_paise) filter (where f.voided_at is null), 0)::float8 as total_paise,
                count(*) filter (where f.voided_at is null)::int as count from fee_payments f ${where}`,
        params,
      );
      return { rows: rows.rows, ...sum.rows[0] };
    });
    res.json(out);
  }));

  r.post('/api/fee-payments', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    const studentId = optUuid(b.student_id, 'Student');
    if (!studentId) throw badRequest('Student is required');
    const planId = optUuid(b.fee_plan_id, 'Fee plan');
    const amount = paise(b.amount_paise, 'Amount');
    const mode = oneOf(b.mode, PAYMENT_MODES, 'Payment mode', 'Cash');
    const paidOn = optDate(b.paid_on, 'Payment date') ?? todayIst();
    if (paidOn > todayIst()) throw badRequest('The payment date cannot be in the future');
    const reference = optText(b.reference, 100, 'Reference');
    const notes = optText(b.notes, 1000, 'Notes');
    const inst = req.auth.instituteId;
    const payment = await asInstitute(inst, async (c) => {
      if (!(await c.query('select 1 from students where id = $1', [studentId])).rowCount) throw badRequest('Student not found');
      if (planId) {
        const plan = (await loadPlans(c, studentId)).find((p) => p.id === planId);
        if (!plan) throw badRequest('Fee plan not found for this student');
        if (amount > plan.balance_paise) throw badRequest('The amount is more than the balance on this fee plan');
      }
      // One receipt number sequence per institute.
      await c.query("select pg_advisory_xact_lock(hashtext('fee_receipt:' || $1))", [inst]);
      const next = await c.query('select coalesce(max(receipt_no), 0) + 1 as n from fee_payments');
      const ins = await c.query(
        `insert into fee_payments (institute_id, student_id, fee_plan_id, receipt_no, amount_paise, mode, reference, paid_on, notes, received_by, received_by_name)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) returning id`,
        [inst, studentId, planId, next.rows[0].n, amount, mode, reference, paidOn, notes, req.auth.userId, req.auth.fullName || req.auth.email],
      );
      const out = await c.query(`select ${PAYMENT_COLUMNS} from ${PAYMENT_FROM} where f.id = $1`, [ins.rows[0].id]);
      await c.query('commit');
      return out.rows[0];
    });
    res.status(201).json(payment);
  }));

  // Receipt: the payment plus what the institute and student need to see on it.
  r.get('/api/fee-payments/:id', authenticated, READ, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Payment');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const p = await c.query(`select ${PAYMENT_COLUMNS} from ${PAYMENT_FROM} where f.id = $1`, [id]);
      if (!p.rowCount) throw notFound('Payment');
      const institute = await c.query('select name from institutes where id = $1', [req.auth.instituteId]);
      const plan = p.rows[0].fee_plan_id
        ? (await loadPlans(c, p.rows[0].student_id)).find((x) => x.id === p.rows[0].fee_plan_id) ?? null
        : null;
      return {
        payment: p.rows[0],
        institute_name: institute.rows[0]?.name ?? null,
        plan: plan && { title: plan.title, net_paise: plan.net_paise, paid_paise: plan.paid_paise, balance_paise: plan.balance_paise },
      };
    });
    res.json(out);
  }));

  r.post('/api/fee-payments/:id/void', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Payment');
    const reason = text(body(req).reason, 200, 'Reason');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const upd = await c.query(
        'update fee_payments set voided_at = now(), void_reason = $2 where id = $1 and voided_at is null returning id',
        [id, reason],
      );
      if (!upd.rowCount) {
        const exists = await c.query('select 1 from fee_payments where id = $1', [id]);
        throw exists.rowCount ? badRequest('This payment is already voided') : notFound('Payment');
      }
      const p = await c.query(`select ${PAYMENT_COLUMNS} from ${PAYMENT_FROM} where f.id = $1`, [id]);
      await c.query('commit');
      return p.rows[0];
    });
    res.json(out);
  }));

  return r;
}
