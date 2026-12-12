// Safe DOM building blocks for the CRM screens.
// Rule: data is only ever added as text (text nodes / textContent). No HTML
// parsing (innerHTML & co.) anywhere in the CRM; tests/crm-ui.test.ts checks it.

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * h('div', { class: 'card', onClick: fn, dataset: { id } }, 'text', node, [more])
 * - strings and numbers become text nodes
 * - on<Event> props become addEventListener calls (never attributes)
 * - attributes whose name starts with "on" are refused
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  applyProps(el, props);
  append(el, children);
  return el;
}

function applyProps(el, props) {
  if (!props) return;
  for (const [key, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (key === 'class') el.className = String(value);
    else if (key === 'text') el.textContent = String(value);
    else if (key === 'style' && typeof value === 'object') Object.assign(el.style, value);
    else if (key === 'dataset') Object.assign(el.dataset, value);
    else if (/^on[A-Z]/.test(key)) el.addEventListener(key.slice(2).toLowerCase(), value);
    else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected') el[key] = value;
    else if (/^on/i.test(key)) throw new Error('inline event attributes are not allowed');
    else if ((key === 'href' || key === 'src') && !safeUrl(String(value))) continue;
    else el.setAttribute(key, value === true ? '' : String(value));
  }
}

/** Only same-site paths, #fragments, https:, tel:, mailto: and wa.me links. */
export function safeUrl(url) {
  return /^(\/(?!\/)|#|https:\/\/|tel:|mailto:)/i.test(url);
}

export function append(el, children) {
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false || child === '') continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export const clear = (el, ...children) => { el.replaceChildren(); return append(el, children); };

// ---------------------------------------------------------------- icons (static paths only)
const ICONS = {
  home: 'M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z',
  leads: 'M4 5h16M4 12h10M4 19h6M17 14l3 3-3 3',
  students: 'M16 19v-1a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v1M9 10a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM22 19v-1a4 4 0 0 0-3-3.9M16 4.1a3 3 0 0 1 0 5.8',
  courses: 'M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5zM4 19.5A2.5 2.5 0 0 0 6.5 22H20v-5',
  fees: 'M3 7h18v10H3zM7 12h.01M17 12h.01M12 14.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5z',
  attendance: 'M8 2v4M16 2v4M3 9h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM9 15l2 2 4-4',
  tasks: 'M9 11l3 3 8-8M20 12v7a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9',
  team: 'M12 12a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21v-1a6 6 0 0 1 6-6h4a6 6 0 0 1 6 6v1',
  plus: 'M12 5v14M5 12h14',
  search: 'M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14zM21 21l-4.3-4.3',
  phone: 'M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1.9.4 1.8.7 2.7a2 2 0 0 1-.5 2.1L8 9.8a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.4c.9.3 1.8.6 2.7.7a2 2 0 0 1 1.7 2z',
  chat: 'M21 12a8 8 0 0 1-11.6 7.1L3 21l1.9-6.4A8 8 0 1 1 21 12z',
  back: 'M15 18l-6-6 6-6',
  close: 'M18 6 6 18M6 6l12 12',
  menu: 'M3 6h18M3 12h18M3 18h18',
  logout: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4M16 17l5-5-5-5M21 12H9',
  moon: 'M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z',
  sun: 'M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10zM12 1v2M12 21v2M4.2 4.2l1.4 1.4M18.4 18.4l1.4 1.4M1 12h2M21 12h2M4.2 19.8l1.4-1.4M18.4 5.6l1.4-1.4',
  print: 'M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2M6 14h12v8H6z',
  edit: 'M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z',
  trash: 'M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6',
  calendar: 'M8 2v4M16 2v4M3 9h18M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2z',
  check: 'M20 6 9 17l-5-5',
};

export function icon(name, size = 18) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' })) {
    svg.setAttribute(k, String(v));
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', ICONS[name] ?? ICONS.plus);
  svg.append(path);
  return svg;
}

// ---------------------------------------------------------------- formatting
export function money(paise) {
  const n = Number(paise ?? 0) / 100;
  return `₹${n.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
}
/** Short Indian format for chart labels: ₹950, ₹12.5k, ₹2.4L, ₹1.2Cr. */
export function moneyShort(paise) {
  const r = Number(paise ?? 0) / 100;
  const fmt = (n, unit) => `₹${Number(n.toFixed(1))}${unit}`;
  if (r >= 1e7) return fmt(r / 1e7, 'Cr');
  if (r >= 1e5) return fmt(r / 1e5, 'L');
  if (r >= 1e3) return fmt(r / 1e3, 'k');
  return `₹${Math.round(r)}`;
}
/** "12,500.50" / "12500" -> 1250050 paise; null when empty or invalid. */
export function toPaise(text) {
  const clean = String(text ?? '').replace(/[₹,\s]/g, '');
  if (!clean) return null;
  if (!/^\d+(\.\d{1,2})?$/.test(clean)) return NaN;
  return Math.round(Number(clean) * 100);
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
export function date(value) {
  if (!value) return '';
  const s = String(value);
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (!m) return s;
  return `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}`;
}
export function dateTime(value) {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}, ${d.toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' })}`;
}
/** Today in India as YYYY-MM-DD. */
export function today() {
  return new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
}
export function addDays(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function addMonths(iso, n) {
  const d = new Date(`${iso}T00:00:00Z`);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + n);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.toISOString().slice(0, 10);
}
/** "Today", "Tomorrow", "3 days ago", "in 5 days" for a YYYY-MM-DD date. */
export function relDay(iso) {
  if (!iso) return '';
  const diff = Math.round((Date.parse(`${iso}T00:00:00Z`) - Date.parse(`${today()}T00:00:00Z`)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Tomorrow';
  if (diff === -1) return 'Yesterday';
  return diff < 0 ? `${-diff} days ago` : `in ${diff} days`;
}
export const initials = (name) =>
  String(name || '?').split(/\s+/).map((p) => p[0] || '').join('').slice(0, 2).toUpperCase();
/** Digits for wa.me / tel: links; Indian 10-digit numbers get 91. */
export function phoneDigits(phone) {
  let d = String(phone || '').replace(/\D/g, '');
  if (d.length === 10) d = `91${d}`;
  return d;
}

// ---------------------------------------------------------------- small components
export const badge = (label, tone = 'neutral') => h('span', { class: `badge ${tone}` }, label);
export const avatar = (name) => h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(name));

export function button(label, props = {}, iconName) {
  const { variant = '', ...rest } = props;
  return h('button', { type: 'button', class: `btn ${variant}`.trim(), ...rest }, iconName ? icon(iconName, 16) : null, label);
}

export function empty(title, text, action) {
  return h('div', { class: 'empty' }, h('b', null, title), text ? h('p', null, text) : null, action ?? null);
}

export function stat(label, value, sub, tone) {
  return h('div', { class: `stat ${tone || ''}`.trim() }, h('span', { class: 'stat-label' }, label), h('b', { class: 'stat-value' }, value), sub ? h('small', null, sub) : null);
}

export function loading() {
  return h('div', { class: 'loading', role: 'status' }, h('span', { class: 'spinner' }), 'Loading…');
}

export function errorBox(error, retry) {
  return h('div', { class: 'error-box', role: 'alert' }, h('b', null, 'Could not load this page'), h('p', null, error?.message || String(error)),
    retry ? button('Try again', { onClick: retry }) : null);
}

/**
 * table({ columns: [{ label, render: row => Node|string, class }], rows, onRow, empty })
 */
export function table({ columns, rows, onRow, emptyText = 'Nothing here yet.' }) {
  if (!rows.length) return empty(emptyText);
  const body = h('tbody', null, rows.map((row) => {
    const tr = h('tr', onRow ? { class: 'clickable', tabindex: '0', onClick: () => onRow(row), onKeydown: (e) => { if (e.key === 'Enter') onRow(row); } } : null,
      columns.map((c) => h('td', { class: c.class, 'data-label': c.label }, c.render(row))));
    return tr;
  }));
  return h('div', { class: 'table-wrap' }, h('table', null, h('thead', null, h('tr', null, columns.map((c) => h('th', { class: c.class }, c.label)))), body));
}

// ---------------------------------------------------------------- toast
export function toast(message, tone = 'ok') {
  let host = document.getElementById('toast');
  if (!host) { host = h('div', { id: 'toast', role: 'status', 'aria-live': 'polite' }); document.body.append(host); }
  const t = h('div', { class: `toast-item ${tone}` }, message);
  host.append(t);
  setTimeout(() => t.remove(), 3500);
}

// ---------------------------------------------------------------- dialogs & forms
/**
 * modal({ title, body: Node, submitLabel, onSubmit: async (values, form) => void, wide })
 * Renders a <dialog> with a form. onSubmit errors are shown in the dialog.
 * Resolves true when submitted, false when cancelled.
 */
export function modal({ title, body, submitLabel = 'Save', onSubmit, wide = false, danger = false }) {
  return new Promise((resolve) => {
    const err = h('p', { class: 'form-error', role: 'alert' });
    const submit = h('button', { type: 'submit', class: `btn ${danger ? 'danger' : 'primary'}` }, submitLabel);
    const form = h('form', { class: 'modal-form', novalidate: true },
      h('header', { class: 'modal-head' }, h('h2', null, title),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onClick: () => close(false) }, icon('close'))),
      h('div', { class: 'modal-body' }, body),
      err,
      h('footer', { class: 'modal-foot' }, button('Cancel', { onClick: () => close(false) }), submit));
    const dlg = h('dialog', { class: `modal${wide ? ' wide' : ''}` }, form);
    let done = false;
    function close(ok) {
      if (done) return;
      done = true;
      if (dlg.open && typeof dlg.close === 'function') dlg.close();
      dlg.remove();
      resolve(ok);
    }
    dlg.addEventListener('cancel', (e) => { e.preventDefault(); close(false); });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      const invalid = form.querySelector(':invalid');
      if (invalid) { err.textContent = invalid.dataset.msg || `${invalid.dataset.label || 'A field'} is required or not valid.`; invalid.focus(); return; }
      submit.disabled = true;
      try {
        await onSubmit(values(form), form);
        close(true);
      } catch (error) {
        err.textContent = error.message || 'Something went wrong.';
      } finally {
        submit.disabled = false;
      }
    });
    document.body.append(dlg);
    if (typeof dlg.showModal === 'function') dlg.showModal(); else dlg.setAttribute('open', '');
    const first = form.querySelector('input:not([type=hidden]),select,textarea');
    if (first) first.focus();
  });
}

