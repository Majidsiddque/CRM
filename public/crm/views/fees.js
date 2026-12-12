import { api, qs } from '../api.js';
import { PAYMENT_MODES, openPaymentForm, pickStudentThenPay } from '../forms.js';
import { badge, button, clear, date, field, h, icon, modal, money, relDay, stat, table, today, toast } from '../ui.js';

export async function feesView(ctx) {
  const q = ctx.query;
  const t = today();
  const state = { tab: q.get('tab') || 'dues', filter: q.get('filter') || 'due', from: q.get('from') || `${t.slice(0, 7)}-01`, to: q.get('to') || t, mode: q.get('mode') || '' };
  ctx.header('Fees', 'Dues to collect and payments received.', ctx.can.write ? [
    button('Collect fee', { variant: 'primary', onClick: () => pickStudentThenPay(ctx.go) }, 'fees'),
  ] : []);

  const tabs = h('div', { class: 'tabs', role: 'tablist' }, [['dues', 'Dues'], ['payments', 'Payments']].map(([v, l]) => h('button', {
    type: 'button', role: 'tab', class: state.tab === v ? 'on' : '', 'aria-selected': String(state.tab === v),
    onClick: () => { state.tab = v; for (const b of tabs.children) { b.classList.toggle('on', b.textContent === l); b.setAttribute('aria-selected', String(b.textContent === l)); } void load(); },
  }, l)));
  const body = h('div', { class: 'page' });
  ctx.el.append(tabs, body);

  async function load() {
    history.replaceState(null, '', `#/fees${qs({ tab: state.tab === 'dues' ? '' : state.tab, ...(state.tab === 'dues' ? { filter: state.filter } : { from: state.from, to: state.to, mode: state.mode }) })}`);
    if (state.tab === 'dues') await dues(); else await payments();
  }

  async function dues() {
    const data = await api.get(`/api/fees/dues${qs({ filter: state.filter })}`);
    const seg = h('div', { class: 'seg' }, [['due', 'Due now'], ['overdue', 'Overdue'], ['all', 'All balances']].map(([v, l]) => h('button', {
      type: 'button', class: state.filter === v ? 'on' : '', onClick: () => { state.filter = v; void load(); },
    }, l)));
    clear(body,
      h('div', { class: 'stats compact' },
        stat('Due now', money(data.totals.due_now_paise), `${data.total} fee plan${data.total === 1 ? '' : 's'}`, data.totals.due_now_paise ? 'warn' : ''),
        stat('Total balance', money(data.totals.balance_paise), 'including future instalments')),
      h('div', { class: 'toolbar' }, seg),
      table({
        rows: data.rows, emptyText: state.filter === 'all' ? 'No outstanding balances. 🎉' : 'Nothing due right now. 🎉',
        onRow: (p) => ctx.go(`#/students/${p.student_id}`),
        columns: [
          { label: 'Student', render: (p) => h('span', null, h('b', null, p.student?.name ?? '—'), h('small', { class: 'block' }, [p.student?.course, p.student?.phone].filter(Boolean).join(' · '))) },
          { label: 'Fee plan', render: (p) => p.title },
          { label: 'Next due', render: (p) => (p.next_due_date ? h('span', null, date(p.next_due_date), h('small', { class: 'block' }, relDay(p.next_due_date))) : '—') },
          { label: 'Status', render: (p) => (p.overdue_days ? badge(`${p.overdue_days} days overdue`, 'bad') : p.due_now_paise ? badge('Due', 'warn') : badge('Upcoming', 'neutral')) },
          { label: 'Due now', class: 'num', render: (p) => (p.due_now_paise ? h('b', { class: 'due' }, money(p.due_now_paise)) : '—') },
          { label: 'Balance', class: 'num', render: (p) => money(p.balance_paise) },
          ...(ctx.can.write ? [{ label: '', render: (p) => button('Collect', {
            variant: 'small', onClick: async (e) => {
              e.stopPropagation();
              const s = await api.get(`/api/students/${p.student_id}`);
              await openPaymentForm(s, s.fee_plans, (pay) => ctx.go(`#/receipts/${pay.id}`));
            },
          }) }] : []),
        ],
      }));
  }

  async function payments() {
    const data = await api.get(`/api/fee-payments${qs({ from: state.from, to: state.to, mode: state.mode })}`);
    const from = h('input', { type: 'date', value: state.from, 'aria-label': 'From', onChange: (e) => { state.from = e.target.value; void load(); } });
    const to = h('input', { type: 'date', value: state.to, 'aria-label': 'To', onChange: (e) => { state.to = e.target.value; void load(); } });
    const mode = h('select', { 'aria-label': 'Mode', onChange: (e) => { state.mode = e.target.value; void load(); } },
      [['', 'All modes'], ...PAYMENT_MODES.map((m) => [m, m])].map(([v, l]) => h('option', { value: v, selected: v === state.mode }, l)));
    const byMode = {};
    for (const p of data.rows) if (!p.voided_at) byMode[p.mode] = (byMode[p.mode] || 0) + p.amount_paise;
    clear(body,
      h('div', { class: 'toolbar' }, h('label', { class: 'inline' }, 'From', from), h('label', { class: 'inline' }, 'To', to), mode),
      h('div', { class: 'stats compact' },
        stat('Collected', money(data.total_paise), `${data.count} payment${data.count === 1 ? '' : 's'}`, 'pri'),
        ...Object.entries(byMode).map(([m, v]) => stat(m, money(v)))),
      table({
        rows: data.rows, emptyText: 'No payments in this period.', onRow: (p) => ctx.go(`#/receipts/${p.id}`),
        columns: [
          { label: 'Receipt', render: (p) => `#${p.receipt_no}` },
          { label: 'Date', render: (p) => date(p.paid_on) },
          { label: 'Student', render: (p) => h('span', null, h('b', null, p.student_name), h('small', { class: 'block' }, p.fee_title || '')) },
          { label: 'Mode', render: (p) => [p.mode, p.reference].filter(Boolean).join(' · ') },
          { label: 'Received by', render: (p) => p.received_by_name || '—' },
          { label: 'Amount', class: 'num', render: (p) => (p.voided_at ? h('span', null, h('s', null, money(p.amount_paise)), ' ', badge('Voided', 'muted')) : h('b', null, money(p.amount_paise))) },
        ],
      }));
  }

  await load();
}

