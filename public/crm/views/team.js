// Team: who can sign in to this institute, their roles, and invitations.
import { api, invalidate } from '../api.js';
import { avatar, badge, button, confirmBox, dateTime, field, grid, h, modal, table, toast } from '../ui.js';

const ROLE_LABEL = { ADMIN: 'Admin', STAFF: 'Staff', VIEWER: 'Viewer' };
const ROLE_HELP = {
  ADMIN: 'Everything, including courses, deleting records, voiding receipts, machines and the team.',
  STAFF: 'Adds and edits leads, students, fees, attendance and tasks.',
  VIEWER: 'Can look at everything but change nothing.',
};
const roleTone = { ADMIN: 'pri', STAFF: 'info', VIEWER: 'neutral' };

export async function teamView(ctx) {
  const data = await api.get('/api/team');
  const reload = () => { invalidate('/api/team'); ctx.refresh(); };
  ctx.header('Team', 'Who can sign in to your institute, and what they can do.', ctx.can.admin ? [
    button('Invite someone', { variant: 'primary', onClick: () => void invite(reload) }, 'plus'),
  ] : []);

  const members = table({
    rows: data.members,
    columns: [
      { label: 'Name', render: (m) => h('span', { class: 'who' }, avatar(m.full_name || m.email),
        h('span', null, h('b', null, m.full_name || m.email, m.is_me ? h('small', { class: 'muted' }, ' (you)') : null), h('small', { class: 'block' }, m.email))) },
      { label: 'Role', render: (m) => (ctx.can.admin && !m.is_me && m.is_active
        ? h('select', { class: 'compact', 'aria-label': `Role for ${m.full_name || m.email}`, onChange: (e) => void change(m, { role: e.target.value }, reload, e.target) },
          Object.keys(ROLE_LABEL).map((r) => h('option', { value: r, selected: r === m.role }, ROLE_LABEL[r])))
        : badge(ROLE_LABEL[m.role] || m.role, roleTone[m.role])) },
      { label: 'Status', render: (m) => (m.is_active ? badge('Active', 'ok') : badge('Deactivated', 'muted')) },
      { label: 'Last sign-in', render: (m) => (m.last_login_at ? dateTime(m.last_login_at) : 'Never') },
      ...(ctx.can.admin ? [{ label: '', class: 'num', render: (m) => (m.is_me ? null : m.is_active
        ? button('Deactivate', { variant: 'small ghost danger-text', onClick: async () => {
          if (!(await confirmBox(`Deactivate ${m.full_name || m.email}?`, 'They are signed out at once and cannot sign in to this institute until you reactivate them. Their past work stays.', 'Deactivate'))) return;
          await change(m, { is_active: false }, reload);
        } })
        : button('Reactivate', { variant: 'small', onClick: () => void change(m, { is_active: true }, reload) })) }] : []),
    ],
  });

  const roles = h('section', { class: 'card' }, h('h3', null, 'What each role can do'),
    h('dl', { class: 'facts' }, Object.keys(ROLE_LABEL).flatMap((r) => [h('dt', null, badge(ROLE_LABEL[r], roleTone[r])), h('dd', null, ROLE_HELP[r])])));

  ctx.el.append(h('section', { class: 'card flush' }, members));
  if (ctx.can.admin) {
    ctx.el.append(h('section', { class: 'card' },
      h('h3', null, 'Pending invitations'),
      data.invitations.length ? table({
        rows: data.invitations,
        columns: [
          { label: 'Email', render: (i) => h('b', null, i.email) },
          { label: 'Role', render: (i) => badge(ROLE_LABEL[i.role] || i.role, roleTone[i.role]) },
          { label: 'Invited by', render: (i) => i.invited_by_name || '—' },
          { label: 'Expires', render: (i) => dateTime(i.expires_at) },
          { label: '', class: 'num', render: (i) => button('Cancel', { variant: 'small ghost danger-text', onClick: async () => {
            if (!(await confirmBox('Cancel this invitation?', `The link sent to ${i.email} will stop working.`, 'Cancel invitation'))) return;
            await api.del(`/api/team/invitations/${i.id}`);
            toast('Invitation cancelled');
            reload();
          } }) },
        ],
      }) : h('p', { class: 'muted' }, 'No pending invitations.')));
  }
  ctx.el.append(roles);
}

async function change(m, patch, reload, select) {
  try {
    await api.patch(`/api/team/members/${m.membership_id}`, patch);
    toast(patch.role ? `${m.full_name || m.email} is now ${ROLE_LABEL[patch.role]}` : patch.is_active ? 'Reactivated' : 'Deactivated');
    reload();
  } catch (error) {
    toast(error.message, 'bad');
    if (select) select.value = m.role;
  }
}

async function invite(reload) {
  let created = null;
  const ok = await modal({
    title: 'Invite someone', submitLabel: 'Create invitation link',
    body: h('div', null,
      grid(
        field({ label: 'Their email', name: 'email', type: 'email', required: true, max: 255, wide: true }),
        field({ label: 'Role', name: 'role', type: 'select', value: 'STAFF', options: Object.entries(ROLE_LABEL), wide: true, hint: ROLE_HELP.STAFF })),
      h('p', { class: 'muted' }, 'You get a link to send them on WhatsApp or email. It works once, for 24 hours.')),
    onSubmit: async (v) => { created = await api.post('/api/auth/invitations', { email: v.email, role: v.role }); },
  });
  if (!ok || !created) return;
  reload();
  await showLink(created);
}

async function showLink(created) {
  const url = `${location.origin}/invite#token=${created.inviteToken}`;
  const input = h('input', { readonly: true, value: url, 'aria-label': 'Invitation link', onFocus: (e) => e.target.select() });
  const message = `You're invited to join our institute on Clientory as ${ROLE_LABEL[created.invitation.role]}. Set up your account here (link works for 24 hours): ${url}`;
  await modal({
    title: 'Invitation ready', submitLabel: 'Done',
    body: h('div', null,
      h('p', null, `Send this link to ${created.invitation.email}. It is shown only now, so copy it before closing.`),
      input,
      h('div', { class: 'chips' },
        button('Copy link', { variant: 'small', onClick: async () => {
          try { await navigator.clipboard.writeText(url); toast('Link copied'); } catch { input.select(); toast('Press Ctrl+C to copy', 'bad'); }
        } }),
        h('a', { class: 'btn small', href: `https://wa.me/?text=${encodeURIComponent(message)}`, target: '_blank', rel: 'noopener noreferrer' }, 'Send on WhatsApp'),
        h('a', { class: 'btn small', href: `mailto:${encodeURIComponent(created.invitation.email)}?subject=${encodeURIComponent('Your Clientory invitation')}&body=${encodeURIComponent(message)}` }, 'Send by email'))),
    onSubmit: async () => undefined,
  });
}
