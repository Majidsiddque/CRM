import express from 'express';
import { requireRole } from '../auth/middleware.js';
import {
  type CrmDeps,
  badRequest,
  body,
  has,
  notFound,
  optDate,
  optInt,
  optText,
  optUuid,
  route,
  text,
  uuidParam,
} from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const WRITE = requireRole('ADMIN', 'STAFF');
const ADMIN = requireRole('ADMIN');

export const rupeesLabel = (p: number | null) =>
  p === null ? null : `₹${(p / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;

const COURSE_COLUMNS = `c.id, c.name, c.icon, c.description, c.fees, c.fee_paise::float8 as fee_paise, c.duration, c.active, c.seats_filled,
  (select count(*)::int from students s where s.course = c.name) as students_count,
  (select count(*)::int from batches b where b.course_id = c.id) as batches_count`;

const BATCH_COLUMNS = `b.id, b.course_id, c.name as course_name, b.name, b.timing, b.start_date, b.capacity,
  (select count(*)::int from students s where s.batch_id = b.id) as students_count`;

export function courseRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();

  r.get('/api/courses', authenticated, READ, route(async (req, res) => {
    const rows = await asInstitute(req.auth.instituteId, async (c) =>
      (await c.query(`select ${COURSE_COLUMNS} from courses c order by c.active desc, c.name`)).rows,
    );
    res.json({ total: rows.length, rows });
  }));

  r.post('/api/courses', authenticated, ADMIN, route(async (req, res) => {
    const b = body(req);
    const name = text(b.name, 100, 'Course name');
    const feePaise = optInt(b.fee_paise, 'Fee', 0, 100_000_000_000);
    const row = await asInstitute(req.auth.instituteId, async (c) => {
      const dup = await c.query('select 1 from courses where lower(name) = lower($1)', [name]);
      if (dup.rowCount) throw badRequest('A course with this name already exists');
      const ins = await c.query(
        `insert into courses (institute_id, name, icon, description, fees, fee_paise, duration)
         values ($1, $2, $3, $4, $5, $6, $7) returning id`,
        [req.auth.instituteId, name, optText(b.icon, 10, 'Icon') ?? '📚', optText(b.description, 2000, 'Description'),
          rupeesLabel(feePaise), feePaise, optText(b.duration, 60, 'Duration')],
      );
      const out = await c.query(`select ${COURSE_COLUMNS} from courses c where c.id = $1`, [ins.rows[0].id]);
      await c.query('commit');
      return out.rows[0];
    });
    res.status(201).json(row);
  }));

  r.patch('/api/courses/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Course');
    const b = body(req);
    const row = await asInstitute(req.auth.instituteId, async (c) => {
      const cur = await c.query('select name from courses where id = $1 for update', [id]);
      if (!cur.rowCount) throw notFound('Course');
      const oldName = cur.rows[0].name as string;
      const sets: string[] = [];
      const vals: unknown[] = [];
      const set = (col: string, v: unknown) => { vals.push(v); sets.push(`${col} = $${vals.length}`); };
      let newName = oldName;
      if (has(b, 'name')) {
        newName = text(b.name, 100, 'Course name');
        if (newName.toLowerCase() !== oldName.toLowerCase()) {
          const dup = await c.query('select 1 from courses where lower(name) = lower($1) and id <> $2', [newName, id]);
          if (dup.rowCount) throw badRequest('A course with this name already exists');
        }
        set('name', newName);
      }
      if (has(b, 'icon')) set('icon', optText(b.icon, 10, 'Icon') ?? '📚');
      if (has(b, 'description')) set('description', optText(b.description, 2000, 'Description'));
      if (has(b, 'duration')) set('duration', optText(b.duration, 60, 'Duration'));
      if (has(b, 'fee_paise')) {
        const fee = optInt(b.fee_paise, 'Fee', 0, 100_000_000_000);
        set('fee_paise', fee);
        set('fees', rupeesLabel(fee));
      }
      if (has(b, 'active')) set('active', b.active === true);
      if (sets.length) {
        vals.push(id);
        await c.query(`update courses set ${sets.join(', ')} where id = $${vals.length}`, vals);
      }
      // Students and leads refer to the course by name: keep them in step with a rename.
      if (newName !== oldName) {
        await c.query('update students set course = $1 where course = $2', [newName, oldName]);
        await c.query('update enquiries set course = $1 where course = $2', [newName, oldName]);
      }
      const out = await c.query(`select ${COURSE_COLUMNS} from courses c where c.id = $1`, [id]);
      await c.query('commit');
      return out.rows[0];
    });
    res.json(row);
  }));

  r.delete('/api/courses/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Course');
    await asInstitute(req.auth.instituteId, async (c) => {
      const del = await c.query('delete from courses where id = $1', [id]);
      if (!del.rowCount) throw notFound('Course');
      await c.query('commit');
    });
    res.status(204).send();
  }));

  // ---------------------------------------------------------------- batches
  r.get('/api/batches', authenticated, READ, route(async (req, res) => {
    const courseId = optUuid(req.query.course_id, 'Course');
    const rows = await asInstitute(req.auth.instituteId, async (c) =>
      (await c.query(
        `select ${BATCH_COLUMNS} from batches b join courses c on c.id = b.course_id
         where ($1::uuid is null or b.course_id = $1) order by c.name, b.start_date nulls last, b.name`,
        [courseId],
      )).rows,
    );
    res.json({ total: rows.length, rows });
  }));

  const batchFields = (b: ReturnType<typeof body>) => ({
    name: optText(b.name, 100, 'Batch name'),
    timing: optText(b.timing, 100, 'Timing'),
    start_date: optDate(b.start_date, 'Start date'),
    capacity: optInt(b.capacity, 'Capacity', 1, 100_000),
  });

  r.post('/api/batches', authenticated, WRITE, route(async (req, res) => {
    const b = body(req);
    const courseId = optUuid(b.course_id, 'Course');
    if (!courseId) throw badRequest('Course is required');
    const f = batchFields(b);
    if (!f.name) throw badRequest('Batch name is required');
    const row = await asInstitute(req.auth.instituteId, async (c) => {
      // The course must belong to this institute (RLS hides other institutes' rows).
      if (!(await c.query('select 1 from courses where id = $1', [courseId])).rowCount) throw badRequest('Course not found');
      const ins = await c.query(
        `insert into batches (institute_id, course_id, name, timing, start_date, capacity)
         values ($1, $2, $3, $4, $5, $6) returning id`,
        [req.auth.instituteId, courseId, f.name, f.timing, f.start_date, f.capacity],
      );
      const out = await c.query(`select ${BATCH_COLUMNS} from batches b join courses c on c.id = b.course_id where b.id = $1`, [ins.rows[0].id]);
      await c.query('commit');
      return out.rows[0];
    });
    res.status(201).json(row);
  }));

  r.patch('/api/batches/:id', authenticated, WRITE, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Batch');
    const b = body(req);
    const f = batchFields(b);
    const row = await asInstitute(req.auth.instituteId, async (c) => {
      const sets: string[] = [];
      const vals: unknown[] = [];
      for (const key of ['name', 'timing', 'start_date', 'capacity'] as const) {
        if (!has(b, key)) continue;
        if (key === 'name' && !f.name) throw badRequest('Batch name is required');
        vals.push(f[key]);
        sets.push(`${key} = $${vals.length}`);
      }
      vals.push(id);
      const upd = await c.query(`update batches set ${[...sets, 'updated_at = now()'].join(', ')} where id = $${vals.length}`, vals);
      if (!upd.rowCount) throw notFound('Batch');
      const out = await c.query(`select ${BATCH_COLUMNS} from batches b join courses c on c.id = b.course_id where b.id = $1`, [id]);
      await c.query('commit');
      return out.rows[0];
    });
    res.json(row);
  }));

  r.delete('/api/batches/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Batch');
    await asInstitute(req.auth.instituteId, async (c) => {
      const del = await c.query('delete from batches where id = $1', [id]);
      if (!del.rowCount) throw notFound('Batch');
      await c.query('commit');
    });
    res.status(204).send();
  }));

  return r;
}
