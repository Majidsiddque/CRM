// Forms shared by several screens: lead, student, fee plan, payment.
import { api, cached, invalidate, qs } from './api.js';
import {
  addMonths, badge, clear, field, grid, h, modal, money, section, toPaise, today, toast,
} from './ui.js';

export const LEAD_SOURCES = ['Walk-in', 'Phone call', 'Website', 'WhatsApp', 'Facebook / Instagram', 'Google', 'Justdial', 'Referral', 'Other'];
export const LEAD_STAGES = ['New', 'Contacted', 'Counselling / demo', 'Admitted'];
export const STUDENT_STATUSES = ['Active', 'Pending', 'Inactive', 'Completed'];
export const PAYMENT_MODES = ['Cash', 'UPI', 'Card', 'Bank transfer', 'Cheque', 'Online'];
export const statusTone = (s) => ({ Active: 'ok', Pending: 'warn', Inactive: 'muted', Completed: 'info' })[s] || 'neutral';

const PHONE = { type: 'tel', inputmode: 'tel', pattern: '[0-9+()\\s-]{7,20}', msg: 'Enter a valid phone number.' };

/** <input list> with the institute's course names, so a new name can still be typed. */
async function courseInput(value, required) {
  const courses = await cached('/api/courses').catch(() => ({ rows: [] }));
  const id = `courses-${Math.random().toString(36).slice(2, 7)}`;
  const wrap = field({ label: 'Course', name: 'course', value, required, placeholder: 'Choose or type a course' });
  wrap.querySelector('input').setAttribute('list', id);
  wrap.append(h('datalist', { id }, courses.rows.filter((c) => c.active !== false).map((c) => h('option', { value: c.name }))));
  return wrap;
}

async function batchSelect(value) {
  const batches = await cached('/api/batches').catch(() => ({ rows: [] }));
  return field({
    label: 'Batch', name: 'batch_id', type: 'select', value: value || '',
    options: [['', 'No batch'], ...batches.rows.map((b) => [b.id, `${b.course_name} · ${b.name}${b.timing ? ` (${b.timing})` : ''}`])],
    hint: 'Choosing a batch also sets the course.',
  });
}

// ---------------------------------------------------------------- leads
export async function leadFields(lead = {}) {
  return grid(
    field({ label: 'Full name', name: 'name', value: lead.name, required: true, max: 100 }),
    field({ label: 'Phone', name: 'phone', value: lead.phone, ...PHONE }),
    await courseInput(lead.course, true),
    field({ label: 'Source', name: 'source', type: 'select', value: lead.source || 'Walk-in', options: LEAD_SOURCES }),
    field({ label: 'Email', name: 'email', type: 'email', value: lead.email }),
    field({ label: 'Next follow-up', name: 'next_follow_up', type: 'date', value: lead.next_follow_up ?? (lead.id ? '' : today()) }),
    field({ label: 'Notes', name: 'notes', type: 'textarea', value: lead.notes, wide: true, max: 2000 }),
  );
}

export async function openLeadForm(onSaved) {
  return modal({
    title: 'Add lead', submitLabel: 'Save lead', body: await leadFields(),
    onSubmit: async (v) => {
      const lead = await api.post('/api/enquiries', v);
      toast(`${lead.name} added`);
      onSaved?.(lead);
    },
  });
}

