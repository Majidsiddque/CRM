import express from 'express';
import type pg from 'pg';
import { requireRole } from '../auth/middleware.js';
import { type CrmDeps, HttpError, badRequest, body, has, notFound, oneOf, route, uuidParam } from './http.js';

const READ = requireRole('ADMIN', 'STAFF', 'VIEWER');
const ADMIN = requireRole('ADMIN');
const ROLES = ['ADMIN', 'STAFF', 'VIEWER'] as const;

export interface Member {
  membership_id: string;
  user_id: string;
  email: string;
  full_name: string;
  role: string;
  is_active: boolean;
  last_login_at: string | null;
  created_at: string;
}

interface Actor {
  sessionId: string;
  userId: string;
}

/** Members of the actor's institute; the database derives the institute from the live session. */
export async function listMembers(authPool: pg.Pool, actor: Actor): Promise<Member[]> {
  const r = await authPool.query<Member>(
    'select * from public.auth_list_institute_members($1::uuid, $2::uuid)',
    [actor.sessionId, actor.userId],
  );
  return r.rows;
}

/** The database raises 22023 with a message meant for the user (e.g. "cannot change your own access"). */
function userFacing(error: unknown): never {
  const e = error as { code?: string; message?: string };
  if (e.code === '22023' && e.message) throw new HttpError(400, e.message);
  throw error;
}

export function teamRoutes({ authenticated, authPool }: CrmDeps): express.Router {
  const r = express.Router();

  r.get('/api/team', authenticated, READ, route(async (req, res) => {
    const actor = { sessionId: req.auth.sessionId, userId: req.auth.userId };
    const members = await listMembers(authPool, actor);
    const invitations = req.auth.role === 'ADMIN'
      ? (await authPool.query('select * from public.auth_list_pending_invitations($1::uuid, $2::uuid)', [actor.sessionId, actor.userId])).rows
      : [];
    res.json({
      me: req.auth.membershipId,
      members: members.map((m) => ({ ...m, is_me: m.membership_id === req.auth.membershipId })),
      invitations,
    });
  }));

  r.patch('/api/team/members/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Member');
    const b = body(req);
    const role = has(b, 'role') ? oneOf(b.role, ROLES, 'Role') : null;
    let active: boolean | null = null;
    if (has(b, 'is_active')) {
      if (typeof b.is_active !== 'boolean') throw badRequest('is_active must be true or false');
      active = b.is_active;
    }
    if (role === null && active === null) throw badRequest('Nothing to change');
    const out = await authPool
      .query('select * from public.auth_update_member($1::uuid, $2::uuid, $3::uuid, $4, $5)', [req.auth.sessionId, req.auth.userId, id, role, active])
      .catch(userFacing);
    if (!out.rowCount) throw notFound('Member');
    res.json(out.rows[0]);
  }));

  r.delete('/api/team/invitations/:id', authenticated, ADMIN, route(async (req, res) => {
    const id = uuidParam(req.params.id, 'Invitation');
    const out = await authPool.query<{ ok: boolean }>(
      'select public.auth_revoke_invitation($1::uuid, $2::uuid, $3::uuid) as ok',
      [req.auth.sessionId, req.auth.userId, id],
    );
    if (!out.rows[0]?.ok) throw notFound('Invitation');
    res.status(204).end();
  }));

  return r;
}
