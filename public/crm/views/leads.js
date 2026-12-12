import { api, invalidate, qs } from '../api.js';
import {
  LEAD_SOURCES, LEAD_STAGES, cleanStudent, feePlanEditor, leadFields, linkCourseFee, openLeadForm, studentFields,
} from '../forms.js';
import {
  addDays, avatar, badge, button, clear, confirmBox, date, dateTime, empty, field, grid, h, icon, modal, phoneDigits,
  relDay, section, table, toast, today,
} from '../ui.js';

import { taskCard } from './tasks.js';

const stageTone = ['info', 'warn', 'pri', 'ok'];
const ACTIVITY_LABELS = { note: 'Note', call: 'Call', whatsapp: 'WhatsApp', visit: 'Visit', stage: 'Update', follow_up: 'Follow-up' };

function followBadge(lead) {
  if (lead.lost_at) return badge('Lost', 'muted');
  if (lead.stage === 3) return badge('Admitted', 'ok');
  if (!lead.next_follow_up) return badge('No follow-up', 'muted');
  const t = today();
  return badge(relDay(lead.next_follow_up), lead.next_follow_up < t ? 'bad' : lead.next_follow_up === t ? 'warn' : 'neutral');
}

function contactButtons(lead) {
  if (!lead.phone) return null;
  const digits = phoneDigits(lead.phone);
  return h('span', { class: 'contact-btns' },
    h('a', { class: 'icon-btn', href: `tel:+${digits}`, title: `Call ${lead.phone}`, 'aria-label': `Call ${lead.name}` }, icon('phone', 16)),
    h('a', { class: 'icon-btn wa', href: `https://wa.me/${digits}`, target: '_blank', rel: 'noopener', title: 'WhatsApp', 'aria-label': `WhatsApp ${lead.name}` }, icon('chat', 16)));
}

// ---------------------------------------------------------------- list / board
export async function leadsView(ctx) {
  const q = ctx.query;
  const state = {
    mode: q.get('mode') || localStorage.getItem('crm.leads.mode') || 'board',
    view: q.get('view') || 'open', due: q.get('due') || '', source: q.get('source') || '', q: q.get('q') || '',
  };
  ctx.header('Leads', 'Every enquiry, from first call to admission.',
    ctx.can.write ? [button('Add lead', { variant: 'primary', onClick: () => openLeadForm((l) => ctx.go(`#/leads/${l.id}`)) }, 'plus')] : []);

  const results = h('div');
  const sync = () => {
    const params = { mode: state.mode !== 'board' ? state.mode : '', view: state.view !== 'open' ? state.view : '', due: state.due, source: state.source, q: state.q };
    history.replaceState(null, '', `#/leads${qs(params)}`);
  };
  const seg = (name, options) => h('div', { class: 'seg', role: 'group' }, options.map(([v, l]) => h('button', {
    type: 'button', class: state[name] === v ? 'on' : '', 'aria-pressed': String(state[name] === v),
    onClick: (e) => { state[name] = v; for (const b of e.currentTarget.parentElement.children) { b.classList.toggle('on', b === e.currentTarget); b.setAttribute('aria-pressed', String(b === e.currentTarget)); } if (name === 'mode') localStorage.setItem('crm.leads.mode', v); void load(); },
  }, l)));
  const search = h('input', { type: 'search', value: state.q, placeholder: 'Search name, phone, course', 'aria-label': 'Search leads' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.q = search.value.trim(); void load(); }, 300); });
  const source = h('select', { 'aria-label': 'Source', onChange: (e) => { state.source = e.target.value; void load(); } },
    [['', 'All sources'], ...LEAD_SOURCES.map((s) => [s, s])].map(([v, l]) => h('option', { value: v, selected: v === state.source }, l)));

  ctx.el.append(h('div', { class: 'toolbar' },
    h('label', { class: 'search' }, icon('search', 16), search),
    seg('view', [['open', 'Open'], ['won', 'Admitted'], ['lost', 'Lost'], ['all', 'All']]),
    seg('due', [['', 'Any time'], ['today', 'Due today'], ['overdue', 'Overdue']]),
    source,
    h('span', { class: 'grow' }),
    seg('mode', [['board', 'Board'], ['list', 'List']])), results);

  async function load() {
    sync();
    const data = await api.get(`/api/enquiries${qs({ view: state.mode === 'board' && state.view === 'open' ? 'all' : state.view, due: state.due, source: state.source, q: state.q })}`);
    let rows = data.rows;
    if (state.mode === 'board') {
      if (state.view === 'open') rows = rows.filter((r) => !r.lost_at);
      clear(results, board(rows));
    } else {
      clear(results, table({
        rows, onRow: (l) => ctx.go(`#/leads/${l.id}`), emptyText: 'No leads match these filters.',
        columns: [
          { label: 'Name', render: (l) => h('span', { class: 'who' }, avatar(l.name), h('span', null, h('b', null, l.name), h('small', null, l.phone || l.email || ''))) },
          { label: 'Course', render: (l) => l.course },
          { label: 'Source', render: (l) => l.source },
          { label: 'Stage', render: (l) => (l.lost_at ? badge('Lost', 'muted') : badge(LEAD_STAGES[l.stage], stageTone[l.stage])) },
          { label: 'Follow-up', render: followBadge },
          { label: 'Added', render: (l) => date(String(l.created_at).slice(0, 10)) },
        ],
      }));
    }
  }

  function board(rows) {
    const cols = LEAD_STAGES.map((label, stage) => {
      const items = rows.filter((r) => r.stage === stage);
      return h('section', { class: 'lane', 'aria-label': label },
        h('header', null, h('b', null, label), h('span', { class: 'count' }, String(items.length))),
        items.length ? items.slice(0, 200).map((l) => h('a', { class: `lead-card${l.lost_at ? ' lost' : ''}`, href: `#/leads/${l.id}` },
          h('div', { class: 'lead-card-top' }, h('b', null, l.name), followBadge(l)),
          h('small', null, l.course),
          h('div', { class: 'lead-card-foot' }, h('span', { class: 'src' }, l.source), l.phone ? h('span', null, l.phone) : null)))
          : h('p', { class: 'lane-empty' }, 'No leads'));
    });
    return h('div', { class: 'board' }, cols);
  }

  await load();
}

