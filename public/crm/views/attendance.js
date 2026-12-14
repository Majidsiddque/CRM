// Attendance: the daily register (machine punches + manual marks) and attendance machines.
import { api, cached, invalidate, qs } from '../api.js';
import { addDays, avatar, badge, button, clear, confirmBox, dateTime, empty, field, grid, h, icon, modal, stat, table, toast, today } from '../ui.js';

export const ATTENDANCE_STATUSES = ['Present', 'Late', 'Absent', 'Leave'];
export const attendanceTone = { Present: 'ok', Late: 'warn', Absent: 'bad', Leave: 'info' };
const SHORT = { Present: 'P', Late: 'L', Absent: 'A', Leave: 'Lv' };

function longDate(iso) {
  return new Date(`${iso}T00:00:00Z`).toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' });
}

export async function attendanceView(ctx) {
  const q = ctx.query;
  const state = { date: q.get('date') || today(), batch_id: q.get('batch_id') || '' };
  if (state.date > today()) state.date = today();
  const batches = await cached('/api/batches');
  const data = await api.get(`/api/attendance${qs(state)}`);
  const changes = new Map(); // student_id -> status | null
  const go = (patch) => ctx.go(`#/attendance${qs({ ...state, ...patch, date: (patch.date ?? state.date) === today() ? '' : patch.date ?? state.date })}`);

  const save = button('Save attendance', { variant: 'primary', disabled: true, onClick: () => void saveAll() }, 'check');
  ctx.header('Attendance', longDate(state.date), ctx.can.write ? [save] : []);

  const dateInput = h('input', { type: 'date', value: state.date, max: today(), 'aria-label': 'Date', onChange: (e) => { if (e.target.value) go({ date: e.target.value }); } });
  const batchSelect = h('select', { 'aria-label': 'Batch', onChange: (e) => go({ batch_id: e.target.value }) },
    h('option', { value: '' }, 'All batches'),
    batches.rows.map((b) => h('option', { value: b.id, selected: b.id === state.batch_id }, `${b.name} · ${b.course_name}`)));
  const toolbar = h('div', { class: 'toolbar' },
    h('div', { class: 'day-nav' },
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Previous day', onClick: () => go({ date: addDays(state.date, -1) }) }, icon('back', 16)),
      dateInput,
      h('button', { type: 'button', class: 'icon-btn flip', 'aria-label': 'Next day', disabled: state.date >= today(), onClick: () => go({ date: addDays(state.date, 1) }) }, icon('back', 16)),
      state.date !== today() ? button('Today', { variant: 'small', onClick: () => go({ date: today() }) }) : null),
    batchSelect,
    h('span', { class: 'grow' }),
    ctx.can.write && data.rows.length ? button('Mark the rest present', { onClick: () => markRest() }) : null);

  const t = data.totals;
  const stats = h('div', { class: 'stats compact' },
    stat('Present', String(t.present + t.late), t.late ? `${t.late} late` : `of ${t.total}`, 'ok-tone'),
    stat('Absent', String(t.absent), null, t.absent ? 'bad' : ''),
    stat('On leave', String(t.leave)),
    stat('Not marked', String(t.unmarked), null, t.unmarked ? 'warn' : ''));

  const rows = new Map();
  function statusButtons(s) {
    const current = () => (changes.has(s.id) ? changes.get(s.id) : s.mark ?? null);
    const wrap = h('div', { class: 'seg att-seg', role: 'group', 'aria-label': `Attendance for ${s.name}` });
    const paint = () => {
      const cur = current();
      // With no mark, a punch counts as Present: show that softly so it reads as automatic.
      const auto = cur === null && s.punches > 0 ? 'Present' : null;
      for (const b of wrap.children) {
        const on = b.dataset.v === cur;
        b.className = on ? `on t-${attendanceTone[b.dataset.v]}` : b.dataset.v === auto ? 'auto' : '';
        b.title = b.dataset.v === auto ? 'Present (from the machine)' : b.dataset.v;
        b.setAttribute('aria-pressed', String(on));
      }
    };
    for (const v of ATTENDANCE_STATUSES) {
      wrap.append(h('button', { type: 'button', title: v, dataset: { v }, onClick: () => {
        const next = current() === v ? null : v;
        if (next === (s.mark ?? null)) changes.delete(s.id); else changes.set(s.id, next);
        paint();
        save.disabled = changes.size === 0;
        save.lastChild.textContent = changes.size ? `Save attendance (${changes.size})` : 'Save attendance';
      } }, h('span', { class: 'long' }, v), h('span', { class: 'short' }, SHORT[v])));
    }
    paint();
    rows.set(s.id, paint);
    return wrap;
  }

  function markRest() {
    for (const s of data.rows) {
      if (!s.status && !changes.has(s.id)) changes.set(s.id, 'Present');
      rows.get(s.id)?.();
    }
    save.disabled = changes.size === 0;
    save.lastChild.textContent = changes.size ? `Save attendance (${changes.size})` : 'Save attendance';
    if (!changes.size) toast('Everyone is already marked');
  }

  async function saveAll() {
    if (!changes.size) return;
    save.disabled = true;
    try {
      await api.put('/api/attendance', { date: state.date, marks: [...changes].map(([student_id, status]) => ({ student_id, status })) });
      toast(`Saved ${changes.size} mark${changes.size === 1 ? '' : 's'}`);
      invalidate('/api/dashboard');
      ctx.refresh();
    } catch (error) {
      toast(error.message, 'bad');
      save.disabled = false;
    }
  }

  const register = data.rows.length
    ? h('section', { class: 'card flush' }, h('ul', { class: 'register' }, data.rows.map((s) => h('li', null,
      avatar(s.name),
      h('div', { class: 'reg-main' },
        h('a', { href: `#/students/${s.id}` }, h('b', null, s.name)),
        h('small', null, [s.batch_name || s.course, s.attendance_pin ? `PIN ${s.attendance_pin}` : null].filter(Boolean).join(' · '))),
      h('div', { class: 'reg-punch' }, s.punches
        ? h('small', null, icon('check', 14), s.punches > 1 ? ` In ${s.first_in} · Out ${s.last_out}` : ` In ${s.first_in}`)
        : h('small', { class: 'muted' }, s.attendance_pin ? 'No punch' : ''),
      s.mark && s.marked_by_name ? h('small', { class: 'muted block' }, `Marked by ${s.marked_by_name}`) : null),
      ctx.can.write ? statusButtons(s) : (s.status ? badge(s.status, attendanceTone[s.status]) : badge('Not marked', 'muted'))))))
    : empty('No active students', state.batch_id ? 'Nobody active in this batch.' : 'Active students show up here for marking.');

  ctx.el.append(stats, toolbar, register);

  if (data.unknown_pins.length && ctx.can.write) {
    ctx.el.append(h('section', { class: 'card' },
      h('h3', null, 'Punches from PINs not linked to a student'),
      h('p', { class: 'muted' }, 'Set the PIN on the student\'s profile (Edit → More details → Attendance machine PIN) to match them.'),
      h('div', { class: 'chips' }, data.unknown_pins.map((p) => badge(`PIN ${p.pin} · ${p.first_in}${p.punches > 1 ? ` · ${p.punches} punches` : ''}`, 'neutral')))));
  }
  ctx.el.append(await machinesCard(ctx, data.devices));
}

