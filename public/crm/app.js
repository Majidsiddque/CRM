// CRM shell: sidebar navigation, hash router (#/leads/<id>?filters) and page header.
import { api, invalidate, setFetcher } from './api.js';
import { clear, errorBox, h, icon, loading } from './ui.js';
import { coursesView } from './views/courses.js';
import { dashboardView } from './views/dashboard.js';
import { feesView, receiptView } from './views/fees.js';
import { leadDetailView, leadsView } from './views/leads.js';
import { studentDetailView, studentsView } from './views/students.js';
import { attendanceView } from './views/attendance.js';
import { tasksView } from './views/tasks.js';
import { teamView } from './views/team.js';

/** Screens. `nav` marks which sidebar item lights up for hidden routes. */
export const ROUTES = [
  { path: 'dashboard', label: 'Dashboard', icon: 'home', list: dashboardView },
  { path: 'leads', label: 'Leads', icon: 'leads', list: leadsView, detail: leadDetailView },
  { path: 'students', label: 'Students', icon: 'students', list: studentsView, detail: studentDetailView },
  { path: 'courses', label: 'Courses', icon: 'courses', list: coursesView },
  { path: 'fees', label: 'Fees', icon: 'fees', list: feesView },
  { path: 'attendance', label: 'Attendance', icon: 'attendance', list: attendanceView },
  { path: 'tasks', label: 'Tasks', icon: 'tasks', list: tasksView },
  { path: 'team', label: 'Team', icon: 'team', list: teamView },
  { path: 'receipts', hidden: true, nav: 'fees', detail: receiptView },
];

export function parseHash(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '');
  const [pathPart, queryPart = ''] = raw.split('?');
  const [path = '', id = ''] = pathPart.split('/').map((s) => decodeURIComponent(s));
  return { path, id, query: new URLSearchParams(queryPart) };
}

let current = null;

/**
 * Starts the CRM for a signed-in user. authFetch comes from the auth client.
 * Returns { stop } to tear it down on logout / session expiry.
 */
export function startApp({ authFetch, user }) {
  current?.stop();
  setFetcher(authFetch);
  invalidate();
  const can = { write: user.role === 'ADMIN' || user.role === 'STAFF', admin: user.role === 'ADMIN' };
  const nav = document.getElementById('nav');
  const view = document.getElementById('view');
  const head = document.getElementById('page-head');
  let renderId = 0;

  clear(nav, ROUTES.filter((r) => !r.hidden).map((r) =>
    h('a', { href: `#/${r.path}`, class: 'nav-link', dataset: { path: r.path } }, icon(r.icon), h('span', null, r.label))));

  function go(hash) {
    if (location.hash === hash) void render();
    else location.hash = hash;
  }

  async function render() {
    const id = ++renderId;
    const { path, id: itemId, query } = parseHash(location.hash);
    let route = ROUTES.find((r) => r.path === path);
    if (!route || (itemId && !route.detail) || (!itemId && !route.list)) {
      route = ROUTES[0];
      history.replaceState(null, '', '#/dashboard');
    }
    for (const a of nav.querySelectorAll('.nav-link')) {
      const on = a.dataset.path === (route.nav || route.path);
      a.classList.toggle('active', on);
      if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
    document.body.classList.remove('nav-open');
    clear(head);
    const el = h('div', { class: 'page' });
    clear(view, loading());

    const ctx = {
      el, user, can, query, params: { id: itemId }, go, refresh: () => render(),
      header(title, subtitle, actions = [], back) {
        if (id !== renderId) return;
        document.title = `${title} · Clientory CRM`;
        clear(head,
          back ? h('a', { class: 'back', href: back, 'aria-label': 'Back' }, icon('back', 16), 'Back') : null,
          h('div', { class: 'page-title' }, h('h1', null, title), subtitle ? h('p', null, subtitle) : null),
          actions.length ? h('div', { class: 'page-actions' }, actions) : null);
      },
    };
    try {
      await (itemId ? route.detail(ctx) : route.list(ctx));
      if (id === renderId) { clear(view, el); view.focus({ preventScroll: true }); window.scrollTo?.(0, 0); }
    } catch (error) {
      if (id !== renderId) return;
      if (error.status === 404) clear(view, errorBox({ message: 'This record does not exist or was deleted.' }));
      else clear(view, errorBox(error, () => render()));
    }
  }

  const onHash = () => void render();
  window.addEventListener('hashchange', onHash);
  if (!location.hash || location.hash === '#') history.replaceState(null, '', '#/dashboard');
  const ready = render();
  // Show the institute's name (not its id) in the sidebar once it is known.
  void api.get('/api/institute').then((inst) => {
    const el = document.getElementById('auth-inst');
    if (el && inst?.name && current?.ready === ready) el.textContent = inst.name;
  }).catch(() => { /* the id stays */ });

  current = {
    ready,
    stop() {
      window.removeEventListener('hashchange', onHash);
      renderId++;
      clear(nav); clear(head); clear(view);
      setFetcher(null);
      invalidate();
      current = null;
    },
  };
  return current;
}