export function confirmBox(title, text, label = 'Confirm', danger = true) {
  return modal({ title, body: h('p', null, text), submitLabel: label, danger, onSubmit: async () => undefined });
}

/** Collects named fields into a plain object (strings; checkboxes as booleans). */
export function values(form) {
  const out = {};
  for (const el of form.querySelectorAll('[name]')) {
    if (el.closest('[data-skip]')) continue;
    out[el.name] = el.type === 'checkbox' ? el.checked : el.value.trim();
  }
  return out;
}

/**
 * field({ label, name, type, value, options: [[value, label]] | string[], required, hint, placeholder, min, max, step, rows })
 */
export function field(o) {
  const common = { name: o.name, id: `f-${o.name}-${Math.random().toString(36).slice(2, 7)}`, required: o.required || undefined,
    placeholder: o.placeholder, 'data-label': o.label, autocomplete: o.autocomplete || 'off' };
  let input;
  if (o.type === 'select') {
    input = h('select', common, (o.options || []).map((opt) => {
      const [v, l] = Array.isArray(opt) ? opt : [opt, opt];
      return h('option', { value: v, selected: String(v) === String(o.value ?? '') }, l);
    }));
    const wanted = String(o.value ?? '');
    if (Array.from(input.options).some((opt) => opt.value === wanted)) input.value = wanted;
  } else if (o.type === 'textarea') {
    input = h('textarea', { ...common, rows: o.rows || 3, maxlength: o.max });
    input.value = o.value ?? '';
  } else {
    input = h('input', { ...common, type: o.type || 'text', min: o.min, max: o.type === 'text' || !o.type ? undefined : o.max,
      maxlength: !o.type || o.type === 'text' ? o.max : undefined, step: o.step, pattern: o.pattern, inputmode: o.inputmode });
    input.value = o.value ?? '';
  }
  if (o.msg) input.dataset.msg = o.msg;
  return h('label', { class: `field${o.wide ? ' wide' : ''}`, for: common.id },
    h('span', null, o.label, o.required ? h('i', { class: 'req', 'aria-hidden': 'true' }, ' *') : null), input, o.hint ? h('small', null, o.hint) : null);
}

