import express from 'express';
import type { PoolClient } from 'pg';
import { requireRole } from '../auth/middleware.js';
import { createStudent, getStudent } from './students.js';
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
  route,
  text,
  todayIst,
  uuidParam,
} from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');
const ADMIN = requireRole('ADMIN');

export const LEAD_STAGES = ['New', 'Contacted', 'Counselling / demo', 'Admitted'] as const;
export const FINAL_STAGE = LEAD_STAGES.length - 1;
export const LEAD_SOURCES = [
  'Walk-in', 'Phone call', 'Website', 'WhatsApp', 'Facebook / Instagram', 'Google', 'Justdial', 'Referral', 'Other',
] as const;
const ACTIVITY_KINDS = ['note', 'call', 'whatsapp', 'visit', 'follow_up'] as const;

const LEAD_COLUMNS = `e.id, e.name, e.course, e.stage, e.created_at, e.phone, e.email, e.source,
  to_char(e.next_follow_up, 'YYYY-MM-DD') as next_follow_up, e.notes, e.lost_at, e.lost_reason, e.student_id, e.updated_at,
  (select max(a.created_at) from lead_activities a where a.enquiry_id = e.id) as last_activity_at`;

interface Actor { instituteId: string; userId: string; fullName: string; email: string }

export async function logActivity(c: PoolClient, actor: Actor, enquiryId: string, kind: string, text: string) {
  await c.query(
    `insert into lead_activities (institute_id, enquiry_id, kind, body, created_by, created_by_name)
     values ($1, $2, $3, $4, $5, $6)`,
    [actor.instituteId, enquiryId, kind, text, actor.userId, actor.fullName || actor.email],
  );
}

async function getLead(c: PoolClient, id: string) {
  const r = await c.query(`select ${LEAD_COLUMNS} from enquiries e where e.id = $1`, [id]);
  return r.rows[0] ?? null;
}

/** Creates a lead inside an open institute transaction (also used for website enquiries). */
export async function createLead(c: PoolClient, actor: Actor | null, instituteId: string, b: Body): Promise<string> {
  const name = text(b.name, 100, 'Name');
  const course = text(b.course, 100, 'Course');
  const ins = await c.query(
    `insert into enquiries (institute_id, name, course, stage, phone, email, source, next_follow_up, notes)
     values ($1, $2, $3, 0, $4, $5, $6, $7, $8) returning id`,
    [instituteId, name, course, optPhone(b.phone, 'Phone'), optEmail(b.email, 'Email'),
      oneOf(b.source, LEAD_SOURCES, 'Source', 'Walk-in'), optDate(b.next_follow_up, 'Follow-up date'), optText(b.notes, 2000, 'Notes')],
  );
  const id = ins.rows[0].id as string;
  if (actor) await logActivity(c, actor, id, 'note', 'Lead created');
  return id;
}