async function machinesCard(ctx, count) {
  const card = h('section', { class: 'card' });
  async function load() {
    const devices = await api.get('/api/attendance/devices');
    clear(card,
      h('div', { class: 'card-head' }, h('h3', null, 'Attendance machines'),
        ctx.can.admin ? button('Link a machine', { variant: 'small', onClick: async () => { if (await linkMachine()) await load(); } }, 'plus') : null),
      devices.length
        ? table({
          rows: devices,
          columns: [
            { label: 'Machine', render: (d) => h('span', null, h('b', null, d.name), h('small', { class: 'block' }, `Serial ${d.serial}`)) },
            { label: 'Last punch received', render: (d) => (d.last_punch_at ? dateTime(d.last_punch_at) : 'Never') },
            { label: 'Punches today', class: 'num', render: (d) => String(d.punches_today) },
            ...(ctx.can.admin ? [{ label: '', render: (d) => button('Unlink', { variant: 'small ghost', onClick: async (e) => {
              e.stopPropagation();
              if (!(await confirmBox(`Unlink ${d.name}?`, 'Its punches will stop showing in your register. Manual marks are kept.', 'Unlink'))) return;
              await api.del(`/api/attendance/devices/${d.id}`);
              toast('Machine unlinked');
              ctx.refresh();
            } }) }] : []),
          ],
        })
        : h('p', { class: 'muted' }, count
          ? ''
          : 'No machine linked. You can mark attendance by hand above, or link a biometric machine so punches fill the register automatically.'));
  }
  await load();
  return card;
}

async function linkMachine() {
  return modal({
    title: 'Link an attendance machine', submitLabel: 'Link machine',
    body: h('div', null,
      h('p', { class: 'muted' }, `In the machine's network settings (Cloud / ADMS server), set the server address to ${location.host} so it sends punches here. Then enter its serial number below; it is on the machine's label and in System info.`),
      grid(
        field({ label: 'Serial number', name: 'serial', required: true, max: 100, pattern: '[A-Za-z0-9._-]{3,100}', msg: 'The serial number is 3-100 letters, digits, dots or dashes.' }),
        field({ label: 'Name', name: 'name', placeholder: 'e.g. Front desk', max: 100 }))),
    onSubmit: async (v) => {
      await api.post('/api/attendance/devices', { serial: v.serial, name: v.name || null });
      toast('Machine linked');
    },
  });
}

/** Attendance summary card for a student's profile (last 30 days). */
export async function studentAttendanceCard(id) {
  const data = await api.get(`/api/attendance/students/${id}?days=30`);
  const s = data.summary;
  const days = [...data.days].reverse();
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h3', null, 'Attendance · last 30 days'),
      h('a', { href: '#/attendance' }, 'Register')),
    s.recorded
      ? h('div', null,
        h('div', { class: 'att-summary' },
          h('b', { class: 'att-pct' }, s.percent === null ? '—' : `${s.percent}%`),
          h('small', { class: 'muted' }, `${s.present} present · ${s.late} late · ${s.absent} absent · ${s.leave} leave`)),
        h('div', { class: 'att-days', role: 'list' }, days.map((d) => h('span', {
          role: 'listitem', class: `att-day ${d.status ? `t-${attendanceTone[d.status]}` : ''}`,
          title: `${d.date}: ${d.status || 'no record'}${d.first_in ? ` (in ${d.first_in})` : ''}`,
        }))))
      : h('p', { class: 'muted' }, data.pin ? 'No attendance recorded in the last 30 days.' : 'No attendance yet. Mark it in the register, or set an attendance machine PIN on this profile.'));
}