// ---------------------------------------------------------------- one lead
export async function leadDetailView(ctx) {
  const lead = await api.get(`/api/enquiries/${encodeURIComponent(ctx.params.id)}`);
  const reload = () => ctx.refresh();
  const open = !lead.lost_at && lead.stage < 3;

  const actions = [];
  if (ctx.can.write) {
    if (open) {
      actions.push(button('Admit as student', { variant: 'primary', onClick: () => convert(ctx, lead) }, 'check'));
      actions.push(button('Mark lost', { onClick: () => markLost(lead, reload) }));
    }
    if (lead.lost_at) actions.push(button('Reopen', { onClick: async () => { await api.post(`/api/enquiries/${lead.id}/reopen`); toast('Lead reopened'); reload(); } }));
    actions.push(button('Edit', { onClick: () => editLead(lead, reload) }, 'edit'));
  }
  if (ctx.can.admin) {
    actions.push(button('Delete', {
      variant: 'ghost danger', onClick: async () => {
        if (!(await confirmBox('Delete lead?', `${lead.name} and its activity history will be removed.`, 'Delete'))) return;
        await api.del(`/api/enquiries/${lead.id}`); toast('Lead deleted'); ctx.go('#/leads');
      },
    }, 'trash'));
  }
  ctx.header(lead.name, `${lead.course} · ${lead.source} · added ${date(String(lead.created_at).slice(0, 10))}`, actions, '#/leads');

  // Stage stepper
  const stepper = h('ol', { class: 'stepper' }, LEAD_STAGES.map((label, i) => {
    const cls = lead.lost_at ? (i === lead.stage ? 'lost' : '') : i < lead.stage ? 'done' : i === lead.stage ? 'current' : '';
    const canSet = ctx.can.write && open && i !== lead.stage && i < 3;
    return h('li', { class: cls }, canSet
      ? h('button', { type: 'button', onClick: async () => { await api.patch(`/api/enquiries/${lead.id}`, { stage: i }); toast(`Moved to ${label}`); reload(); } }, label)
      : h('span', null, label));
  }));

  const info = h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', null, 'Contact'), contactButtons(lead)),
    h('dl', { class: 'facts' },
      h('dt', null, 'Phone'), h('dd', null, lead.phone || '—'),
      h('dt', null, 'Email'), h('dd', null, lead.email || '—'),
      h('dt', null, 'Course'), h('dd', null, lead.course),
      h('dt', null, 'Source'), h('dd', null, lead.source),
      h('dt', null, 'Follow-up'), h('dd', null, lead.next_follow_up ? `${date(lead.next_follow_up)} (${relDay(lead.next_follow_up)})` : '—'),
      lead.lost_at ? [h('dt', null, 'Lost because'), h('dd', null, lead.lost_reason || '—')] : null,
      lead.student_id ? [h('dt', null, 'Student'), h('dd', null, h('a', { href: `#/students/${lead.student_id}` }, 'Open student profile'))] : null),
    lead.notes ? h('p', { class: 'notes' }, lead.notes) : null);

  // Log activity
  let logForm = null;
  if (ctx.can.write && open) {
    const kind = h('select', { name: 'kind', 'aria-label': 'Activity type' }, ['call', 'whatsapp', 'visit', 'note'].map((k) => h('option', { value: k }, ACTIVITY_LABELS[k])));
    const note = h('textarea', { name: 'body', rows: 2, required: true, maxlength: 2000, placeholder: 'What happened? e.g. Spoke to father, wants evening batch' });
    const follow = h('input', { type: 'date', name: 'next_follow_up', value: lead.next_follow_up || addDays(today(), 2), 'aria-label': 'Next follow-up' });
    const quick = (n, label) => h('button', { type: 'button', class: 'chip', onClick: () => { follow.value = addDays(today(), n); } }, label);
    const err = h('p', { class: 'form-error', role: 'alert' });
    logForm = h('form', { class: 'card log-form', onSubmit: async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (!note.value.trim()) { err.textContent = 'Write a short note.'; return; }
      try {
        await api.post(`/api/enquiries/${lead.id}/activities`, { kind: kind.value, body: note.value.trim(), next_follow_up: follow.value || null });
        toast('Activity saved');
        reload();
      } catch (error) { err.textContent = error.message; }
    } },
    h('h3', null, 'Log activity'),
    h('div', { class: 'log-row' }, kind, note),
    h('div', { class: 'log-row' }, h('label', { class: 'inline' }, 'Next follow-up', follow), quick(1, 'Tomorrow'), quick(3, '3 days'), quick(7, '1 week'),
      h('span', { class: 'grow' }), h('button', { type: 'submit', class: 'btn primary' }, 'Save')), err);
  }

  const timeline = h('section', { class: 'card' }, h('h3', null, 'History'),
    lead.activities.length ? h('ol', { class: 'timeline' }, lead.activities.map((a) => h('li', { class: `t-${a.kind}` },
      h('div', { class: 't-head' }, badge(ACTIVITY_LABELS[a.kind] || a.kind, a.kind === 'stage' ? 'pri' : 'neutral'),
        h('small', null, `${a.created_by_name || 'System'} · ${dateTime(a.created_at)}`)),
      h('p', null, a.body)))) : empty('No activity yet'));

  const tasks = await taskCard(ctx, { lead_id: lead.id, lead_name: lead.name });
  ctx.el.append(stepper, h('div', { class: 'detail' }, h('div', { class: 'detail-side' }, info, tasks), h('div', { class: 'detail-main' }, logForm, timeline)));
}

