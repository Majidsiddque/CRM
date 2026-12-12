import { api } from '../api.js';
import { openLeadForm, openStudentForm, pickStudentThenPay, statusTone } from '../forms.js';
import { badge, bars, button, columns, date, empty, h, money, moneyShort, relDay, stat } from '../ui.js';
import { taskRow } from './tasks.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function greeting() {
  const hour = new Date(Date.now() + 330 * 60_000).getUTCHours();
  return hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
}

export async function dashboardView(ctx) {
  const d = await api.get('/api/dashboard');
  const first = String(ctx.user.fullName || '').split(' ')[0];
  ctx.header(`${greeting()}${first ? `, ${first}` : ''}`, 'Here is how your institute is doing today.',
    ctx.can.write ? [
      button('Add lead', { onClick: () => openLeadForm((l) => ctx.go(`#/leads/${l.id}`)) }, 'plus'),
      button('Add student', { onClick: () => openStudentForm((s) => ctx.go(`#/students/${s.id}`)) }, 'plus'),
      button('Collect fee', { variant: 'primary', onClick: () => pickStudentThenPay(ctx.go) }, 'fees'),
    ] : []);

  const card = (title, link, body) => h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', null, title), link ? h('a', { href: link[1] }, link[0]) : null), body);

  const followUps = d.follow_ups.length
    ? h('ul', { class: 'list' }, d.follow_ups.map((l) => h('li', null,
      h('a', { href: `#/leads/${l.id}`, class: 'list-main' }, h('b', null, l.name), h('small', null, [l.course, l.phone].filter(Boolean).join(' · '))),
      badge(relDay(l.next_follow_up), l.next_follow_up < d.today ? 'bad' : 'warn'))))
    : empty('No follow-ups due', 'You are all caught up.');

  const payments = d.recent_payments.length
    ? h('ul', { class: 'list' }, d.recent_payments.map((p) => h('li', null,
      h('a', { href: `#/receipts/${p.id}`, class: 'list-main' }, h('b', null, p.student_name), h('small', null, `#${p.receipt_no} · ${p.mode} · ${date(p.paid_on)}`)),
      h('b', { class: 'amount' }, money(p.amount_paise)))))
    : empty('No payments yet', 'Payments you record show up here.');

  const myTasks = d.my_tasks.length
    ? h('ul', { class: 'task-list' }, d.my_tasks.map((t) => taskRow(ctx, { ...t, assigned_to_name: 'me', lead_id: null, student_id: null }, () => ctx.refresh(), { showLink: false })))
    : empty('Nothing assigned to you', d.tasks.due ? `${d.tasks.due} team tasks are due.` : 'Tasks you are given show up here.');

  const latest = d.latest_students.length
    ? h('ul', { class: 'list' }, d.latest_students.map((s) => h('li', null,
      h('a', { href: `#/students/${s.id}`, class: 'list-main' }, h('b', null, s.name), h('small', null, [s.course, date(s.joined)].filter(Boolean).join(' · '))),
      badge(s.status, statusTone(s.status)))))
    : empty('No students yet');

  const collection = columns(d.collection_by_month.map((m) => ({ label: MONTHS[Number(m.month.slice(5, 7)) - 1], value: m.paise })), moneyShort);
  const admissions = columns(MONTHS.map((label, i) => ({ label, value: d.admissions_by_month.find((x) => x.month === i + 1)?.count ?? 0 })));

  ctx.el.append(
    h('div', { class: 'stats' },
      stat('Collected this month', money(d.collected_month_paise), `${money(d.collected_today_paise)} today`, 'pri'),
      stat('Fees outstanding', money(d.outstanding_paise), d.overdue_paise ? `${money(d.overdue_paise)} overdue` : 'Nothing overdue', d.overdue_paise ? 'bad' : ''),
      stat('Open leads', String(d.open_leads), `${d.leads_this_month} new this month`),
      stat('Follow-ups due', String(d.follow_ups_due), 'today and overdue', d.follow_ups_due ? 'warn' : ''),
      stat('Present today', `${d.attendance_today.present} / ${d.attendance_today.total}`,
        d.attendance_today.unmarked ? `${d.attendance_today.unmarked} not marked` : `${d.attendance_today.absent} absent`, d.attendance_today.unmarked ? 'warn' : ''),
      stat('Admissions this month', String(d.admissions_this_month), `${d.active_students} active students`),
    ),
    h('div', { class: 'cards' },
      card(`My tasks${d.tasks.mine ? ` (${d.tasks.mine})` : ''}`, ['All tasks', '#/tasks'], myTasks),
      card('Follow-ups due', ['All leads', '#/leads?due=today'], followUps),
      card('Recent payments', ['All payments', '#/fees?tab=payments'], payments),
      card('Fee collection (6 months)', null, collection),
      card('Lead pipeline', ['Open board', '#/leads'], bars(d.leads_by_stage.map((s) => ({ label: s.label, value: s.count })))),
      card('Leads by source (90 days)', null, bars(d.leads_by_source.map((s) => ({ label: s.source, value: s.count })))),
      card('Admissions this year', null, admissions),
      card('Latest students', ['All students', '#/students'], latest),
    ),
  );
}
