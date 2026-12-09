import { createHash, randomBytes } from 'node:crypto';
import type pg from 'pg';
import {
  INVITATION_TTL_SECONDS,
  LOGIN_CHALLENGE_TTL_SECONDS,
  PASSWORD_RESET_TTL_SECONDS,
  REFRESH_TOKEN_TTL_SECONDS,
  type UserRole,
} from './config.js';
import type { ComputedLockoutKeys } from './lockoutConfig.js';

export interface LoginUserMembership {
  membershipId: string;
  instituteId: string;
  instituteName: string | null;
  role: UserRole;
  membershipActive: boolean;
}

export interface LoginUserRecord {
  userId: string;
  email: string;
  fullName: string;
  passwordHash: string;
  passwordVersion: number;
  userActive: boolean;
  memberships: LoginUserMembership[];
}

export interface ActiveSessionContext {
  userId: string;
  email: string;
  fullName: string;
  instituteId: string;
  membershipId: string;
  role: UserRole;
  sessionId: string;
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url'); // 256 bits of entropy
}

export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export async function findUserForLogin(
  authPool: pg.Pool,
  email: string,
): Promise<LoginUserRecord | null> {
  const normalized = normalizeEmail(email);
  const res = await authPool.query<{
    user_id: string;
    email: string;
    full_name: string;
    password_hash: string;
    password_version: string | number;
    user_active: boolean;
    membership_id: string | null;
    institute_id: string | null;
    institute_name: string | null;
    role: UserRole | null;
    membership_active: boolean | null;
  }>('SELECT * FROM public.auth_find_user_for_login($1)', [normalized]);

  const first = res.rows[0];
  if (!first) return null;

  const memberships: LoginUserMembership[] = [];
  for (const row of res.rows) {
    if (row.membership_id && row.institute_id && row.role && row.membership_active) {
      memberships.push({
        membershipId: row.membership_id,
        instituteId: row.institute_id,
        instituteName: row.institute_name ?? null,
        role: row.role,
        membershipActive: row.membership_active,
      });
    }
  }

  return {
    userId: first.user_id,
    email: first.email,
    fullName: first.full_name,
    passwordHash: first.password_hash,
    passwordVersion: Number(first.password_version),
    userActive: first.user_active,
    memberships,
  };
}

export async function createAuthSession(
  authPool: pg.Pool,
  params: {
    userId: string;
    instituteId: string;
    membershipId: string;
    userAgent: string | null;
    ipAddress: string | null;
    expectedPasswordVersion: number;
    refreshTtlSeconds?: number;
  },
): Promise<{ sessionId: string; familyId: string; rawRefreshToken: string }> {
  const rawRefreshToken = generateRefreshToken();
  const tokenHash = hashRefreshToken(rawRefreshToken);
  const ttl = params.refreshTtlSeconds ?? REFRESH_TOKEN_TTL_SECONDS;
  const expiresAt = new Date(Date.now() + ttl * 1000);

  const res = await authPool.query<{ session_id: string; family_id: string }>(
    'SELECT session_id, family_id FROM public.auth_create_session($1, $2, $3, $4, $5, $6, $7, $8::bigint)',
    [
      params.userId,
      params.instituteId,
      params.membershipId,
      tokenHash,
      expiresAt,
      params.userAgent ? params.userAgent.slice(0, 300) : null,
      params.ipAddress ? params.ipAddress.slice(0, 64) : null,
      params.expectedPasswordVersion,
    ],
  );
  const session = res.rows[0];
  if (!session) throw new Error('Failed to create auth session');
  return {
    sessionId: session.session_id,
    familyId: session.family_id,
    rawRefreshToken,
  };
}

export async function validateActiveSession(
  authPool: pg.Pool,
  sessionId: string,
  userId: string,
): Promise<ActiveSessionContext | null> {
  const res = await authPool.query<{
    user_id: string;
    email: string;
    full_name: string;
    institute_id: string;
    membership_id: string;
    role: UserRole;
    session_id: string;
  }>('SELECT * FROM public.auth_validate_active_session($1, $2)', [sessionId, userId]);

  const row = res.rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    email: row.email,
    fullName: row.full_name,
    instituteId: row.institute_id,
    membershipId: row.membership_id,
    role: row.role,
    sessionId: row.session_id,
  };
}