export function leadRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();
  const actorOf = (req: { auth: Actor }) => req.auth;

  r.get('/api/enquiries', authenticated, READ, route(async (req, res) => {
    const q = req.query;
    const view = oneOf(q.view, ['open', 'won', 'lost', 'all'] as const, 'View', 'all');
    const due = q.due ? oneOf(q.due, ['today', 'overdue', 'upcoming'] as const, 'Due') : null;
    const source = q.source ? oneOf(q.source, LEAD_SOURCES, 'Source') : null;
    const stage = optInt(q.stage, 'Stage', 0, FINAL_STAGE);
    const search = String(q.q ?? '').trim().toLowerCase().slice(0, 100);
    const today = todayIst();
    const rows = await asInstitute(req.auth.instituteId, async (c) => {
      const params: unknown[] = [];
      const where: string[] = [];
      const add = (sql: string, v: unknown) => { params.push(v); where.push(sql.replaceAll('?', `$${params.length}`)); };
      if (view === 'open') where.push(`e.lost_at is null and e.stage < ${FINAL_STAGE}`);
      if (view === 'won') where.push(`e.stage = ${FINAL_STAGE}`);
      if (view === 'lost') where.push('e.lost_at is not null');
      if (due) {
        where.push(`e.lost_at is null and e.stage < ${FINAL_STAGE}`);
        add(due === 'today' ? 'e.next_follow_up = ?::date' : due === 'overdue' ? 'e.next_follow_up < ?::date' : 'e.next_follow_up > ?::date', today);
      }
      if (source) add('e.source = ?', source);
      if (stage !== null) add('e.stage = ?', stage);
      if (search) add("(lower(e.name) like ? or coalesce(e.phone, '') like ? or lower(e.course) like ?)", `%${search}%`);
      const w = where.length ? `where ${where.join(' and ')}` : '';
      return (await c.query(
        `select ${LEAD_COLUMNS} from enquiries e ${w}
         order by (e.next_follow_up is null), e.next_follow_up, e.created_at desc limit 1000`,
        params,
      )).rows;
    });
    res.json({ total: rows.length, rows, stages: LEAD_STAGES, sources: LEAD_SOURCES });
  }));

  r.get('/api/enquiries/:id', authenticated, READ, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const lead = await getLead(c, id);
      if (!lead) throw notFound('Lead');
      const activities = await c.query(
        'select id, kind, body, created_by_name, created_at from lead_activities where enquiry_id = $1 order by created_at desc limit 200',
        [id],
      );
      return { ...lead, activities: activities.rows };
    });
    res.json(out);
  }));

  r.post('/api/enquiries', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    if (typeof b.name !== 'string' || !b.name.trim() || typeof b.course !== 'string' || !b.course.trim()) {
      throw badRequest('name and course are required');
    }
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const id = await createLead(c, actorOf(req), req.auth.instituteId, b);
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.status(201).json(out);
  }));

  r.patch('/api/enquiries/:id', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const b = body(req);
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const cur = await c.query('select stage, next_follow_up::text as next_follow_up from enquiries where id = $1 for update', [id]);
      if (!cur.rowCount) throw notFound('Lead');
      const sets: string[] = [];
      const vals: unknown[] = [];
      const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      if (has(b, 'name')) set('name', text(b.name, 100, 'Name'));
      if (has(b, 'course')) set('course', text(b.course, 100, 'Course'));
      if (has(b, 'phone')) set('phone', optPhone(b.phone, 'Phone'));
      if (has(b, 'email')) set('email', optEmail(b.email, 'Email'));
      if (has(b, 'source')) set('source', oneOf(b.source, LEAD_SOURCES, 'Source'));
      if (has(b, 'notes')) set('notes', optText(b.notes, 2000, 'Notes'));
      if (has(b, 'next_follow_up')) {
        const d = optDate(b.next_follow_up, 'Follow-up date');
        set('next_follow_up', d);
        if (d !== cur.rows[0].next_follow_up) await logActivity(c, actorOf(req), id, 'follow_up', d ? `Follow-up set for ${d}` : 'Follow-up cleared');
      }
      if (has(b, 'stage')) {
        const stage = optInt(b.stage, 'Stage', 0, FINAL_STAGE);
        if (stage === null) throw badRequest('Stage is required');
        if (stage === FINAL_STAGE) throw badRequest('Use "Convert to student" to admit a lead');
        if (stage !== cur.rows[0].stage) {
          set('stage', stage);
          await logActivity(c, actorOf(req), id, 'stage', `Moved to ${LEAD_STAGES[stage]}`);
        }
      }
      if (sets.length) {
        vals.push(id);
        await c.query(`update enquiries set ${[...sets, 'updated_at = now()'].join(', ')} where id = $${vals.length}`, vals);
      }
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.json(out);
  }));

  // Kept for older clients: move one stage forward.
  r.patch('/api/enquiries/:id/advance', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const cur = await c.query('select stage from enquiries where id = $1 for update', [id]);
      if (!cur.rowCount) throw notFound('Lead');
      if (cur.rows[0].stage >= FINAL_STAGE) throw badRequest('enquiry is already at final stage');
      await c.query('update enquiries set stage = stage + 1, updated_at = now() where id = $1', [id]);
      await logActivity(c, actorOf(req), id, 'stage', `Moved to ${LEAD_STAGES[cur.rows[0].stage + 1]}`);
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.json(out);
  }));

  r.post('/api/enquiries/:id/activities', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const b = body(req);
    const kind = oneOf(b.kind, ACTIVITY_KINDS, 'Activity type', 'note');
    const note = text(b.body, 2000, 'Note');
    const follow = has(b, 'next_follow_up') ? optDate(b.next_follow_up, 'Follow-up date') : undefined;
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      if (!(await getLead(c, id))) throw notFound('Lead');
      await logActivity(c, actorOf(req), id, kind, note);
      if (follow !== undefined) {
        await c.query('update enquiries set next_follow_up = $2, updated_at = now() where id = $1', [id, follow]);
        await logActivity(c, actorOf(req), id, 'follow_up', follow ? `Follow-up set for ${follow}` : 'Follow-up cleared');
      }
      // A first call or message moves a brand-new lead to Contacted.
      if (['call', 'whatsapp', 'visit'].includes(kind)) {
        const moved = await c.query('update enquiries set stage = 1, updated_at = now() where id = $1 and stage = 0 returning id', [id]);
        if (moved.rowCount) await logActivity(c, actorOf(req), id, 'stage', `Moved to ${LEAD_STAGES[1]}`);
      }
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.status(201).json(out);
  }));

  r.post('/api/enquiries/:id/lost', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const reason = text(body(req).reason, 200, 'Reason');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const upd = await c.query(
        `update enquiries set lost_at = now(), lost_reason = $2, next_follow_up = null, updated_at = now()
         where id = $1 and lost_at is null and stage < ${FINAL_STAGE} returning id`,
        [id, reason],
      );
      if (!upd.rowCount) {
        if (!(await getLead(c, id))) throw notFound('Lead');
        throw badRequest('Only open leads can be marked lost');
      }
      await logActivity(c, actorOf(req), id, 'stage', `Marked lost: ${reason}`);
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.json(out);
  }));

  r.post('/api/enquiries/:id/reopen', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const upd = await c.query(
        'update enquiries set lost_at = null, lost_reason = null, updated_at = now() where id = $1 and lost_at is not null returning id',
        [id],
      );
      if (!upd.rowCount) {
        if (!(await getLead(c, id))) throw notFound('Lead');
        throw badRequest('This lead is not marked lost');
      }
      await logActivity(c, actorOf(req), id, 'stage', 'Reopened');
      const lead = await getLead(c, id);
      await c.query('commit');
      return lead;
    });
    res.json(out);
  }));

  // Admission: creates the student from the lead (plus any extra details, batch and fee plan).
  r.post('/api/enquiries/:id/convert', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    const b = body(req);
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const lead = await getLead(c, id);
      if (!lead) throw notFound('Lead');
      if (lead.student_id) throw badRequest('This lead is already admitted');
      if (lead.lost_at) throw badRequest('Reopen this lead before admitting it');
      const studentId = await createStudent(c, req.auth.instituteId, req.auth.userId, {
        name: lead.name, course: lead.course, phone: lead.phone, email: lead.email, status: 'Active', ...b,
      });
      await c.query(
        `update enquiries set stage = ${FINAL_STAGE}, student_id = $2, next_follow_up = null, updated_at = now() where id = $1`,
        [id, studentId],
      );
      await logActivity(c, actorOf(req), id, 'stage', 'Admitted as a student');
      const student = await getStudent(c, studentId);
      await c.query('commit');
      return student;
    });
    res.status(201).json(out);
  }));

  r.delete('/api/enquiries/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Lead');
    await asInstitute(req.auth.instituteId, async (c) => {
      const del = await c.query('delete from enquiries where id = $1', [id]);
      if (!del.rowCount) throw notFound('Lead');
      await c.query('commit');
    });
    res.status(204).send();
  }));

  return r;
}
