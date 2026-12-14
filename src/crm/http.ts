import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import type { PoolClient } from 'pg';
import type { AuthenticatedRequest, AuthContext } from '../auth/middleware.js';

/** Runs `fn` in a transaction scoped to one institute (RLS). Writers must `commit`. */
export type AsInstitute = <T>(instituteId: string, fn: (c: PoolClient) => Promise<T>) => Promise<T>;

export interface CrmDeps {
  asInstitute: AsInstitute;
  /** requireAuth(authPool): verifies the JWT and the live session. */
  authenticated: RequestHandler;
  /** Pool for the auth runtime role (team management goes through its functions). */
  authPool: pg.Pool;
}

/** An error whose message is safe to show to the user. */
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export const badRequest = (message: string) => new HttpError(400, message);
export const notFound = (what: string) => new HttpError(404, `${what} not found`);

/**
 * Wraps an async route: HttpError -> its status and message; a PostgreSQL
 * constraint error -> 400 with a plain explanation; anything else -> 500
 * without internal details.
 */
export function route(
  fn: (req: AuthenticatedRequest & { auth: AuthContext }, res: Response) => Promise<void>,
): RequestHandler {
  return (req: Request, res: Response) => {
    fn(req as AuthenticatedRequest & { auth: AuthContext }, res).catch((error: unknown) => {
      if (res.headersSent) return;
      if (error instanceof HttpError) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      const pg = error as { code?: string; constraint?: string; message?: string };
      const known = pg.constraint ? CONSTRAINT_MESSAGES[pg.constraint] : undefined;
      if (known) {
        res.status(400).json({ error: known });
        return;
      }
      if (pg.code === '42501') {
        res.status(403).json({ error: 'insufficient permissions' });
        return;
      }
      if (pg.code === '23503') {
        res.status(400).json({ error: 'This record is still in use (for example it has payments), so it cannot be removed.' });
        return;
      }
      if (pg.code === '23505' || pg.code === '23514' || pg.code === '22001' || pg.code === '22P02' || pg.code === '22007' || pg.code === '22008') {
        res.status(400).json({ error: 'Some of the values are not valid.' });
        return;
      }
      console.error('crm route failed:', (error as Error).message);
      res.status(500).json({ error: 'Something went wrong. Please try again.' });
    });
  };
}

/** Friendly messages for unique constraints a user can actually hit. */
const CONSTRAINT_MESSAGES: Record<string, string> = {
  uq_students_institute_attendance_pin: 'That attendance PIN is already used by another student.',
  uq_attendance_devices_serial: 'This machine is already linked to an institute.',
};

// ---------------------------------------------------------------- input parsing
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export type Body = Record<string, unknown>;
export const body = (req: Request): Body =>
  req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? (req.body as Body) : {};

/** Trimmed text with control characters removed; empty -> null. */
export function optText(value: unknown, max: number, field: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' && typeof value !== 'number') throw badRequest(`${field} must be text`);
  // eslint-disable-next-line no-control-regex
  const clean = String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
  if (clean.length > max) throw badRequest(`${field} must be at most ${max} characters`);
  return clean || null;
}

export function text(value: unknown, max: number, field: string): string {
  const v = optText(value, max, field);
  if (!v) throw badRequest(`${field} is required`);
  return v;
}

export function optUuid(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw badRequest(`${field} is not valid`);
  return value;
}

export function uuidParam(value: unknown, what: string): string {
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw notFound(what);
  return value;
}

export function optDate(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' || !DATE_RE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw badRequest(`${field} must be a date (YYYY-MM-DD)`);
  }
  return value;
}

export function optInt(value: unknown, field: string, min: number, max: number): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(n) || n < min || n > max) throw badRequest(`${field} must be a whole number between ${min} and ${max}`);
  return n;
}

/** Money in paise: a non-negative integer below 10 crore rupees. */
export function paise(value: unknown, field: string, { allowZero = false } = {}): number {
  const n = optInt(value, field, allowZero ? 0 : 1, 100_000_000_000);
  if (n === null) throw badRequest(`${field} is required`);
  return n;
}

/** Phone numbers: digits with optional +, spaces, dashes and brackets; 7-15 digits. */
export function optPhone(value: unknown, field: string): string | null {
  const v = optText(value, 20, field);
  if (!v) return null;
  const digits = v.replace(/[\s()+-]/g, '');
  if (!/^\d{7,15}$/.test(digits)) throw badRequest(`${field} is not a valid phone number`);
  return v;
}

export function optEmail(value: unknown, field: string): string | null {
  const v = optText(value, 160, field);
  if (!v) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw badRequest(`${field} is not a valid email address`);
  return v.toLowerCase();
}

export function oneOf<T extends string>(value: unknown, allowed: readonly T[], field: string, fallback?: T): T {
  if ((value === undefined || value === null || value === '') && fallback !== undefined) return fallback;
  const found = allowed.find((a) => a === value);
  if (!found) throw badRequest(`${field} must be one of: ${allowed.join(', ')}`);
  return found;
}

/** True when the request body has this key (so PATCH can tell "clear" from "leave alone"). */
export const has = (b: Body, key: string) => Object.prototype.hasOwnProperty.call(b, key);

/** Today's date in India (the institutes' time zone), as YYYY-MM-DD. */
export function todayIst(now = new Date()): string {
  return new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
}
