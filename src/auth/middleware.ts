import { timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type pg from 'pg';
import { validateActiveSession } from './authRepository.js';
import type { UserRole } from './config.js';
import { verifyAccessToken } from './jwt.js';

export interface AuthContext {
  userId: string;
  instituteId: string;
  membershipId: string;
  role: UserRole;
  sessionId: string;
  email: string;
  fullName: string;
}

export interface AuthenticatedRequest extends Request {
  auth?: AuthContext;
}

/**
 * Constant-time token comparison using crypto.timingSafeEqual after explicit
 * byte-length validation.
 */
export function verifyConstantTimeToken(
  provided: string | undefined,
  expected: string | undefined,
): boolean {
  if (!provided || !expected) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Constant-time operational token guard for internal `/api/jobs*` and
 * `/api/videos*` endpoints. Fails closed when OPS_TOKEN is unset.
 */
export function requireOps(req: Request, res: Response): boolean {
  const expected = process.env.OPS_TOKEN;
  const provided = req.header('x-ops-token');
  if (!verifyConstantTimeToken(provided, expected)) {
    res.status(401).json({ error: 'valid x-ops-token required' });
    return false;
  }
  return true;
}

/**
 * Express middleware enforcing Bearer JWT authentication + live database
 * verification of session, user, and active institute membership.
 *
 * Never trusts client-supplied `x-institute-id`, query parameters, or body
 * `institute_id` fields.
 */
export function requireAuth(pool: pg.Pool) {
  return async (req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> => {
    const authHeader = req.header('authorization') ?? '';
    if (!authHeader.startsWith('Bearer ')) {
      res.status(401).json({ error: 'authentication required' });
      return;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      res.status(401).json({ error: 'authentication required' });
      return;
    }

    let claims;
    try {
      claims = await verifyAccessToken(token);
    } catch {
      res.status(401).json({ error: 'invalid or expired token' });
      return;
    }

    try {
      const active = await validateActiveSession(pool, claims.sid, claims.sub);
      if (!active) {
        res.status(401).json({ error: 'session is inactive or revoked' });
        return;
      }

      req.auth = active;
      next();
    } catch {
      res.status(500).json({ error: 'authentication verification failed' });
    }
  };
}

/**
 * Express middleware enforcing role-based authorization on an authenticated request.
 */
export function requireRole(...allowedRoles: UserRole[]) {
  return (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
    if (!req.auth) {
      res.status(401).json({ error: 'authentication required' });
      return;
    }
    if (!allowedRoles.includes(req.auth.role)) {
      res.status(403).json({ error: 'insufficient permissions' });
      return;
    }
    next();
  };
}
