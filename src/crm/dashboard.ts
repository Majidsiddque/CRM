import express from 'express';
import { requireRole } from '../auth/middleware.js';
import { loadPlans } from './fees.js';
import { type CrmDeps, route, todayIst } from './http.js';
import { FINAL_STAGE, LEAD_STAGES } from './leads.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');

export function dashboardRoutes({ asInstitute, authenticated }: CrmDeps): express.Router {
  const r = express.Router();

  r.get('/api/dashboard', authenticated, READ, route(async (req, res) => {
    const today = todayIst();
    const monthStart = `${today.slice(0, 7)}-01`;
    const out = await asInstitute(req.auth.instituteId, async (c) => {
      const stats = (await c.query(
        `select
           (select count(*)::int from students) as total_students,
           (select count(*)::int from students where status = 'Active') as active_students,
           (select count(*)::int from students where status = 'Pending') as pending_students,
           (select count(*)::int from students where status = 'Inactive') as inactive_students,
           (select count(*)::int from enquiries) as total_enquiries,
           (select count(*)::int from enquiries where lost_at is null and stage < $3) as open_leads,
           (select count(*)::int from enquiries where lost_at is null and stage < $3 and next_follow_up <= $1::date) as follow_ups_due,
           (select count(*)::int from enquiries where created_at >= $2::date) as leads_this_month,
           (select count(*)::int from students where joined >= $2::date) as admissions_this_month,
           (select coalesce(sum(amount_paise), 0)::float8 from fee_payments where voided_at is null) as collected_total_paise,
           (select coalesce(sum(amount_paise), 0)::float8 from fee_payments where voided_at is null and paid_on >= $2::date) as collected_month_paise,
           (select coalesce(sum(amount_paise), 0)::float8 from fee_payments where voided_at is null and paid_on = $1::date) as collected_today_paise`,
        [today, monthStart, FINAL_STAGE],
      )).rows[0];

      const admissionsByMonth = await c.query(
        `select extract(month from joined)::int as month, count(*)::int as count from students
          where extract(year from joined) = extract(year from $1::date) group by month order by month`,
        [today],
      );
      const collectionByMonth = await c.query(
        `select to_char(date_trunc('month', paid_on), 'YYYY-MM') as month, sum(amount_paise)::float8 as paise
           from fee_payments where voided_at is null and paid_on > ($1::date - interval '6 months')
          group by 1 order by 1`,
        [today],
      );
      const leadsBySource = await c.query(
        `select source, count(*)::int as count from enquiries where created_at > ($1::date - interval '90 days')
          group by source order by count desc`,
        [today],
      );
      const leadsByStage = await c.query(
        'select stage, count(*)::int as count from enquiries where lost_at is null group by stage order by stage',
      );
      const followUps = await c.query(
        `select id, name, phone, course, stage, to_char(next_follow_up, 'YYYY-MM-DD') as next_follow_up from enquiries
          where lost_at is null and stage < $2 and next_follow_up <= $1::date order by next_follow_up, created_at limit 8`,
        [today, FINAL_STAGE],
      );
      const recentPayments = await c.query(
        `select f.id, f.receipt_no, s.name as student_name, f.amount_paise::float8 as amount_paise, f.mode,
                to_char(f.paid_on, 'YYYY-MM-DD') as paid_on
           from fee_payments f join students s on s.id = f.student_id
          where f.voided_at is null order by f.created_at desc limit 6`,
      );
      const latestStudents = await c.query(
        "select id, name, course, status, to_char(joined, 'YYYY-MM-DD') as joined from students order by joined desc, created_at desc limit 6",
      );
      const attendance = (await c.query(
        `with p as (
           select distinct employee_pin from punches
            where device_serial in (select serial from attendance_devices)
              and corrected_time >= ($1::date::timestamp at time zone 'Asia/Kolkata')
              and corrected_time < (($1::date + 1)::timestamp at time zone 'Asia/Kolkata'))
         select count(*)::int as total,
                count(*) filter (where coalesce(m.status, case when p.employee_pin is not null then 'Present' end) in ('Present', 'Late'))::int as present,
                count(*) filter (where m.status = 'Absent')::int as absent,
                count(*) filter (where m.status is null and p.employee_pin is null)::int as unmarked
           from students s
           left join attendance_marks m on m.student_id = s.id and m.day = $1
           left join p on p.employee_pin = s.attendance_pin
          where s.status = 'Active'`,
        [today],
      )).rows[0];
      const myTasks = await c.query(
        `select t.id, t.title, to_char(t.due_date, 'YYYY-MM-DD') as due_date, t.priority, e.name as lead_name, s.name as student_name
           from tasks t left join enquiries e on e.id = t.lead_id left join students s on s.id = t.student_id
          where t.done_at is null and t.assigned_to = $1
          order by t.due_date nulls last, case t.priority when 'High' then 0 when 'Normal' then 1 else 2 end, t.created_at limit 6`,
        [req.auth.userId],
      );
      const taskCounts = (await c.query(
        `select count(*) filter (where done_at is null)::int as open,
                count(*) filter (where done_at is null and due_date <= $1)::int as due,
                count(*) filter (where done_at is null and assigned_to = $2)::int as mine
           from tasks`,
        [today, req.auth.userId],
      )).rows[0];
      const plans = await loadPlans(c, null);
      const outstanding = plans.reduce((s, p) => s + p.balance_paise, 0);
      const overdue = plans.reduce((s, p) => s + (p.overdue_days > 0 ? p.due_now_paise : 0), 0);

      return {
        ...stats,
        // Rupees, kept for older clients.
        fees_collected: Math.round(stats.collected_total_paise / 100),
        outstanding_paise: outstanding,
        overdue_paise: overdue,
        admissions_by_month: admissionsByMonth.rows,
        collection_by_month: collectionByMonth.rows,
        leads_by_source: leadsBySource.rows,
        leads_by_stage: leadsByStage.rows.map((x) => ({ ...x, label: LEAD_STAGES[x.stage] ?? String(x.stage) })),
        follow_ups: followUps.rows,
        recent_payments: recentPayments.rows,
        latest_students: latestStudents.rows,
        attendance_today: attendance,
        my_tasks: myTasks.rows,
        tasks: taskCounts,
        today,
      };
    });
    res.json(out);
  }));

  // The signed-in institute's display name, for the sidebar.
  r.get('/api/institute', authenticated, READ, route(async (req, res) => {
    const row = await asInstitute(req.auth.instituteId, async (c) =>
      (await c.query('select id, name from institutes where id = $1', [req.auth.instituteId])).rows[0]);
    res.json({ id: req.auth.instituteId, name: row?.name ?? null });
  }));

  return r;
}