export type RefreshRotationResult =
  | {
      ok: true;
      newRawRefreshToken: string;
      context: ActiveSessionContext;
    }
  | {
      ok: false;
      reason: 'invalid' | 'expired' | 'revoked' | 'reuse_detected' | 'inactive_account';
    };

/**
 * Atomically rotates a refresh token via `public.auth_rotate_refresh_token`
 * on the dedicated `auth_app_user` connection pool.
 */
export async function rotateRefreshToken(
  authPool: pg.Pool,
  rawToken: string,
  refreshTtlSeconds: number = REFRESH_TOKEN_TTL_SECONDS,
): Promise<RefreshRotationResult> {
  const tokenHash = hashRefreshToken(rawToken);
  const newRawRefreshToken = generateRefreshToken();
  const newHash = hashRefreshToken(newRawRefreshToken);
  const newExpiresAt = new Date(Date.now() + refreshTtlSeconds * 1000);

  const res = await authPool.query<{
    status: 'ok' | 'invalid' | 'expired' | 'revoked' | 'reuse_detected' | 'inactive_account';
    user_id: string | null;
    email: string | null;
    full_name: string | null;
    institute_id: string | null;
    membership_id: string | null;
    role: UserRole | null;
    session_id: string | null;
  }>('SELECT * FROM public.auth_rotate_refresh_token($1, $2, $3)', [
    tokenHash,
    newHash,
    newExpiresAt,
  ]);

  const row = res.rows[0];
  if (!row) {
    return { ok: false, reason: 'invalid' };
  }
  if (row.status !== 'ok') {
    return { ok: false, reason: row.status };
  }
  if (
    !row.user_id ||
    !row.email ||
    !row.full_name ||
    !row.institute_id ||
    !row.membership_id ||
    !row.role ||
    !row.session_id
  ) {
    throw new Error('Incomplete session context returned from auth_rotate_refresh_token');
  }

  return {
    ok: true,
    newRawRefreshToken,
    context: {
      userId: row.user_id,
      email: row.email,
      fullName: row.full_name,
      instituteId: row.institute_id,
      membershipId: row.membership_id,
      role: row.role,
      sessionId: row.session_id,
    },
  };
}

export async function revokeSessionById(
  authPool: pg.Pool,
  sessionId: string,
  reason = 'logout',
): Promise<void> {
  await authPool.query('SELECT public.auth_revoke_session($1, NULL, $2)', [sessionId, reason]);
}

export async function revokeSessionByRefreshToken(
  authPool: pg.Pool,
  rawToken: string,
  reason = 'logout',
): Promise<void> {
  const tokenHash = hashRefreshToken(rawToken);
  await authPool.query('SELECT public.auth_revoke_session(NULL, $1, $2)', [tokenHash, reason]);
}

/**
 * Provisions a new user and membership inside the verified active ADMIN actor's
 * own institute. The database function verifies actor session, active status,
 * and ADMIN role directly and derives target institute_id from the actor.
 */
export async function createInstituteUser(
  authPool: pg.Pool,
  params: {
    actorSessionId: string;
    actorUserId: string;
    email: string;
    fullName: string;
    passwordHash: string;
    role: UserRole;
  },
): Promise<{
  id: string;
  email: string;
  fullName: string;
  instituteId: string;
  membershipId: string;
  role: UserRole;
}> {
  const normalized = normalizeEmail(params.email);
  const res = await authPool.query<{
    id: string;
    email: string;
    full_name: string;
    institute_id: string;
    membership_id: string;
    role: UserRole;
  }>('SELECT * FROM public.auth_create_institute_user($1, $2, $3, $4, $5, $6)', [
    params.actorSessionId,
    params.actorUserId,
    normalized,
    params.fullName.trim(),
    params.passwordHash,
    params.role,
  ]);
  const created = res.rows[0];
  if (!created) throw new Error('Failed to create institute user');
  return {
    id: created.id,
    email: created.email,
    fullName: created.full_name,
    instituteId: created.institute_id,
    membershipId: created.membership_id,
    role: created.role,
  };
}

