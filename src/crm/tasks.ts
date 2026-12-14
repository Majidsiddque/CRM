import express from 'express';
import type { PoolClient } from 'pg';
import { requireRole } from '../auth/middleware.js';
import { type Body, type CrmDeps, HttpError, badRequest, body, has, notFound, oneOf, optDate, optText, optUuid, route, text, todayIst, uuidParam } from './http.js';
import { listMembers } from './team.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');

export const TASK_PRIORITIES = ['Low', 'Normal', 'High'] as const;

const TASK_COLUMNS = `t.id, t.title, t.notes, to_char(t.due_date, 'YYYY-MM-DD') as due_date, t.priority,
  t.assigned_to, t.assigned_to_name, t.lead_id, e.name as lead_name, t.student_id, s.name as student_name,
  t.done_at, t.done_by_name, t.created_by, t.created_by_name, t.created_at`;
const TASK_FROM = 'tasks t left join enquiries e on e.id = t.lead_id left join students s on s.id = t.student_id';

async function getTask(c: PoolClient, id: string) {
  return (await c.query(`select ${TASK_COLUMNS} from ${TASK_FROM} where t.id = $1`, [id])).rows[0] ?? null;
}

export function taskRoutes({ asInstitute, authenticated, authPool }: CrmDeps): express.Router {
  const r = express.Router();

  /** Validates the editable fields. Links must be visible under RLS (foreign keys ignore it). */
  async function fields(c: PoolClient, b: Body, actor: { sessionId: string; userId: string }) {
    const f: Record<string, unknown> = {};
    if (has(b, 'title')) f.title = text(b.title, 200, 'Title');
    if (has(b, 'notes')) f.notes = optText(b.notes, 2000, 'Notes');
    if (has(b, 'due_date')) f.due_date = optDate(b.due_date, 'Due date');
    if (has(b, 'priority')) f.priority = oneOf(b.priority, TASK_PRIORITIES, 'Priority', 'Normal');
    if (has(b, 'lead_id')) {
      f.lead_id = optUuid(b.lead_id, 'Lead');
      if (f.lead_id && !(await c.query('select 1 from enquiries where id = $1', [f.lead_id])).rowCount) throw badRequest('Lead not found');
    }
    if (has(b, 'student_id')) {
      f.student_id = optUuid(b.student_id, 'Student');
      if (f.student_id && !(await c.query('select 1 from students where id = $1', [f.student_id])).rowCount) throw badRequest('Student not found');
    }
    if (has(b, 'assigned_to')) {
      const to = optUuid(b.assigned_to, 'Assignee');
      if (to) {
        const member = (await listMembers(authPool, actor)).find((m) => m.user_id === to && m.is_active);
        if (!member) throw badRequest('Assignee must be an active team member');
        f.assigned_to = to;
        f.assigned_to_name = member.full_name || member.email;
      } else {
        f.assigned_to = null;
        f.assigned_to_name = null;
      }
    }
    return f;
  }

  r.get('/api/tasks', authenticated, READ, route(async (req, res) => {
    const q = req.query;
    const view = oneOf(q.view, ['open', 'done', 'all'] as const, 'View', 'open');
    const due = q.due ? oneOf(q.due, ['today', 'overdue', 'upcoming', 'none'] as const, 'Due') : null;
    const who = String(q.who ?? 'all');
    const leadId = optUuid(q.lead_id, 'Lead');
    const studentId = optUuid(q.student_id, 'Student');
    const search = optText(q.q, 100, 'Search')?.toLowerCase() ?? null;
    const today = todayIst();
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const params: unknown[] = [];
      const where: string[] = [];
      if (view === 'open') where.push('t.done_at is null');
      if (view === 'done') where.push('t.done_at is not null');
      if (due && due !== 'none') params.push(today);
      if (due === 'today') where.push(`t.due_date = $${params.length}`);
      if (due === 'overdue') where.push(`t.due_date < $${params.length}`);
      if (due === 'upcoming') where.push(`t.due_date > $${params.length}`);
      if (due === 'none') where.push('t.due_date is null');
      if (who === 'me') { params.push(req.auth.userId); where.push(`t.assigned_to = $${params.length}`); }
      else if (who === 'unassigned') where.push('t.assigned_to is null');
      else if (who !== 'all') { params.push(optUuid(who, 'Assignee')); where.push(`t.assigned_to = $${params.length}`); }
      if (leadId) { params.push(leadId); where.push(`t.lead_id = $${params.length}`); }
      if (studentId) { params.push(studentId); where.push(`t.student_id = $${params.length}`); }
      if (search) { params.push(`%${search}%`); where.push(`(lower(t.title) like $${params.length} or lower(coalesce(t.notes, '')) like $${params.length})`); }
      const w = where.length ? `where ${where.join(' and ')}` : '';
      const rows = await c.query(
        `select ${TASK_COLUMNS} from ${TASK_FROM} ${w}
          order by (t.done_at is not null), t.done_at desc nulls first, t.due_date nulls last,
                   case t.priority when 'High' then 0 when 'Normal' then 1 else 2 end, t.created_at
          limit 500`,
        params,
      );
      const counts = (await c.query(
        `select count(*) filter (where done_at is null)::int as open,
                count(*) filter (where done_at is null and due_date < $1)::int as overdue,
                count(*) filter (where done_at is null and due_date = $1)::int as due_today,
                count(*) filter (where done_at is null and assigned_to = $2)::int as mine
           from tasks`,
        [today, req.auth.userId],
      )).rows[0];
      return { rows: rows.rows, counts, today };
    });
    res.json(out);
  }));

  r.post('/api/tasks', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    const actor = { sessionId: req.auth.sessionId, userId: req.auth.userId };
    const task = await asInstitute(req.auth.instituteId, async (c) => {
      const f = await fields(c, { priority: 'Normal', ...b, title: b.title }, actor);
      const cols = Object.keys(f);
      const ins = await c.query(
        `insert into tasks (institute_id, created_by, created_by_name, ${cols.join(', ')})
         values ($1, $2, $3, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) returning id`,
        [req.auth.instituteId, req.auth.userId, req.auth.fullName || req.auth.email, ...cols.map((k) => f[k])],
      );
      const t = await getTask(c, ins.rows[0].id);
      await c.query('commit');
      return t;
    });
    res.status(201).json(task);
  }));

  r.patch('/api/tasks/:id', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Task');
    const b = body(req);
    const actor = { sessionId: req.auth.sessionId, userId: req.auth.userId };
    const task = await asInstitute(req.auth.instituteId, async (c) => {
      if (!(await c.query('select 1 from tasks where id = $1 for update', [id])).rowCount) throw notFound('Task');
      const f = await fields(c, b, actor);
      if (has(b, 'done')) {
        if (typeof b.done !== 'boolean') throw badRequest('done must be true or false');
        f.done_at = b.done ? new Date() : null;
        f.done_by_name = b.done ? req.auth.fullName || req.auth.email : null;
      }
      const cols = Object.keys(f);
      if (!cols.length) throw badRequest('Nothing to change');
      await c.query(
        `update tasks set ${cols.map((k, i) => `${k} = $${i + 2}`).join(', ')}, updated_at = now() where id = $1`,
        [id, ...cols.map((k) => f[k])],
      );
      const t = await getTask(c, id);
      await c.query('commit');
      return t;
    });
    res.json(task);
  }));

  // The creator or an admin can delete a task.
  r.delete('/api/tasks/:id', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Task');
    await asInstitute(req.auth.instituteId, async (c) => {
      const t = await c.query('select created_by from tasks where id = $1', [id]);
      if (!t.rowCount) throw notFound('Task');
      if (req.auth.role !== 'ADMIN' && t.rows[0].created_by !== req.auth.userId) {
        throw new HttpError(403, 'Only the person who added this task or an admin can delete it');
      }
      await c.query('delete from tasks where id = $1', [id]);
      await c.query('commit');
    });
    res.status(204).end();
  }));

  return r;
}
