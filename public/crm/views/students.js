import { api, cached, invalidate, qs } from '../api.js';
import {
  STUDENT_STATUSES, cleanStudent, feePlanEditor, openPaymentForm, openStudentForm, statusTone, studentFields,
} from '../forms.js';
import {
  avatar, badge, button, clear, confirmBox, date, empty, h, icon, modal, money, phoneDigits, relDay, table, toast,
} from '../ui.js';

import { studentAttendanceCard } from './attendance.js';
import { taskCard } from './tasks.js';

const instTone = { Paid: 'ok', 'Part paid': 'info', Due: 'warn', Overdue: 'bad', Upcoming: 'neutral' };

export async function studentsView(ctx) {
  const q = ctx.query;
  const state = { search: q.get('q') || '', status: q.get('status') || '', course: q.get('course') || '', dues: q.get('dues') === '1', page: 0 };
  ctx.header('Students', 'Profiles, batches and fee balances.', ctx.can.write ? [
    button('Add student', { variant: 'primary', onClick: () => openStudentForm((s) => ctx.go(`#/students/${s.id}`)) }, 'plus'),
  ] : []);

  const courses = await cached('/api/courses').catch(() => ({ rows: [] }));
  const results = h('div');
  const pager = h('div', { class: 'pager' });
  const search = h('input', { type: 'search', value: state.search, placeholder: 'Search name, phone, course, city', 'aria-label': 'Search students' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.search = search.value.trim(); state.page = 0; void load(); }, 300); });
  const select = (label, key, options) => h('select', { 'aria-label': label, onChange: (e) => { state[key] = e.target.value; state.page = 0; void load(); } },
    options.map(([v, l]) => h('option', { value: v, selected: v === state[key] }, l)));
  const dues = h('label', { class: 'check' }, h('input', { type: 'checkbox', checked: state.dues, onChange: (e) => { state.dues = e.target.checked; state.page = 0; void load(); } }), 'With fees due');

  ctx.el.append(h('div', { class: 'toolbar' },
    h('label', { class: 'search' }, icon('search', 16), search),
    select('Status', 'status', [['', 'All statuses'], ...STUDENT_STATUSES.map((s) => [s, s])]),
    select('Course', 'course', [['', 'All courses'], ...courses.rows.map((c) => [c.name, c.name])]),
    dues), results, pager);

  async function load() {
    history.replaceState(null, '', `#/students${qs({ q: state.search, status: state.status, course: state.course, dues: state.dues ? '1' : '' })}`);
    const pageSize = 25;
    const data = await api.get(`/api/students${qs({ search: state.search, status: state.status, course: state.course, dues: state.dues ? '1' : '', page: state.page, pageSize, sortBy: 'joined', sortOrder: 'desc' })}`);
    clear(results, table({
      rows: data.rows, onRow: (s) => ctx.go(`#/students/${s.id}`), emptyText: 'No students match these filters.',
      columns: [
        { label: 'Name', render: (s) => h('span', { class: 'who' }, avatar(s.name), h('span', null, h('b', null, s.name), h('small', null, s.phone || s.city || ''))) },
        { label: 'Course', render: (s) => h('span', null, s.course || '—', s.batch_name ? h('small', { class: 'block' }, s.batch_name) : null) },
        { label: 'Status', render: (s) => badge(s.status, statusTone(s.status)) },
        { label: 'Joined', render: (s) => date(s.joined) },
        { label: 'Balance', class: 'num', render: (s) => (s.balance_paise > 0 ? h('b', { class: 'due' }, money(s.balance_paise)) : h('span', { class: 'muted' }, '—')) },
      ],
    }));
    const pages = Math.max(1, Math.ceil(data.total / pageSize));
    clear(pager, h('span', null, `${data.total} student${data.total === 1 ? '' : 's'}`),
      pages > 1 ? [
        button('Previous', { disabled: state.page === 0, onClick: () => { state.page -= 1; void load(); } }),
        h('span', null, `Page ${state.page + 1} of ${pages}`),
        button('Next', { disabled: state.page >= pages - 1, onClick: () => { state.page += 1; void load(); } }),
      ] : null);
  }
  await load();
}