// ---------------------------------------------------------------- receipt
export async function receiptView(ctx) {
  const { payment: p, institute_name: inst, plan } = await api.get(`/api/fee-payments/${encodeURIComponent(ctx.params.id)}`);
  const actions = [button('Print', { variant: 'primary', onClick: () => window.print() }, 'print')];
  if (ctx.can.admin && !p.voided_at) {
    actions.push(button('Void', {
      variant: 'ghost danger', onClick: () => modal({
        title: `Void receipt #${p.receipt_no}?`, submitLabel: 'Void payment', danger: true,
        body: h('div', null, h('p', null, 'The payment stays on record but no longer counts towards fees. Use this for mistakes.'),
          field({ label: 'Reason', name: 'reason', required: true, max: 200 })),
        onSubmit: async (v) => { await api.post(`/api/fee-payments/${p.id}/void`, { reason: v.reason }); toast('Payment voided'); ctx.refresh(); },
      }),
    }));
  }
  ctx.header(`Receipt #${p.receipt_no}`, `${p.student_name} · ${date(p.paid_on)}`, actions, `#/students/${p.student_id}`);

  const row = (k, v) => [h('dt', null, k), h('dd', null, v)];
  ctx.el.append(h('article', { class: `receipt${p.voided_at ? ' voided' : ''}` },
    h('header', null,
      h('div', null, h('h2', null, inst || 'Fee receipt'), h('small', null, 'Fee receipt')),
      h('div', { class: 'receipt-no' }, h('small', null, 'Receipt no.'), h('b', null, `#${p.receipt_no}`))),
    p.voided_at ? h('p', { class: 'void-stamp' }, `VOID – ${p.void_reason || ''}`) : null,
    h('dl', { class: 'facts' },
      row('Date', date(p.paid_on)),
      row('Received from', p.student_name),
      p.student_course ? row('Course', p.student_course) : null,
      row('Towards', p.fee_title || 'Fees'),
      row('Payment mode', [p.mode, p.reference].filter(Boolean).join(' · ')),
      row('Received by', p.received_by_name || '—'),
      p.notes ? row('Notes', p.notes) : null),
    h('div', { class: 'receipt-amount' }, h('small', null, 'Amount received'), h('b', null, money(p.amount_paise))),
    plan ? h('p', { class: 'muted' }, `${plan.title}: total ${money(plan.net_paise)}, paid so far ${money(plan.paid_paise)}, balance ${money(plan.balance_paise)}.`) : null,
    h('footer', null, h('span', null, 'This is a computer-generated receipt.'), h('span', { class: 'sign' }, 'Authorised signatory'))),
  h('p', { class: 'muted no-print' }, icon('print', 14), ' Tip: choose "Save as PDF" in the print dialog to send the receipt on WhatsApp or email.'));
}
