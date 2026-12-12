// Tasks: to-dos with due dates, priority and an assignee, optionally linked to a lead or student.
import { api, cached, invalidate, qs } from '../api.js';
import { addDays, badge, button, clear, confirmBox, empty, field, grid, h, icon, modal, relDay, stat, toast, today } from '../ui.js';

export const PRIORITIES = ['Low', 'Normal', 'High'];
const priorityTone = { High: 'bad', Normal: 'neutral', Low: 'muted' };

/** Active team members as [user_id, name] options, for the assignee picker. */
async function memberOptions() {
  const team = await cached('/api/team');
  return team.members.filter((m) => m.is_active).map((m) => [m.user_id, m.is_me ? `${m.full_name || m.email} (me)` : m.full_name || m.email]);
}

function dueBadge(t) {
  if (t.done_at) return badge('Done', 'ok');
  if (!t.due_date) return null;
  const d = today();
  return badge(relDay(t.due_date), t.due_date < d ? 'bad' : t.due_date === d ? 'warn' : 'neutral');
}

/**
 * Add or edit a task. preset may carry lead_id / student_id (with lead_name / student_name)
 * and assigned_to. Resolves true when saved or deleted.
 */
export async function openTaskForm(ctx, task, preset = {}) {
  const editing = Boolean(task?.id);
  const t = { priority: 'Normal', assigned_to: ctx.user.id, ...preset, ...task };
  const members = await memberOptions();
  const due = field({ label: 'Due date', name: 'due_date', type: 'date', value: t.due_date ?? (editing ? '' : today()) });
  const dueInput = due.querySelector('input');
  const chip = (n, label) => h('button', { type: 'button', class: 'chip', onClick: () => { dueInput.value = addDays(today(), n); } }, label);
  const linked = t.lead_name || t.student_name;
  let deleted = false;
  const saved = await modal({
    title: editing ? 'Edit task' : 'Add task', submitLabel: editing ? 'Save' : 'Add task',
    body: h('div', null,
      grid(
        field({ label: 'What needs doing', name: 'title', value: t.title, required: true, max: 200, wide: true, placeholder: 'e.g. Call back about the evening batch' }),
        h('div', { class: 'field' }, due, h('div', { class: 'chips' }, chip(0, 'Today'), chip(1, 'Tomorrow'), chip(7, 'Next week'))),
        field({ label: 'Priority', name: 'priority', type: 'select', value: t.priority, options: PRIORITIES }),
        field({ label: 'Assigned to', name: 'assigned_to', type: 'select', value: t.assigned_to || '', options: [['', 'Nobody yet'], ...members] }),
        linked ? h('div', { class: 'field' }, h('span', null, 'Linked to'), h('p', { class: 'muted' }, t.lead_name ? `Lead: ${t.lead_name}` : `Student: ${t.student_name}`)) : null,
        field({ label: 'Notes', name: 'notes', type: 'textarea', value: t.notes, wide: true, max: 2000 }),
      ),
      editing && (ctx.can.admin || task.created_by === ctx.user.id)
        ? h('p', null, button('Delete task', { variant: 'ghost danger-text', onClick: async (e) => {
          if (!(await confirmBox('Delete this task?', 'It will be removed for everyone.', 'Delete'))) return;
          await api.del(`/api/tasks/${task.id}`);
          deleted = true;
          e.target.closest('dialog')?.querySelector('.modal-head .icon-btn')?.click();
        } }, 'trash'))
        : null),
    onSubmit: async (v) => {
      const payload = { title: v.title, notes: v.notes || null, due_date: v.due_date || null, priority: v.priority, assigned_to: v.assigned_to || null };
      if (!editing) { if (t.lead_id) payload.lead_id = t.lead_id; if (t.student_id) payload.student_id = t.student_id; }
      if (editing) await api.patch(`/api/tasks/${task.id}`, payload); else await api.post('/api/tasks', payload);
      toast(editing ? 'Task updated' : 'Task added');
    },
  });
  if (deleted) toast('Task deleted');
  return saved || deleted;
}

async function toggleDone(t, done) {
  await api.patch(`/api/tasks/${t.id}`, { done });
  toast(done ? 'Marked done' : 'Reopened');
}