export const grid = (...fields) => h('div', { class: 'form-grid' }, fields);
export const section = (title, ...children) => h('fieldset', { class: 'form-section' }, h('legend', null, title), children);

/** Simple horizontal bars: rows [{ label, value }], formatted with fmt. */
export function bars(rows, fmt = String) {
  if (!rows.length) return empty('No data yet');
  const max = Math.max(...rows.map((r) => Number(r.value) || 0), 1);
  return h('div', { class: 'bars' }, rows.map((r) => h('div', { class: 'bar-row' },
    h('span', { class: 'bar-label' }, r.label),
    h('span', { class: 'bar-track' }, h('i', { style: { width: `${Math.max(2, (Number(r.value) / max) * 100)}%` } })),
    h('b', null, fmt(r.value)))));
}

/** Vertical columns chart for a short series [{ label, value }]. */
export function columns(rows, fmt = String) {
  if (!rows.length) return empty('No data yet');
  const max = Math.max(...rows.map((r) => Number(r.value) || 0), 1);
  return h('div', { class: 'cols' }, rows.map((r) => h('div', { class: 'col', title: `${r.label}: ${fmt(r.value)}` },
    h('small', null, fmt(r.value)),
    h('span', { class: 'col-bar', style: { height: `${Math.max(3, (Number(r.value) / max) * 100)}%` } }),
    h('span', { class: 'col-label' }, r.label))));
}