export async function studentDetailView(ctx) {
  const s = await api.get(`/api/students/${encodeURIComponent(ctx.params.id)}`);
  const reload = () => ctx.refresh();
  const actions = [];
  if (ctx.can.write) {
    actions.push(button('Collect fee', { variant: 'primary', onClick: () => openPaymentForm(s, s.fee_plans, (p) => ctx.go(`#/receipts/${p.id}`)) }, 'fees'));
    actions.push(button('Add fee plan', { onClick: () => addPlan(s, reload) }, 'plus'));
    actions.push(button('Edit', { onClick: () => editStudent(s, reload) }, 'edit'));
  }
  if (ctx.can.admin) {
    actions.push(button('Delete', {
      variant: 'ghost danger', onClick: async () => {
        if (!(await confirmBox('Delete student?', `${s.name} will be removed permanently. Students with fees on record cannot be deleted; mark them Inactive instead.`, 'Delete'))) return;
        await api.del(`/api/students/${s.id}`); invalidate('/api/batches'); toast('Student deleted'); ctx.go('#/students');
      },
    }, 'trash'));
  }
  ctx.header(s.name, [s.course, s.batch_name].filter(Boolean).join(' · ') || 'No course yet', actions, '#/students');

  const digits = phoneDigits(s.phone);
  const totals = s.fee_plans.reduce((t, p) => ({ net: t.net + p.net_paise, paid: t.paid + p.paid_paise, bal: t.bal + p.balance_paise, due: t.due + p.due_now_paise }), { net: 0, paid: 0, bal: 0, due: 0 });

  const profile = h('section', { class: 'card' },
    h('div', { class: 'profile-head' }, avatar(s.name), h('div', null, h('b', null, s.name), badge(s.status, statusTone(s.status))),
      s.phone ? h('span', { class: 'contact-btns' },
        h('a', { class: 'icon-btn', href: `tel:+${digits}`, 'aria-label': `Call ${s.name}` }, icon('phone', 16)),
        h('a', { class: 'icon-btn wa', href: `https://wa.me/${digits}`, target: '_blank', rel: 'noopener', 'aria-label': `WhatsApp ${s.name}` }, icon('chat', 16))) : null),
    h('dl', { class: 'facts' },
      ...[['Phone', s.phone], ['Email', s.email], ['Course', s.course], ['Batch', s.batch_name ? `${s.batch_name}${s.batch_timing ? ` (${s.batch_timing})` : ''}` : null],
        ['Joined', date(s.joined)], ['Date of birth', date(s.date_of_birth)], ['Parent / guardian', s.guardian_name], ['Guardian phone', s.guardian_phone],
        ['City', s.city], ['Address', s.address], ['Attendance PIN', s.attendance_pin]].flatMap(([k, v]) => [h('dt', null, k), h('dd', null, v || '—')]),
      s.lead ? [h('dt', null, 'Came from'), h('dd', null, h('a', { href: `#/leads/${s.lead.id}` }, `${s.lead.source} lead · ${date(s.lead.created_on)}`))] : null),
    s.notes ? h('p', { class: 'notes' }, s.notes) : null);

  const feeSummary = h('div', { class: 'stats compact' },
    h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Total fee'), h('b', { class: 'stat-value' }, money(totals.net))),
    h('div', { class: 'stat' }, h('span', { class: 'stat-label' }, 'Paid'), h('b', { class: 'stat-value' }, money(totals.paid))),
    h('div', { class: `stat ${totals.due ? 'bad' : ''}` }, h('span', { class: 'stat-label' }, 'Balance'), h('b', { class: 'stat-value' }, money(totals.bal)),
      totals.due ? h('small', null, `${money(totals.due)} due now`) : null));

  const plans = s.fee_plans.length ? s.fee_plans.map((p) => h('section', { class: 'card plan' },
    h('div', { class: 'card-head' }, h('h3', null, p.title),
      h('span', null, p.balance_paise === 0 ? badge('Fully paid', 'ok') : p.overdue_days ? badge(`Overdue ${p.overdue_days} days`, 'bad') : badge(`${money(p.balance_paise)} left`, 'warn'))),
    h('p', { class: 'muted' }, `Fee ${money(p.total_paise)}${p.discount_paise ? ` − discount ${money(p.discount_paise)}` : ''} = ${money(p.net_paise)} · paid ${money(p.paid_paise)}`),
    p.installments.length ? table({
      rows: p.installments,
      columns: [
        { label: 'Due date', render: (i) => h('span', null, date(i.due_date), i.status === 'Overdue' || i.status === 'Due' ? h('small', { class: 'block' }, relDay(i.due_date)) : null) },
        { label: 'Amount', class: 'num', render: (i) => money(i.amount_paise) },
        { label: 'Paid', class: 'num', render: (i) => money(i.paid_paise) },
        { label: 'Status', render: (i) => badge(i.status, instTone[i.status]) },
      ],
    }) : h('p', { class: 'muted' }, 'Payable in one go.'),
    ctx.can.admin && p.paid_paise === 0 ? h('div', { class: 'card-foot' }, button('Delete plan', {
      variant: 'ghost danger', onClick: async () => {
        if (!(await confirmBox('Delete fee plan?', `"${p.title}" has no payments and will be removed.`, 'Delete'))) return;
        await api.del(`/api/fee-plans/${p.id}`); toast('Fee plan deleted'); reload();
      },
    })) : null)) : [empty('No fees set up', 'Add a fee plan to track instalments and dues.', ctx.can.write ? button('Add fee plan', { onClick: () => addPlan(s, reload) }, 'plus') : null)];

  const payments = h('section', { class: 'card' }, h('h3', null, 'Payments'), table({
    rows: s.payments, emptyText: 'No payments yet.', onRow: (p) => ctx.go(`#/receipts/${p.id}`),
    columns: [
      { label: 'Receipt', render: (p) => `#${p.receipt_no}` },
      { label: 'Date', render: (p) => date(p.paid_on) },
      { label: 'For', render: (p) => p.fee_title || '—' },
      { label: 'Mode', render: (p) => [p.mode, p.reference].filter(Boolean).join(' · ') },
      { label: 'Amount', class: 'num', render: (p) => (p.voided_at ? h('s', { title: p.void_reason || '' }, money(p.amount_paise)) : h('b', null, money(p.amount_paise))) },
      { label: '', render: (p) => (p.voided_at ? badge('Voided', 'muted') : null) },
    ],
  }));

  const [attendance, tasks] = await Promise.all([studentAttendanceCard(s.id), taskCard(ctx, { student_id: s.id, student_name: s.name })]);
  ctx.el.append(h('div', { class: 'detail' },
    h('div', { class: 'detail-side' }, profile, attendance, tasks),
    h('div', { class: 'detail-main' }, feeSummary, ...plans, payments)));
}

async function editStudent(s, done) {
  await modal({
    title: `Edit ${s.name}`, wide: true, body: await studentFields(s),
    onSubmit: async (v) => {
      await api.patch(`/api/students/${s.id}`, cleanStudent(v));
      invalidate('/api/batches');
      toast('Student updated');
      done();
    },
  });
}

async function addPlan(s, done) {
  const editor = feePlanEditor({ title: s.course || '' });
  const courses = await cached('/api/courses').catch(() => ({ rows: [] }));
  const course = courses.rows.find((c) => c.name === s.course);
  if (course?.fee_paise) editor.setTotal(course.fee_paise);
  await modal({
    title: `Fee plan · ${s.name}`, submitLabel: 'Save fee plan', wide: true, body: editor.node,
    onSubmit: async () => {
      await api.post('/api/fee-plans', { student_id: s.id, ...editor.read() });
      toast('Fee plan added');
      done();
    },
  });
}