// ---------------------------------------------------------------- students
export async function studentFields(s = {}, { withStatus = true } = {}) {
  return h('div', null,
    grid(
      field({ label: 'Full name', name: 'name', value: s.name, required: true, max: 100 }),
      field({ label: 'Phone', name: 'phone', value: s.phone, ...PHONE }),
      await courseInput(s.course, false),
      await batchSelect(s.batch_id),
      withStatus ? field({ label: 'Status', name: 'status', type: 'select', value: s.status || 'Active', options: STUDENT_STATUSES }) : null,
      field({ label: 'Joining date', name: 'joined', type: 'date', value: s.joined || today() }),
    ),
    section('More details',
      grid(
        field({ label: 'Email', name: 'email', type: 'email', value: s.email }),
        field({ label: 'Date of birth', name: 'date_of_birth', type: 'date', value: s.date_of_birth }),
        field({ label: 'Parent / guardian', name: 'guardian_name', value: s.guardian_name, max: 100 }),
        field({ label: 'Parent / guardian phone', name: 'guardian_phone', value: s.guardian_phone, ...PHONE }),
        field({ label: 'City', name: 'city', value: s.city, max: 100 }),
        field({ label: 'Address', name: 'address', value: s.address, max: 500 }),
        field({ label: 'Attendance machine PIN', name: 'attendance_pin', value: s.attendance_pin, max: 50, pattern: '[A-Za-z0-9]{1,50}',
          hint: 'The user number enrolled on the biometric machine.', msg: 'The attendance PIN must be letters and digits only.' }),
        field({ label: 'Notes', name: 'notes', type: 'textarea', value: s.notes, wide: true, max: 2000 }),
      )));
}

/** Empty strings become null so the server clears optional fields. */
export function cleanStudent(v) {
  const out = {};
  for (const k of ['name', 'phone', 'course', 'batch_id', 'status', 'joined', 'email', 'date_of_birth', 'guardian_name', 'guardian_phone', 'city', 'address', 'notes', 'attendance_pin']) {
    if (k in v) out[k] = v[k] === '' ? null : v[k];
  }
  if (out.joined === null) delete out.joined;
  return out;
}

// ---------------------------------------------------------------- fee plan editor
/**
 * Fee plan editor: total, discount, and instalments generated from a count,
 * first due date and gap in months; every row can be edited afterwards.
 * read() returns the API payload, null when left empty (optional), or throws.
 */