async function editLead(lead, done) {
  await modal({
    title: 'Edit lead', body: await leadFields(lead),
    onSubmit: async (v) => {
      const payload = { ...v };
      for (const k of ['phone', 'email', 'notes', 'next_follow_up']) if (payload[k] === '') payload[k] = null;
      await api.patch(`/api/enquiries/${lead.id}`, payload);
      toast('Lead updated');
      done();
    },
  });
}

async function markLost(lead, done) {
  await modal({
    title: 'Mark lead as lost', submitLabel: 'Mark lost', danger: true,
    body: grid(field({ label: 'Reason', name: 'reason', type: 'select', options: ['Fees too high', 'Joined another institute', 'Not reachable', 'Not interested now', 'Location too far', 'Timing does not suit', 'Other'] }),
      field({ label: 'Details (optional)', name: 'details', max: 150 })),
    onSubmit: async (v) => {
      await api.post(`/api/enquiries/${lead.id}/lost`, { reason: v.details ? `${v.reason}: ${v.details}` : v.reason });
      toast('Marked lost');
      done();
    },
  });
}

async function convert(ctx, lead) {
  const editor = feePlanEditor({ optional: true });
  const body = h('div', null,
    h('p', { class: 'muted' }, 'Creates the student from this lead. Check the details, choose a batch and set up fees.'),
    await studentFields({ name: lead.name, phone: lead.phone, email: lead.email, course: lead.course, status: 'Active' }),
    section('Fee plan', h('p', { class: 'muted' }, 'Leave the total empty to add fees later.'), editor.node));
  queueMicrotask(() => { const f = body.closest('form'); if (f) void linkCourseFee(f, editor); });
  await modal({
    title: `Admit ${lead.name}`, submitLabel: 'Admit student', wide: true, body,
    onSubmit: async (v) => {
      const plan = editor.read();
      const student = await api.post(`/api/enquiries/${lead.id}/convert`, { ...cleanStudent(v), ...(plan ? { fee_plan: plan } : {}) });
      invalidate('/api/batches');
      toast(`${student.name} admitted 🎉`);
      ctx.go(`#/students/${student.id}`);
    },
  });
}