export async function createLoginChallenge(
  authPool: pg.Pool,
  params: {
    userId: string;
    allowedInstituteIds: string[];
    expectedPasswordVersion: number;
    ttlSeconds?: number;
  },
): Promise<{ challengeId: string; rawChallenge: string; expiresIn: number }> {
  const rawChallenge = generateRefreshToken(); // 256 bits CSPRNG
  const challengeHash = hashRefreshToken(rawChallenge);
  const ttlSeconds = params.ttlSeconds ?? LOGIN_CHALLENGE_TTL_SECONDS;

  // Compute expiration using PostgreSQL database time (`now()`) so the
  // DB-enforced 5-minute maximum lifetime is never affected by app/DB clock skew.
  const res = await authPool.query<{ id: string }>(
    'SELECT public.auth_create_login_challenge($1, $2, $3::uuid[], now() + make_interval(secs => $4), $5::bigint) AS id',
    [
      params.userId,
      challengeHash,
      params.allowedInstituteIds,
      ttlSeconds,
      params.expectedPasswordVersion,
    ],
  );
  const id = res.rows[0]?.id;
  if (!id) throw new Error('Failed to create login challenge');

  return {
    challengeId: id,
    rawChallenge,
    expiresIn: ttlSeconds,
  };
}

export type LoginChallengeConsumeResult =
  | {
      ok: true;
      sessionId: string;
      familyId: string;
      rawRefreshToken: string;
      context: ActiveSessionContext;
    }
  | {
      ok: false;
      reason: 'invalid' | 'expired' | 'revoked' | 'replayed' | 'forbidden';
    };

/**
 * Atomically consumes a single-use login challenge, verifies the selected
 * institute membership, invalidates other unused challenges for the user, and
 * creates the authenticated session + hashed refresh token in one transaction.
 */
export async function consumeLoginChallenge(
  authPool: pg.Pool,
  params: {
    rawChallenge: string;
    instituteId: string;
    userAgent: string | null;
    ipAddress: string | null;
    refreshTtlSeconds?: number;
  },
): Promise<LoginChallengeConsumeResult> {
  const challengeHash = hashRefreshToken(params.rawChallenge);
  const rawRefreshToken = generateRefreshToken();
  const refreshHash = hashRefreshToken(rawRefreshToken);
  const ttl = params.refreshTtlSeconds ?? REFRESH_TOKEN_TTL_SECONDS;
  const sessionExpiresAt = new Date(Date.now() + ttl * 1000);

  const res = await authPool.query<{
    status: 'ok' | 'invalid' | 'expired' | 'revoked' | 'replayed' | 'forbidden';
    session_id: string | null;
    family_id: string | null;
    user_id: string | null;
    email: string | null;
    full_name: string | null;
    institute_id: string | null;
    membership_id: string | null;
    role: UserRole | null;
  }>('SELECT * FROM public.auth_consume_login_challenge($1, $2, $3, $4, $5, $6)', [
    challengeHash,
    params.instituteId,
    refreshHash,
    sessionExpiresAt,
    params.userAgent ? params.userAgent.slice(0, 300) : null,
    params.ipAddress ? params.ipAddress.slice(0, 64) : null,
  ]);

  const row = res.rows[0];
  if (!row) {
    return { ok: false, reason: 'invalid' };
  }
  if (row.status !== 'ok') {
    return { ok: false, reason: row.status };
  }
  if (
    !row.session_id ||
    !row.family_id ||
    !row.user_id ||
    !row.email ||
    !row.full_name ||
    !row.institute_id ||
    !row.membership_id ||
    !row.role
  ) {
    throw new Error('Incomplete session context returned from auth_consume_login_challenge');
  }

  return {
    ok: true,
    sessionId: row.session_id,
    familyId: row.family_id,
    rawRefreshToken,
    context: {
      userId: row.user_id,
      email: row.email,
      fullName: row.full_name,
      instituteId: row.institute_id,
      membershipId: row.membership_id,
      role: row.role,
      sessionId: row.session_id,
    },
  };
}