export function feePlanEditor({ title = '', totalPaise = null, optional = false } = {}) {
  const titleIn = h('input', { value: title, placeholder: 'e.g. JEE 2027 – full course', maxlength: 120 });
  const totalIn = h('input', { inputmode: 'decimal', placeholder: '0', value: totalPaise ? String(totalPaise / 100) : '' });
  const discIn = h('input', { inputmode: 'decimal', placeholder: '0' });
  const countIn = h('input', { type: 'number', min: 1, max: 24, value: '1' });
  const firstIn = h('input', { type: 'date', value: today() });
  const gapIn = h('select', null, [1, 2, 3, 6].map((n) => h('option', { value: String(n) }, n === 1 ? 'Every month' : `Every ${n} months`)));
  const rowsEl = h('div', { class: 'inst-rows' });
  const summary = h('p', { class: 'inst-sum' });
  let rows = [];

  const net = () => {
    const t = toPaise(totalIn.value) || 0;
    const d = toPaise(discIn.value) || 0;
    return t - d;
  };
  function regenerate() {
    const n = Math.min(24, Math.max(1, Number(countIn.value) || 1));
    const total = net();
    const per = Math.floor(total / n / 100) * 100; // whole rupees
    rows = Array.from({ length: n }, (_, i) => ({
      due_date: addMonths(firstIn.value || today(), i * Number(gapIn.value)),
      amount: i === n - 1 ? total - per * (n - 1) : per,
    }));
    draw();
  }
  function draw() {
    clear(rowsEl, rows.map((r, i) => {
      const d = h('input', { type: 'date', value: r.due_date, 'aria-label': `Instalment ${i + 1} due date`, onChange: (e) => { r.due_date = e.target.value; } });
      const a = h('input', { inputmode: 'decimal', value: r.amount > 0 ? String(r.amount / 100) : '', 'aria-label': `Instalment ${i + 1} amount`,
        onInput: (e) => { r.amount = toPaise(e.target.value) || 0; showSum(); } });
      return h('div', { class: 'inst-row' }, h('span', null, `#${i + 1}`), d, h('span', { class: 'rupee' }, '₹', a));
    }));
    showSum();
  }
  function showSum() {
    const sum = rows.reduce((s, r) => s + (r.amount || 0), 0);
    const ok = sum === net();
    summary.className = `inst-sum ${ok ? '' : 'bad'}`;
    summary.textContent = `Instalments add up to ${money(sum)} of ${money(net())}${ok ? ' ✓' : ' – adjust the amounts'}`;
  }
  for (const el of [totalIn, discIn, countIn, firstIn, gapIn]) el.addEventListener('change', regenerate);
  totalIn.addEventListener('input', regenerate);
  discIn.addEventListener('input', regenerate);
  regenerate();

  const label = (text, input) => h('label', { class: 'field' }, h('span', null, text), input);
  const node = h('div', { class: 'fee-editor', 'data-skip': '' },
    h('div', { class: 'form-grid' },
      label('Fee title', titleIn),
      label('Total fee (₹)', totalIn),
      label('Discount / scholarship (₹)', discIn),
      label('Number of instalments', countIn),
      label('First due date', firstIn),
      label('Gap between instalments', gapIn)),
    rowsEl, summary);

  function read() {
    const total = toPaise(totalIn.value);
    if (total === null) {
      if (optional) return null;
      throw new Error('Enter the total fee');
    }
    if (Number.isNaN(total) || total <= 0) throw new Error('The total fee is not a valid amount');
    const disc = toPaise(discIn.value) ?? 0;
    if (Number.isNaN(disc) || disc > total) throw new Error('The discount is not valid');
    const sum = rows.reduce((s, r) => s + (r.amount || 0), 0);
    if (sum !== total - disc) throw new Error('The instalments must add up to the fee after discount');
    if (rows.some((r) => !r.due_date || !(r.amount > 0))) throw new Error('Every instalment needs a date and an amount');
    return {
      title: titleIn.value.trim() || 'Course fee', total_paise: total, discount_paise: disc,
      installments: rows.map((r) => ({ due_date: r.due_date, amount_paise: r.amount })),
    };
  }
  return { node, read, setTitle: (t) => { if (!titleIn.value) titleIn.value = t; }, setTotal: (p) => { if (!totalIn.value && p) { totalIn.value = String(p / 100); regenerate(); } } };
}

/** Fills the fee editor from the chosen course's fee. */
export async function linkCourseFee(form, editor) {
  const courses = await cached('/api/courses').catch(() => ({ rows: [] }));
  const batches = await cached('/api/batches').catch(() => ({ rows: [] }));
  const apply = () => {
    const batchId = form.querySelector('[name=batch_id]')?.value;
    const name = batchId ? batches.rows.find((b) => b.id === batchId)?.course_name : form.querySelector('[name=course]')?.value;
    const course = courses.rows.find((c) => c.name === name);
    if (course) { editor.setTitle(course.name); editor.setTotal(course.fee_paise); }
  };
  form.addEventListener('change', (e) => { if (['course', 'batch_id'].includes(e.target.name)) apply(); });
  apply();
}

export async function openStudentForm(onSaved) {
  const editor = feePlanEditor({ optional: true });
  const body = h('div', null, await studentFields(), section('Fee plan (optional)', h('p', { class: 'muted' }, 'Leave the total empty to add fees later.'), editor.node));
  queueMicrotask(() => { const f = body.closest('form'); if (f) linkCourseFee(f, editor); });
  return modal({
    title: 'Add student', submitLabel: 'Save student', wide: true, body,
    onSubmit: async (v) => {
      const plan = editor.read();
      const student = await api.post('/api/students', { ...cleanStudent(v), ...(plan ? { fee_plan: plan } : {}) });
      invalidate('/api/batches');
      toast(`${student.name} added`);
      onSaved?.(student);
    },
  });
}