/** One task row; used on the Tasks page and on lead / student pages. */
export function taskRow(ctx, t, reload, { showLink = true } = {}) {
  const box = h('input', { type: 'checkbox', checked: Boolean(t.done_at), disabled: !ctx.can.write, 'aria-label': t.done_at ? 'Mark not done' : 'Mark done',
    onChange: async (e) => { try { await toggleDone(t, e.target.checked); reload(); } catch (err) { e.target.checked = !e.target.checked; toast(err.message, 'bad'); } } });
  const link = showLink && (t.lead_id ? h('a', { href: `#/leads/${t.lead_id}` }, `Lead: ${t.lead_name}`)
    : t.student_id ? h('a', { href: `#/students/${t.student_id}` }, `Student: ${t.student_name}`) : null);
  return h('li', { class: `task${t.done_at ? ' done' : ''}` },
    box,
    h('div', { class: 'task-main' },
      ctx.can.write
        ? h('button', { type: 'button', class: 'task-title', onClick: async () => { if (await openTaskForm(ctx, t)) reload(); } }, t.title)
        : h('span', { class: 'task-title' }, t.title),
      h('div', { class: 'task-meta' },
        dueBadge(t),
        t.priority !== 'Normal' ? badge(t.priority, priorityTone[t.priority]) : null,
        h('small', null, t.assigned_to_name ? `→ ${t.assigned_to_name}` : 'Unassigned'),
        link || null,
        t.done_at ? h('small', null, `done by ${t.done_by_name || 'someone'}`) : null)));
}

/** A card listing a lead's or a student's tasks, with "Add task". */
export async function taskCard(ctx, preset) {
  const card = h('section', { class: 'card' });
  const key = preset.lead_id ? { lead_id: preset.lead_id } : { student_id: preset.student_id };
  async function load() {
    const data = await api.get(`/api/tasks${qs({ view: 'all', ...key })}`);
    clear(card,
      h('div', { class: 'card-head' }, h('h3', null, 'Tasks'),
        ctx.can.write ? button('Add task', { variant: 'small', onClick: async () => { if (await openTaskForm(ctx, null, preset)) await load(); } }, 'plus') : null),
      data.rows.length ? h('ul', { class: 'task-list' }, data.rows.map((t) => taskRow(ctx, t, () => void load(), { showLink: false }))) : h('p', { class: 'muted' }, 'No tasks yet.'));
  }
  await load();
  return card;
}

export async function tasksView(ctx) {
  const q = ctx.query;
  const state = { view: q.get('view') || 'open', who: q.get('who') || 'me', due: q.get('due') || '', q: q.get('q') || '' };
  ctx.header('Tasks', 'Follow-ups and to-dos for you and your team.', ctx.can.write ? [
    button('Add task', { variant: 'primary', onClick: async () => { if (await openTaskForm(ctx, null)) void load(); } }, 'plus'),
  ] : []);

  const seg = (key, options) => h('div', { class: 'seg', role: 'group' }, options.map(([v, l]) => h('button', {
    type: 'button', class: state[key] === v ? 'on' : '', 'aria-pressed': String(state[key] === v),
    onClick: (e) => { state[key] = v; for (const b of e.currentTarget.parentElement.children) { const on = b === e.currentTarget; b.classList.toggle('on', on); b.setAttribute('aria-pressed', String(on)); } void load(); },
  }, l)));
  const search = h('input', { type: 'search', value: state.q, placeholder: 'Search tasks', 'aria-label': 'Search tasks' });
  let timer;
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => { state.q = search.value.trim(); void load(); }, 300); });

  const stats = h('div', { class: 'stats compact' });
  const list = h('div');
  ctx.el.append(stats,
    h('div', { class: 'toolbar' },
      h('label', { class: 'search' }, icon('search', 16), search),
      seg('who', [['me', 'Mine'], ['all', 'Everyone'], ['unassigned', 'Unassigned']]),
      seg('due', [['', 'Any time'], ['overdue', 'Overdue'], ['today', 'Today'], ['upcoming', 'Upcoming']]),
      seg('view', [['open', 'Open'], ['done', 'Done'], ['all', 'All']])),
    list);

  async function load() {
    history.replaceState(null, '', `#/tasks${qs({ view: state.view === 'open' ? '' : state.view, who: state.who === 'me' ? '' : state.who, due: state.due, q: state.q })}`);
    const data = await api.get(`/api/tasks${qs(state)}`);
    clear(stats,
      stat('Open', String(data.counts.open)),
      stat('Overdue', String(data.counts.overdue), null, data.counts.overdue ? 'bad' : ''),
      stat('Due today', String(data.counts.due_today), null, data.counts.due_today ? 'warn' : ''),
      stat('Assigned to me', String(data.counts.mine)));
    clear(list, data.rows.length
      ? h('section', { class: 'card' }, h('ul', { class: 'task-list' }, data.rows.map((t) => taskRow(ctx, t, () => { invalidate('/api/dashboard'); void load(); }))))
      : empty(state.view === 'done' ? 'Nothing done yet' : 'No tasks here', state.who === 'me' ? 'Tasks assigned to you show up here.' : null));
  }
  await load();
}