export const DEFAULT_LOCKOUT_MAX_IN_FLIGHT = 2;
export const DEFAULT_LOCKOUT_LEASE_SECONDS = 10;
export const DEFAULT_LOCKOUT_PRUNE_OLDER_THAN_SECONDS = 24 * 60 * 60;
export const DEFAULT_LOCKOUT_PRUNE_BATCH_SIZE = 1000;

export interface LoginSlotAcquisitionResult {
  allowed: boolean;
  retryAfterSeconds: number;
  slotId: string | null;
  distributedRisk: boolean;
}

export interface LoginFailureRecordResult {
  isLocked: boolean;
  retryAfterSeconds: number;
  distributedRisk: boolean;
}

export interface LoginLockoutPruneResult {
  deletedLockouts: number;
  deletedSlots: number;
  skipped: boolean;
}

/**
 * Atomically checks progressive login lockout state across primary + optional
 * secondary HMAC key versions and acquires a renewable in-flight slot lease.
 */
export async function acquireLoginSlot(
  authPool: pg.Pool,
  params: {
    keys: ComputedLockoutKeys;
    maxInFlight?: number;
    leaseSeconds?: number;
  },
): Promise<LoginSlotAcquisitionResult> {
  const { keys } = params;
  const maxInFlight = params.maxInFlight ?? DEFAULT_LOCKOUT_MAX_IN_FLIGHT;
  const leaseSeconds = params.leaseSeconds ?? DEFAULT_LOCKOUT_LEASE_SECONDS;

  const res = await authPool.query<{
    allowed: boolean;
    retry_after_seconds: number;
    slot_id: string | null;
    distributed_risk: boolean;
  }>(
    'SELECT allowed, retry_after_seconds, slot_id, distributed_risk FROM public.auth_acquire_login_slot($1::smallint, $2, $3, $4::smallint, $5, $6, $7::integer, $8::integer)',
    [
      keys.keyVersion,
      keys.ipEmailKey,
      keys.emailKey,
      keys.secondaryKeyVersion,
      keys.secondaryIpEmailKey,
      keys.secondaryEmailKey,
      maxInFlight,
      leaseSeconds,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to acquire login slot');
  }

  return {
    allowed: Boolean(row.allowed),
    retryAfterSeconds: Number(row.retry_after_seconds ?? 0),
    slotId: row.slot_id ?? null,
    distributedRisk: Boolean(row.distributed_risk),
  };
}

/**
 * Renews an active login slot lease (clamped by DB to <= 15s per heartbeat and
 * <= 60s total lifetime). Returns false if the slot is null, expired, or released.
 */
export async function renewLoginSlot(
  authPool: pg.Pool,
  slotId: string | null | undefined,
  leaseSeconds: number = DEFAULT_LOCKOUT_LEASE_SECONDS,
): Promise<boolean> {
  if (!slotId) return false;

  const res = await authPool.query<{ renewed: boolean }>(
    'SELECT public.auth_renew_login_slot($1::uuid, $2::integer) AS renewed',
    [slotId, leaseSeconds],
  );
  return res.rows[0]?.renewed === true;
}

/**
 * Atomically records a failed login attempt (mirroring identical logical counts
 * across primary + optional secondary HMAC key versions) and releases the slot.
 */
export async function recordLoginFailure(
  authPool: pg.Pool,
  params: {
    slotId?: string | null;
    keys: ComputedLockoutKeys;
  },
): Promise<LoginFailureRecordResult> {
  const { keys } = params;
  const res = await authPool.query<{
    is_locked: boolean;
    retry_after_seconds: number;
    distributed_risk: boolean;
  }>(
    'SELECT is_locked, retry_after_seconds, distributed_risk FROM public.auth_record_login_failure($1::uuid, $2::smallint, $3, $4, $5::smallint, $6, $7)',
    [
      params.slotId ?? null,
      keys.keyVersion,
      keys.ipEmailKey,
      keys.emailKey,
      keys.secondaryKeyVersion,
      keys.secondaryIpEmailKey,
      keys.secondaryEmailKey,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to record login failure');
  }

  return {
    isLocked: Boolean(row.is_locked),
    retryAfterSeconds: Number(row.retry_after_seconds ?? 0),
    distributedRisk: Boolean(row.distributed_risk),
  };
}

/**
 * Clears ONLY the `ip_email` progressive lockout row(s) across primary and
 * optional secondary HMAC key versions (preserving global `email` risk state)
 * and releases the request's slot.
 */
export async function clearLoginLockout(
  authPool: pg.Pool,
  params: {
    slotId?: string | null;
    keys: Pick<
      ComputedLockoutKeys,
      'keyVersion' | 'ipEmailKey' | 'secondaryKeyVersion' | 'secondaryIpEmailKey'
    >;
  },
): Promise<void> {
  const { keys } = params;
  await authPool.query(
    'SELECT public.auth_clear_login_lockout($1::uuid, $2::smallint, $3, $4::smallint, $5)',
    [
      params.slotId ?? null,
      keys.keyVersion,
      keys.ipEmailKey,
      keys.secondaryKeyVersion,
      keys.secondaryIpEmailKey,
    ],
  );
}

/**
 * Idempotently releases a specific in-flight login slot (safe no-op if null or
 * already released by failure recording or lockout clearing).
 */
export async function releaseLoginSlot(
  authPool: pg.Pool,
  slotId: string | null | undefined,
): Promise<void> {
  if (!slotId) return;
  await authPool.query('SELECT public.auth_release_login_slot($1::uuid)', [slotId]);
}

/**
 * Runs bounded stale-row cleanup for expired lockouts and expired slots under
 * singleton advisory lock 804213 (`skipped = true` when another instance holds it).
 */
export async function pruneStaleLoginLockouts(
  authPool: pg.Pool,
  options?: {
    olderThanSeconds?: number;
    batchSize?: number;
  },
): Promise<LoginLockoutPruneResult> {
  const olderThanSeconds = options?.olderThanSeconds ?? DEFAULT_LOCKOUT_PRUNE_OLDER_THAN_SECONDS;
  const batchSize = options?.batchSize ?? DEFAULT_LOCKOUT_PRUNE_BATCH_SIZE;

  const res = await authPool.query<{
    deleted_lockouts: number;
    deleted_slots: number;
    skipped: boolean;
  }>(
    'SELECT deleted_lockouts, deleted_slots, skipped FROM public.auth_prune_stale_login_lockouts(make_interval(secs => $1::double precision), $2::integer)',
    [olderThanSeconds, batchSize],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to prune stale login lockouts');
  }

  return {
    deletedLockouts: Number(row.deleted_lockouts ?? 0),
    deletedSlots: Number(row.deleted_slots ?? 0),
    skipped: Boolean(row.skipped),
  };
}

export interface CreatedInvitation {
  id: string;
  instituteId: string;
  invitedByUserId: string;
  email: string;
  role: UserRole;
  createdAt: Date;
  expiresAt: Date;
  rawToken: string;
}

/**
 * Creates a single-use, 24-hour user invitation scoped strictly to the verified
 * ADMIN actor's institute. Generates a 256-bit CSPRNG token and persists ONLY
 * its 64-character SHA-256 hash in PostgreSQL via `public.auth_create_invitation`.
 */
export async function createInvitation(
  authPool: pg.Pool,
  params: {
    actorSessionId: string;
    actorUserId: string;
    email: string;
    role: UserRole;
    ttlSeconds?: number;
  },
): Promise<CreatedInvitation> {
  const rawToken = generateRefreshToken(); // 256 bits CSPRNG
  const tokenHash = hashRefreshToken(rawToken);
  const ttlSeconds = params.ttlSeconds ?? INVITATION_TTL_SECONDS;
  const normalized = normalizeEmail(params.email);

  const res = await authPool.query<{
    id: string;
    institute_id: string;
    invited_by_user_id: string;
    email: string;
    role: UserRole;
    created_at: Date;
    expires_at: Date;
  }>(
    'SELECT id, institute_id, invited_by_user_id, email, role, created_at, expires_at FROM public.auth_create_invitation($1::uuid, $2::uuid, $3, $4, $5, $6::integer)',
    [
      params.actorSessionId,
      params.actorUserId,
      normalized,
      params.role,
      tokenHash,
      ttlSeconds,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to create invitation');
  }

  return {
    id: row.id,
    instituteId: row.institute_id,
    invitedByUserId: row.invited_by_user_id,
    email: row.email,
    role: row.role,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    rawToken,
  };
}

export interface ValidatedInvitation {
  invitationId: string;
  instituteId: string;
  email: string;
  role: UserRole;
  expiresAt: Date;
  userExists: boolean;
}

export interface AcceptedInvitation {
  userId: string;
  membershipId: string;
  instituteId: string;
  email: string;
  fullName: string;
  role: UserRole;
}

/**
 * Validates an invitation token without consuming it.
 * Hashes the raw token with SHA-256 and delegates lookup to `public.auth_validate_invitation`.
 */
export async function validateInvitationToken(
  authPool: pg.Pool,
  rawToken: string,
): Promise<ValidatedInvitation | null> {
  const tokenHash = hashRefreshToken(rawToken);
  const res = await authPool.query<{
    invitation_id: string;
    institute_id: string;
    email: string;
    role: UserRole;
    expires_at: Date;
    user_exists: boolean;
  }>(
    'SELECT invitation_id, institute_id, email, role, expires_at, user_exists FROM public.auth_validate_invitation($1)',
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    invitationId: row.invitation_id,
    instituteId: row.institute_id,
    email: row.email,
    role: row.role,
    expiresAt: row.expires_at,
    userExists: Boolean(row.user_exists),
  };
}

/**
 * Atomically creates a new user + institute membership and consumes the invitation.
 * Rejects existing emails (SQLSTATE 23505) without overwriting their password.
 */
export async function acceptInvitationNewUser(
  authPool: pg.Pool,
  params: {
    rawToken: string;
    fullName?: string | undefined;
    passwordHash: string;
  },
): Promise<AcceptedInvitation> {
  const tokenHash = hashRefreshToken(params.rawToken);
  const res = await authPool.query<{
    user_id: string;
    membership_id: string;
    institute_id: string;
    email: string;
    full_name: string;
    role: UserRole;
  }>(
    'SELECT user_id, membership_id, institute_id, email, full_name, role FROM public.auth_accept_invitation_new_user($1, $2, $3)',
    [tokenHash, params.fullName ?? '', params.passwordHash],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to accept invitation');
  }
  return {
    userId: row.user_id,
    membershipId: row.membership_id,
    instituteId: row.institute_id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
  };
}

/**
 * Atomically attaches an authenticated existing user to the invited institute
 * and consumes the invitation, preserving their password and existing memberships.
 */
export async function acceptInvitationExistingUser(
  authPool: pg.Pool,
  params: {
    actorSessionId: string;
    actorUserId: string;
    rawToken: string;
  },
): Promise<AcceptedInvitation> {
  const tokenHash = hashRefreshToken(params.rawToken);
  const res = await authPool.query<{
    user_id: string;
    membership_id: string;
    institute_id: string;
    email: string;
    full_name: string;
    role: UserRole;
  }>(
    'SELECT user_id, membership_id, institute_id, email, full_name, role FROM public.auth_accept_invitation_existing_user($1::uuid, $2::uuid, $3)',
    [params.actorSessionId, params.actorUserId, tokenHash],
  );
  const row = res.rows[0];
  if (!row) {
    throw new Error('Failed to accept invitation');
  }
  return {
    userId: row.user_id,
    membershipId: row.membership_id,
    instituteId: row.institute_id,
    email: row.email,
    fullName: row.full_name,
    role: row.role,
  };
}

export interface CreatedPasswordReset {
  resetId: string;
  userId: string;
  email: string;
  createdAt: Date;
  expiresAt: Date;
  rawToken: string;
}

export interface ValidatedPasswordReset {
  resetId: string;
  userId: string;
  expiresAt: Date;
}

/**
 * Generates a 256-bit CSPRNG password-reset token in memory and persists ONLY
 * its 64-character SHA-256 hash via `public.auth_create_password_reset`.
 * Returns `null` when no active account matches the normalized email.
 */
export async function createPasswordReset(
  authPool: pg.Pool,
  params: {
    email: string;
    ttlSeconds?: number | undefined;
  },
): Promise<CreatedPasswordReset | null> {
  const rawToken = generateRefreshToken(); // 256 bits CSPRNG
  const tokenHash = hashRefreshToken(rawToken);
  const ttlSeconds = params.ttlSeconds ?? PASSWORD_RESET_TTL_SECONDS;
  const normalized = normalizeEmail(params.email);

  const res = await authPool.query<{
    reset_id: string;
    user_id: string;
    email: string;
    created_at: Date;
    expires_at: Date;
  }>(
    'SELECT reset_id, user_id, email, created_at, expires_at FROM public.auth_create_password_reset($1, $2, $3::integer)',
    [normalized, tokenHash, ttlSeconds],
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    resetId: row.reset_id,
    userId: row.user_id,
    email: row.email,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    rawToken,
  };
}

/**
 * Non-consuming validation of a password-reset token.
 * Hashes the raw token with SHA-256 and delegates lookup to `public.auth_validate_password_reset`.
 */
export async function validatePasswordResetToken(
  authPool: pg.Pool,
  rawToken: string,
): Promise<ValidatedPasswordReset | null> {
  const tokenHash = hashRefreshToken(rawToken);
  const res = await authPool.query<{
    reset_id: string;
    user_id: string;
    expires_at: Date;
  }>(
    'SELECT reset_id, user_id, expires_at FROM public.auth_validate_password_reset($1)',
    [tokenHash],
  );

  const row = res.rows[0];
  if (!row) return null;

  return {
    resetId: row.reset_id,
    userId: row.user_id,
    expiresAt: row.expires_at,
  };
}

/**
 * Revokes a single specific unconsumed password-reset record (e.g., when delivery
 * fails after token creation). Never accepts or handles raw tokens.
 */
export async function revokePasswordReset(
  authPool: pg.Pool,
  params: {
    resetId: string;
    userId: string;
  },
): Promise<boolean> {
  const res = await authPool.query<{ revoked: boolean }>(
    'SELECT public.auth_revoke_password_reset($1::uuid, $2::uuid) AS revoked',
    [params.resetId, params.userId],
  );
  return Boolean(res.rows[0]?.revoked);
}

/**
 * Atomically consumes a password-reset token, replaces the user's Argon2id
 * password hash, increments `users.password_version`, and revokes all refresh
 * tokens, sessions across every institute, and pending login challenges.
 * Sends only the SHA-256 token hash and Argon2id password hash to PostgreSQL.
 */
export async function completePasswordReset(
  authPool: pg.Pool,
  params: {
    rawToken: string;
    passwordHash: string;
  },
): Promise<void> {
  const tokenHash = hashRefreshToken(params.rawToken);
  const res = await authPool.query<{ completed: boolean }>(
    'SELECT public.auth_complete_password_reset($1, $2) AS completed',
    [tokenHash, params.passwordHash],
  );
  if (!res.rows[0]?.completed) {
    throw new Error('Failed to complete password reset');
  }
}