// ---------------------------------------------------------------- payments
/** Collect a payment for a student. plans: fee plan summaries from the student profile. */
export async function openPaymentForm(student, plans, onSaved) {
  const open = plans.filter((p) => p.balance_paise > 0);
  if (!open.length) {
    toast(plans.length ? 'All fees are paid for this student.' : 'Add a fee plan for this student first.', 'warn');
    return false;
  }
  const first = open[0];
  const suggest = first.due_now_paise || first.balance_paise;
  const amountWrap = field({ label: 'Amount (₹)', name: 'amount', value: String(suggest / 100), required: true, inputmode: 'decimal', pattern: '[0-9,]+(\\.[0-9]{1,2})?', msg: 'Enter a valid amount.' });
  const planWrap = field({
    label: 'Fee plan', name: 'fee_plan_id', type: 'select', value: first.id,
    options: open.map((p) => [p.id, `${p.title} · balance ${money(p.balance_paise)}`]),
  });
  planWrap.querySelector('select').addEventListener('change', (e) => {
    const p = open.find((x) => x.id === e.target.value);
    if (p) amountWrap.querySelector('input').value = String((p.due_now_paise || p.balance_paise) / 100);
  });
  return modal({
    title: `Collect fee · ${student.name}`, submitLabel: 'Save payment',
    body: grid(
      planWrap, amountWrap,
      field({ label: 'Mode', name: 'mode', type: 'select', value: 'UPI', options: PAYMENT_MODES }),
      field({ label: 'Paid on', name: 'paid_on', type: 'date', value: today(), max: today() }),
      field({ label: 'Reference / UTR / cheque no.', name: 'reference', max: 100 }),
      field({ label: 'Notes', name: 'notes', max: 1000 }),
    ),
    onSubmit: async (v) => {
      const amount = toPaise(v.amount);
      if (!amount || Number.isNaN(amount)) throw new Error('Enter a valid amount');
      const payment = await api.post('/api/fee-payments', {
        student_id: student.id, fee_plan_id: v.fee_plan_id, amount_paise: amount, mode: v.mode,
        paid_on: v.paid_on, reference: v.reference || null, notes: v.notes || null,
      });
      toast(`Receipt #${payment.receipt_no} saved · ${money(payment.amount_paise)}`);
      onSaved?.(payment);
    },
  });
}

/** Search for a student, then collect their payment. */
export async function pickStudentThenPay(go) {
  let chosen = null;
  const results = h('div', { class: 'pick-list', role: 'listbox' });
  const search = h('input', { type: 'search', placeholder: 'Search by name or phone', 'aria-label': 'Search students', autocomplete: 'off' });
  let timer;
  const run = async () => {
    const data = await api.get(`/api/students${qs({ search: search.value.trim(), pageSize: 8, sortBy: 'name', sortOrder: 'asc' })}`);
    clear(results, data.rows.length ? data.rows.map((s) => {
      const btn = h('button', { type: 'button', class: 'pick', role: 'option' },
        h('b', null, s.name), h('small', null, [s.course, s.phone].filter(Boolean).join(' · ')),
        s.balance_paise > 0 ? badge(`${money(s.balance_paise)} due`, 'warn') : badge('No dues', 'muted'));
      btn.addEventListener('click', () => {
        chosen = s;
        for (const b of results.children) b.classList.toggle('on', b === btn);
      });
      return btn;
    }) : h('p', { class: 'muted' }, 'No students found.'));
  };
  search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(() => void run(), 250); });
  void run();
  const picked = await modal({
    title: 'Collect fee', submitLabel: 'Next', body: h('div', { 'data-skip': '' }, search, results),
    onSubmit: async () => { if (!chosen) throw new Error('Choose a student'); },
  });
  if (!picked || !chosen) return;
  const profile = await api.get(`/api/students/${chosen.id}`);
  await openPaymentForm(profile, profile.fee_plans, (p) => go(`#/receipts/${p.id}`));
}

