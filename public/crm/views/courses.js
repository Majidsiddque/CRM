import { api, invalidate } from '../api.js';
import { badge, button, confirmBox, date, empty, field, grid, h, modal, money, table, toast, toPaise } from '../ui.js';

export async function coursesView(ctx) {
  const [courses, batches] = await Promise.all([api.get('/api/courses'), api.get('/api/batches')]);
  const reload = () => { invalidate('/api/courses'); invalidate('/api/batches'); ctx.refresh(); };
  ctx.header('Courses & batches', 'What you teach, when, and how full each batch is.', [
    ctx.can.write && courses.rows.length ? button('Add batch', { onClick: () => batchForm(courses.rows, null, reload) }, 'plus') : null,
    ctx.can.admin ? button('Add course', { variant: 'primary', onClick: () => courseForm(null, reload) }, 'plus') : null,
  ].filter(Boolean));

  if (!courses.rows.length) {
    ctx.el.append(empty('No courses yet', 'Add your first course to start enrolling students.', ctx.can.admin ? button('Add course', { variant: 'primary', onClick: () => courseForm(null, reload) }, 'plus') : null));
    return;
  }

  const cards = h('div', { class: 'course-grid' }, courses.rows.map((c) => h('article', { class: `course${c.active === false ? ' inactive' : ''}` },
    h('div', { class: 'course-top' }, h('span', { class: 'course-icon', 'aria-hidden': 'true' }, c.icon || '📚'),
      h('div', null, h('h3', null, c.name), h('small', null, [c.duration, c.active === false ? 'Not taking admissions' : null].filter(Boolean).join(' · ') || 'Course'))),
    c.description ? h('p', null, c.description) : null,
    h('div', { class: 'course-meta' },
      h('span', null, h('b', null, c.fee_paise != null ? money(c.fee_paise) : c.fees || '—'), h('small', null, 'fee')),
      h('a', { href: `#/students?course=${encodeURIComponent(c.name)}` }, h('b', null, String(c.students_count)), h('small', null, 'students')),
      h('span', null, h('b', null, String(c.batches_count)), h('small', null, 'batches'))),
    ctx.can.admin ? h('div', { class: 'course-actions' },
      button('Edit', { variant: 'ghost', onClick: () => courseForm(c, reload) }, 'edit'),
      ctx.can.write ? button('Add batch', { variant: 'ghost', onClick: () => batchForm(courses.rows, { course_id: c.id }, reload) }, 'plus') : null) : null)));

  const batchTable = h('section', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', null, 'Batches')), table({
    rows: batches.rows, emptyText: 'No batches yet. Add one to group students by timing.',
    onRow: ctx.can.write ? (b) => batchForm(courses.rows, b, reload) : undefined,
    columns: [
      { label: 'Batch', render: (b) => h('b', null, b.name) },
      { label: 'Course', render: (b) => b.course_name },
      { label: 'Timing', render: (b) => b.timing || '—' },
      { label: 'Starts', render: (b) => date(b.start_date) || '—' },
      { label: 'Students', render: (b) => {
        const full = b.capacity && b.students_count >= b.capacity;
        return h('span', null, `${b.students_count}${b.capacity ? ` / ${b.capacity}` : ''} `, full ? badge('Full', 'bad') : null);
      } },
    ],
  }));

  ctx.el.append(cards, batchTable);
}

async function courseForm(c, done) {
  const editing = Boolean(c);
  const ICONS = ['📚', '💻', '🧪', '📐', '🎨', '🗣️', '📊', '🔐', '🧠', '🎵', '⚖️', '🩺'];
  await modal({
    title: editing ? `Edit ${c.name}` : 'Add course', submitLabel: editing ? 'Save' : 'Add course',
    body: grid(
      field({ label: 'Course name', name: 'name', value: c?.name, required: true, max: 100 }),
      field({ label: 'Icon', name: 'icon', type: 'select', value: c?.icon || '📚', options: ICONS }),
      field({ label: 'Fee (₹)', name: 'fee', value: c?.fee_paise != null ? String(c.fee_paise / 100) : '', inputmode: 'decimal', hint: 'Used to pre-fill fee plans' }),
      field({ label: 'Duration', name: 'duration', value: c?.duration, placeholder: 'e.g. 6 months', max: 60 }),
      field({ label: 'Description', name: 'description', type: 'textarea', value: c?.description, wide: true, max: 2000 }),
      editing ? field({ label: 'Taking admissions', name: 'active', type: 'select', value: c.active === false ? 'no' : 'yes', options: [['yes', 'Yes'], ['no', 'No (hide from forms)']] }) : null,
    ),
    onSubmit: async (v) => {
      const fee = toPaise(v.fee);
      if (Number.isNaN(fee)) throw new Error('The fee is not a valid amount');
      const payload = { name: v.name, icon: v.icon, fee_paise: fee, duration: v.duration || null, description: v.description || null };
      if (editing) {
        if (v.name !== c.name && c.students_count && !(await confirmBox('Rename course?', `${c.students_count} students and their leads will move to "${v.name}".`, 'Rename', false))) return;
        await api.patch(`/api/courses/${c.id}`, { ...payload, active: v.active !== 'no' });
      } else {
        await api.post('/api/courses', payload);
      }
      toast(editing ? 'Course saved' : 'Course added');
      done();
    },
  });
}

async function batchForm(courses, b, done) {
  const editing = Boolean(b?.id);
  const ok = await modal({
    title: editing ? `Edit batch ${b.name}` : 'Add batch', submitLabel: editing ? 'Save' : 'Add batch',
    body: grid(
      editing ? null : field({ label: 'Course', name: 'course_id', type: 'select', value: b?.course_id, required: true, options: courses.map((c) => [c.id, c.name]) }),
      field({ label: 'Batch name', name: 'name', value: b?.name, required: true, placeholder: 'e.g. Morning A', max: 100 }),
      field({ label: 'Timing', name: 'timing', value: b?.timing, placeholder: 'e.g. Mon–Fri 7–9 AM', max: 100 }),
      field({ label: 'Start date', name: 'start_date', type: 'date', value: b?.start_date ? String(b.start_date).slice(0, 10) : '' }),
      field({ label: 'Seats', name: 'capacity', type: 'number', min: 1, value: b?.capacity ?? '' }),
    ),
    onSubmit: async (v) => {
      const payload = { name: v.name, timing: v.timing || null, start_date: v.start_date || null, capacity: v.capacity ? Number(v.capacity) : null };
      if (editing) await api.patch(`/api/batches/${b.id}`, payload);
      else await api.post('/api/batches', { ...payload, course_id: v.course_id });
      toast(editing ? 'Batch saved' : 'Batch added');
      done();
    },
  });
  return ok;
}
