import { createHmac, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import express from 'express';
import type { Router } from 'express';
import type pg from 'pg';
import {
  acceptInvitationExistingUser,
  acceptInvitationNewUser,
  acquireLoginSlot,
  clearLoginLockout,
  completePasswordReset,
  consumeLoginChallenge,
  createAuthSession,
  createInstituteUser,
  createInvitation,
  createLoginChallenge,
  createPasswordReset,
  DEFAULT_LOCKOUT_LEASE_SECONDS,
  DEFAULT_LOCKOUT_MAX_IN_FLIGHT,
  findUserForLogin,
  normalizeEmail,
  recordLoginFailure,
  releaseLoginSlot,
  renewLoginSlot,
  revokePasswordReset,
  revokeSessionById,
  revokeSessionByRefreshToken,
  rotateRefreshToken,
  validateInvitationToken,
  validatePasswordResetToken,
} from './authRepository.js';
import {
  defaultPasswordResetArgon2Gate,
  type ConcurrencyGate,
} from './concurrencyGate.js';
import { ALLOWED_ROLES, type UserRole } from './config.js';
import {
  clearRefreshCookie,
  isAllowedOrigin,
  readRefreshCookie,
  setRefreshCookie,
} from './cookies.js';
import { signAccessToken, verifyAccessToken } from './jwt.js';
import {
  computeLockoutKeys,
  getLockoutHmacConfig,
  type LockoutHmacConfig,
} from './lockoutConfig.js';
import {
  requireAuth,
  requireRole,
  type AuthenticatedRequest,
} from './middleware.js';
import {
  hashPassword,
  validatePasswordInput,
  verifyDummyPassword,
  verifyPassword,
} from './password.js';
import {
  buildPasswordResetUrl,
  createDisabledPasswordResetDelivery,
  type PasswordResetDelivery,
} from './passwordResetDelivery.js';
import { createRateLimiter, type RateLimiter } from './rateLimit.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const INVITE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const SAFE_ERROR_CODE_RE = /^[A-Za-z0-9_:-]{1,48}$/;
const DEFAULT_LOCKOUT_HEARTBEAT_MS = 4_000;
const PASSWORD_RESET_PUBLIC_MESSAGE =
  'If an account with that email exists, a password reset link has been sent.';

function sanitizeDeliveryErrorCode(raw: unknown): string {
  if (typeof raw === 'string' && SAFE_ERROR_CODE_RE.test(raw.trim())) {
    return raw.trim().toUpperCase();
  }
  return 'DELIVERY_ERROR';
}

export interface DistributedRiskSecurityEvent {
  event: 'auth.login.distributed_risk';
  emailKeyPrefix: string;
  ipBucket: string;
  keyVersion: number;
  timestamp: string;
}

export interface PasswordResetOperationalEvent {
  event: 'auth.password_reset.delivery_disabled' | 'auth.password_reset.delivery_failed';
  provider: string;
  errorCode?: string | undefined;
  timestamp: string;
}

export interface AuthRoutesOptions {
  loginRateLimiter?: RateLimiter;
  challengeRateLimiter?: RateLimiter;
  invitationAdminRateLimiter?: RateLimiter;
  invitationIpRateLimiter?: RateLimiter;
  invitationValidateRateLimiter?: RateLimiter;
  invitationAcceptRateLimiter?: RateLimiter;
  passwordResetRequestIpRateLimiter?: RateLimiter;
  passwordResetRequestEmailRateLimiter?: RateLimiter;
  passwordResetConfirmRateLimiter?: RateLimiter;
  passwordResetHashGate?: ConcurrencyGate;
  passwordResetDelivery?: PasswordResetDelivery;
  passwordResetBaseUrl?: string;
  onPasswordResetDeliveryEvent?: (event: PasswordResetOperationalEvent) => void;
  lockoutConfig?: LockoutHmacConfig;
  lockoutHeartbeatMs?: number;
  lockoutLeaseSeconds?: number;
  lockoutMaxInFlight?: number;
  onSecurityEvent?: (event: DistributedRiskSecurityEvent) => void;
  renewLoginSlotFn?: typeof renewLoginSlot;
  verifyPasswordFn?: typeof verifyPassword;
  hashPasswordFn?: typeof hashPassword;
  nowMs?: () => number;
}

export function authRoutes(pool: pg.Pool, options: AuthRoutesOptions = {}): Router {
  const router = express.Router();
  const loginLimiter =
    options.loginRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 20,
    });
  const ipSprayLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    maxAttempts: 100,
  });
  const challengeLimiter =
    options.challengeRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 30,
    });
  const invitationAdminLimiter =
    options.invitationAdminRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 30,
    });
  const invitationIpLimiter =
    options.invitationIpRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 60,
    });
  const invitationValidateLimiter =
    options.invitationValidateRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 30,
    });
  const invitationAcceptLimiter =
    options.invitationAcceptRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 20,
    });
  const passwordResetRequestIpLimiter =
    options.passwordResetRequestIpRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 10,
    });
  const passwordResetRequestEmailLimiter =
    options.passwordResetRequestEmailRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 5,
    });
  const passwordResetConfirmLimiter =
    options.passwordResetConfirmRateLimiter ??
    createRateLimiter({
      windowMs: 15 * 60 * 1000,
      maxAttempts: 20,
    });
  const passwordResetHashGate =
    options.passwordResetHashGate ?? defaultPasswordResetArgon2Gate;
  const passwordResetDelivery =
    options.passwordResetDelivery ?? createDisabledPasswordResetDelivery();
  // Ephemeral per-process 32-byte key for pseudonymous in-memory email rate-limiter keys (L-1).
  const passwordResetEmailLimiterHmacKey = randomBytes(32);
  const onPasswordResetDeliveryEvent =
    options.onPasswordResetDeliveryEvent ??
    ((ev: PasswordResetOperationalEvent) => {
      console.warn(JSON.stringify(ev));
    });
  const resolveLockoutConfig = (): LockoutHmacConfig =>
    options.lockoutConfig ?? getLockoutHmacConfig(process.env);
  const lockoutHeartbeatMs = options.lockoutHeartbeatMs ?? DEFAULT_LOCKOUT_HEARTBEAT_MS;
  const lockoutLeaseSeconds = options.lockoutLeaseSeconds ?? DEFAULT_LOCKOUT_LEASE_SECONDS;
  const lockoutMaxInFlight = options.lockoutMaxInFlight ?? DEFAULT_LOCKOUT_MAX_IN_FLIGHT;
  const onSecurityEvent =
    options.onSecurityEvent ??
    ((ev: DistributedRiskSecurityEvent) => {
      console.warn(JSON.stringify(ev));
    });
  const renewSlotImpl = options.renewLoginSlotFn ?? renewLoginSlot;
  const verifyPasswordImpl = options.verifyPasswordFn ?? verifyPassword;
  const hashPasswordImpl = options.hashPasswordFn ?? hashPassword;
  const nowMsImpl = options.nowMs ?? (() => performance.now());
  const clampedLeaseSeconds = Math.max(1, Math.min(Math.trunc(lockoutLeaseSeconds), 15));
  const clampedLeaseMs = clampedLeaseSeconds * 1000;

  // POST /api/auth/login
  router.post('/api/auth/login', async (req, res) => {
    const { email, password, instituteId } = (req.body ?? {}) as {
      email?: unknown;
      password?: unknown;
      instituteId?: unknown;
    };

    if (
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      !EMAIL_RE.test(email.trim()) ||
      password.length === 0
    ) {
      res.status(400).json({ error: 'valid email and password are required' });
      return;
    }

    const requestedInstituteId =
      typeof instituteId === 'string' && instituteId.trim() !== ''
        ? instituteId.trim()
        : null;

    const normalizedEmail = normalizeEmail(email);
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const ipLimit = ipSprayLimiter.check(`ip:${ip}`);
    if (!ipLimit.allowed) {
      res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
      res.status(429).json({ error: 'too many login attempts; please try again later' });
      return;
    }
    const limit = loginLimiter.check(`${ip}:${normalizedEmail}`);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({ error: 'too many login attempts; please try again later' });
      return;
    }

    let activeSlotId: string | null = null;
    let leaseLost = false;
    let leaseDeadlineMs = 0;
    let heartbeatStopped = false;
    let renewInFlight = false;
    const renewalState: { inFlight: Promise<void> | null } = { inFlight: null };
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

    const stopHeartbeat = (): void => {
      heartbeatStopped = true;
      if (heartbeatTimer !== null) {
        globalThis.clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const awaitInFlightRenewal = async (): Promise<void> => {
      const pending = renewalState.inFlight;
      if (pending !== null) {
        await pending.catch(() => undefined);
      }
    };

    const releaseActiveSlot = async (): Promise<void> => {
      stopHeartbeat();
      await awaitInFlightRenewal();
      if (activeSlotId) {
        const toRelease = activeSlotId;
        activeSlotId = null;
        await releaseLoginSlot(pool, toRelease).catch(() => undefined);
      }
    };

    try {
      const lockoutKeys = computeLockoutKeys(resolveLockoutConfig(), ip, normalizedEmail);
      let riskLogged = false;
      const emitDistributedRisk = (): void => {
        if (riskLogged) return;
        riskLogged = true;
        onSecurityEvent({
          event: 'auth.login.distributed_risk',
          emailKeyPrefix: lockoutKeys.emailKey.slice(0, 8),
          ipBucket: lockoutKeys.ipBucket,
          keyVersion: lockoutKeys.keyVersion,
          timestamp: new Date().toISOString(),
        });
      };

      // L2 distributed admission check + renewable slot acquisition (before user lookup / Argon2id)
      const acquireStartedMs = nowMsImpl();
      const admission = await acquireLoginSlot(pool, {
        keys: lockoutKeys,
        maxInFlight: lockoutMaxInFlight,
        leaseSeconds: lockoutLeaseSeconds,
      });
      if (admission.distributedRisk) {
        emitDistributedRisk();
      }
      if (!admission.allowed) {
        res.setHeader('Retry-After', String(Math.max(1, admission.retryAfterSeconds)));
        res.status(429).json({ error: 'too many login attempts; please try again later' });
        return;
      }

      activeSlotId = admission.slotId;
      // Conservative monotonic deadline anchored before slot acquisition completed.
      leaseDeadlineMs = acquireStartedMs + clampedLeaseMs;

      // 4-second unref'd heartbeat renewal while Argon2id and DB work execute
      if (activeSlotId && lockoutHeartbeatMs > 0) {
        heartbeatTimer = globalThis.setInterval(() => {
          if (heartbeatStopped || renewInFlight || !activeSlotId) return;
          const slotToRenew = activeSlotId;
          const renewStartedMs = nowMsImpl();
          renewInFlight = true;
          const renewal = renewSlotImpl(pool, slotToRenew, lockoutLeaseSeconds)
            .then((renewed) => {
              if (renewed) {
                leaseDeadlineMs = Math.max(leaseDeadlineMs, renewStartedMs + clampedLeaseMs);
              } else {
                leaseLost = true;
                stopHeartbeat();
              }
            })
            .catch(() => {
              leaseLost = true;
              stopHeartbeat();
            })
            .finally(() => {
              renewInFlight = false;
              if (renewalState.inFlight === renewal) {
                renewalState.inFlight = null;
              }
            });
          renewalState.inFlight = renewal;
        }, lockoutHeartbeatMs);
        heartbeatTimer.unref?.();
      }

      const handleLoginFailure = async (): Promise<void> => {
        stopHeartbeat();
        await awaitInFlightRenewal();
        const failure = await recordLoginFailure(pool, {
          slotId: activeSlotId,
          keys: lockoutKeys,
        });
        activeSlotId = null;
        if (failure.distributedRisk) {
          emitDistributedRisk();
        }
        if (failure.isLocked) {
          res.setHeader('Retry-After', String(Math.max(1, failure.retryAfterSeconds)));
          res.status(429).json({ error: 'too many login attempts; please try again later' });
          return;
        }
        res.status(401).json({ error: 'invalid email or password' });
      };

      const user = await findUserForLogin(pool, normalizedEmail);
      if (!user) {
        await verifyDummyPassword(password);
        await handleLoginFailure();
        return;
      }

      const passwordOk = await verifyPasswordImpl(password, user.passwordHash);
      if (!passwordOk || !user.userActive || user.memberships.length === 0) {
        await handleLoginFailure();
        return;
      }

      // Stop scheduling new heartbeats and wait for any in-flight renewal to settle
      // before checking whether the distributed login lease is still valid.
      stopHeartbeat();
      await awaitInFlightRenewal();

      // Fail closed if the heartbeat detected lease loss, the conservative monotonic
      // deadline has elapsed, or PostgreSQL cannot confirm active slot ownership.
      if (leaseLost || !activeSlotId || nowMsImpl() >= leaseDeadlineMs) {
        await releaseActiveSlot();
        res.status(503).json({ error: 'login temporarily unavailable; please try again' });
        return;
      }

      const leaseConfirmed = await renewSlotImpl(pool, activeSlotId, lockoutLeaseSeconds).catch(
        () => false,
      );
      if (!leaseConfirmed) {
        leaseLost = true;
        await releaseActiveSlot();
        res.status(503).json({ error: 'login temporarily unavailable; please try again' });
        return;
      }

      // Clear ONLY ip_email lockout rows immediately after credential + membership
      // verification succeeds and BEFORE checking optional requestedInstituteId.
      await clearLoginLockout(pool, {
        slotId: activeSlotId,
        keys: lockoutKeys,
      });
      activeSlotId = null;

      // Multi-institute accounts: after password verification, require explicit
      // selection from the authenticated user's own verified memberships.
      let selectedMembership = user.memberships[0]!;
      if (requestedInstituteId !== null) {
        const matched = user.memberships.find((m) => m.instituteId === requestedInstituteId);
        if (!matched) {
          res.status(403).json({ error: 'not a member of the requested institute' });
          return;
        }
        selectedMembership = matched;
      } else if (user.memberships.length > 1) {
        const challenge = await createLoginChallenge(pool, {
          userId: user.userId,
          allowedInstituteIds: user.memberships.map((m) => m.instituteId),
          expectedPasswordVersion: user.passwordVersion,
        });
        res.status(200).json({
          requiresInstituteSelection: true,
          challenge: challenge.rawChallenge,
          expiresIn: challenge.expiresIn,
          memberships: user.memberships.map((m) => ({
            instituteId: m.instituteId,
            instituteName: m.instituteName,
            role: m.role,
          })),
        });
        return;
      }

      const session = await createAuthSession(pool, {
        userId: user.userId,
        instituteId: selectedMembership.instituteId,
        membershipId: selectedMembership.membershipId,
        userAgent: req.header('user-agent') ?? null,
        ipAddress: ip,
        expectedPasswordVersion: user.passwordVersion,
      });

      const signed = await signAccessToken({
        userId: user.userId,
        sessionId: session.sessionId,
      });

      setRefreshCookie(res, session.rawRefreshToken);
      res.status(200).json({
        accessToken: signed.token,
        tokenType: 'Bearer',
        expiresIn: signed.expiresIn,
        user: {
          id: user.userId,
          email: user.email,
          fullName: user.fullName,
          instituteId: selectedMembership.instituteId,
          role: selectedMembership.role,
        },
      });
    } catch (err) {
      await releaseActiveSlot();
      const pgErr = err as { code?: string };
      // Map ONLY the designated stale-credential SQLSTATE ('P0401') to generic 401;
      // arbitrary DB permission failures (e.g. '42501') remain 500.
      if (pgErr.code === 'P0401') {
        res.status(401).json({ error: 'invalid email or password' });
        return;
      }
      res.status(500).json({ error: 'login failed' });
    } finally {
      await releaseActiveSlot();
    }
  });

  // POST /api/auth/select-institute — atomically consumes a single-use login
  // challenge and creates the authenticated session for the verified institute.
  router.post('/api/auth/select-institute', async (req, res) => {
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const challengeLimit = challengeLimiter.check(`challenge:${ip}`);
    if (!challengeLimit.allowed) {
      res.setHeader('Retry-After', String(challengeLimit.retryAfterSeconds));
      res.status(429).json({ error: 'too many attempts; please try again later' });
      return;
    }

    const { challenge, instituteId } = (req.body ?? {}) as {
      challenge?: unknown;
      instituteId?: unknown;
    };

    if (
      typeof challenge !== 'string' ||
      challenge.trim().length < 20 ||
      typeof instituteId !== 'string' ||
      !UUID_RE.test(instituteId.trim())
    ) {
      res.status(400).json({ error: 'valid login challenge and instituteId are required' });
      return;
    }

    try {
      const consumed = await consumeLoginChallenge(pool, {
        rawChallenge: challenge.trim(),
        instituteId: instituteId.trim(),
        userAgent: req.header('user-agent') ?? null,
        ipAddress: ip,
      });

      if (!consumed.ok) {
        if (consumed.reason === 'forbidden') {
          res.status(403).json({ error: 'unable to sign in to the selected institute' });
          return;
        }
        res.status(401).json({ error: 'login challenge is invalid or expired; please sign in again' });
        return;
      }

      const signed = await signAccessToken({
        userId: consumed.context.userId,
        sessionId: consumed.context.sessionId,
      });

      setRefreshCookie(res, consumed.rawRefreshToken);
      res.status(200).json({
        accessToken: signed.token,
        tokenType: 'Bearer',
        expiresIn: signed.expiresIn,
        user: {
          id: consumed.context.userId,
          email: consumed.context.email,
          fullName: consumed.context.fullName,
          instituteId: consumed.context.instituteId,
          role: consumed.context.role,
        },
      });
    } catch {
      res.status(500).json({ error: 'institute selection failed' });
    }
  });

  // POST /api/auth/refresh
  router.post('/api/auth/refresh', async (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'invalid request origin' });
      return;
    }

    const rawRefresh = readRefreshCookie(req);
    if (!rawRefresh) {
      res.status(401).json({ error: 'refresh token required' });
      return;
    }

    try {
      const rotated = await rotateRefreshToken(pool, rawRefresh);
      if (!rotated.ok) {
        clearRefreshCookie(res);
        res.status(401).json({ error: 'invalid or expired refresh token' });
        return;
      }

      const signed = await signAccessToken({
        userId: rotated.context.userId,
        sessionId: rotated.context.sessionId,
      });

      setRefreshCookie(res, rotated.newRawRefreshToken);
      res.status(200).json({
        accessToken: signed.token,
        tokenType: 'Bearer',
        expiresIn: signed.expiresIn,
        user: {
          id: rotated.context.userId,
          email: rotated.context.email,
          fullName: rotated.context.fullName,
          instituteId: rotated.context.instituteId,
          role: rotated.context.role,
        },
      });
    } catch {
      res.status(500).json({ error: 'token refresh failed' });
    }
  });

  // POST /api/auth/logout
  router.post('/api/auth/logout', async (req, res) => {
    if (!isAllowedOrigin(req)) {
      res.status(403).json({ error: 'invalid request origin' });
      return;
    }

    try {
      const rawRefresh = readRefreshCookie(req);
      if (rawRefresh) {
        await revokeSessionByRefreshToken(pool, rawRefresh, 'logout');
      }

      const authHeader = req.header('authorization') ?? '';
      if (authHeader.startsWith('Bearer ')) {
        try {
          const claims = await verifyAccessToken(authHeader.slice('Bearer '.length).trim());
          await revokeSessionById(pool, claims.sid, 'logout');
        } catch {
          // Ignore expired/invalid access token during logout.
        }
      }

      clearRefreshCookie(res);
      res.status(204).send();
    } catch {
      clearRefreshCookie(res);
      res.status(500).json({ error: 'logout failed' });
    }
  });

  // GET /api/auth/me
  router.get('/api/auth/me', requireAuth(pool), (req: AuthenticatedRequest, res) => {
    const auth = req.auth!;
    res.json({
      id: auth.userId,
      email: auth.email,
      fullName: auth.fullName,
      instituteId: auth.instituteId,
      membershipId: auth.membershipId,
      role: auth.role,
      sessionId: auth.sessionId,
    });
  });

  // POST /api/auth/register — ADMIN-only account provisioning within the admin's institute.
  router.post(
    '/api/auth/register',
    requireAuth(pool),
    requireRole('ADMIN'),
    async (req: AuthenticatedRequest, res) => {
      const auth = req.auth!;
      const { email, fullName, password, role } = (req.body ?? {}) as {
        email?: unknown;
        fullName?: unknown;
        password?: unknown;
        role?: unknown;
      };

      if (typeof email !== 'string' || !EMAIL_RE.test(email.trim())) {
        res.status(400).json({ error: 'valid email is required' });
        return;
      }
      if (typeof fullName !== 'string' || fullName.trim().length < 2 || fullName.trim().length > 150) {
        res.status(400).json({ error: 'fullName must be between 2 and 150 characters' });
        return;
      }
      const assignedRole = (typeof role === 'string' ? role.trim().toUpperCase() : 'STAFF') as UserRole;
      if (!ALLOWED_ROLES.includes(assignedRole)) {
        res.status(400).json({ error: 'role must be ADMIN, STAFF, or VIEWER' });
        return;
      }

      let validPassword: string;
      try {
        validPassword = validatePasswordInput(password);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'invalid password' });
        return;
      }

      try {
        const passwordHash = await hashPassword(validPassword);
        // Database function verifies actorSessionId + actorUserId + ADMIN role
        // and derives target institute_id strictly from the verified actor membership.
        const created = await createInstituteUser(pool, {
          actorSessionId: auth.sessionId,
          actorUserId: auth.userId,
          email,
          fullName,
          passwordHash,
          role: assignedRole,
        });
        res.status(201).json(created);
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          res.status(409).json({ error: 'a user with that email already exists' });
          return;
        }
        if (pgErr.code === '42501') {
          res.status(403).json({ error: 'insufficient permissions' });
          return;
        }
        res.status(500).json({ error: 'user registration failed' });
      }
    },
  );

  // POST /api/auth/invitations — ADMIN-only single-use 24-hour invitation creation.
  // Derives institute_id strictly from the authenticated actor session (never from client input).
  // Returns the raw 256-bit invitation token once with no-store headers; only its SHA-256 hash is persisted.
  router.post(
    '/api/auth/invitations',
    requireAuth(pool),
    requireRole('ADMIN'),
    async (req: AuthenticatedRequest, res) => {
      const auth = req.auth!;
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const adminLimit = invitationAdminLimiter.check(`admin:${auth.userId}`);
      if (!adminLimit.allowed) {
        res.setHeader('Retry-After', String(adminLimit.retryAfterSeconds));
        res.status(429).json({ error: 'too many invitation requests; please try again later' });
        return;
      }
      const ipLimit = invitationIpLimiter.check(`ip:${ip}`);
      if (!ipLimit.allowed) {
        res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
        res.status(429).json({ error: 'too many invitation requests; please try again later' });
        return;
      }

      const { email, role } = (req.body ?? {}) as {
        email?: unknown;
        role?: unknown;
      };

      if (
        typeof email !== 'string' ||
        !EMAIL_RE.test(email.trim()) ||
        email.trim().length > 255
      ) {
        res.status(400).json({ error: 'valid email is required' });
        return;
      }

      if (role !== undefined && typeof role !== 'string') {
        res.status(400).json({ error: 'role must be ADMIN, STAFF, or VIEWER' });
        return;
      }

      const assignedRole = (role === undefined ? 'STAFF' : role.trim().toUpperCase()) as UserRole;
      if (!ALLOWED_ROLES.includes(assignedRole)) {
        res.status(400).json({ error: 'role must be ADMIN, STAFF, or VIEWER' });
        return;
      }

      try {
        const created = await createInvitation(pool, {
          actorSessionId: auth.sessionId,
          actorUserId: auth.userId,
          email,
          role: assignedRole,
        });

        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Pragma', 'no-cache');
        res.status(201).json({
          invitation: {
            id: created.id,
            instituteId: created.instituteId,
            email: created.email,
            role: created.role,
            createdAt: created.createdAt.toISOString(),
            expiresAt: created.expiresAt.toISOString(),
          },
          inviteToken: created.rawToken,
        });
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === '23505') {
          res.status(409).json({
            error: 'an active invitation or membership already exists for this email',
          });
          return;
        }
        if (pgErr.code === '42501') {
          res.status(403).json({ error: 'insufficient permissions' });
          return;
        }
        res.status(500).json({ error: 'invitation creation failed' });
      }
    },
  );

  // POST /api/auth/invitations/validate — Non-consuming invitation token validation.
  // Hashes token with SHA-256 and resolves via dedicated RLS lookup helper.
  router.post('/api/auth/invitations/validate', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = invitationValidateLimiter.check(`ip:${ip}`);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({ error: 'too many invitation validation requests; please try again later' });
      return;
    }

    const { token } = (req.body ?? {}) as { token?: unknown };
    if (typeof token !== 'string' || !INVITE_TOKEN_RE.test(token.trim())) {
      res.status(400).json({ error: 'invalid or expired invitation' });
      return;
    }

    try {
      const valid = await validateInvitationToken(pool, token.trim());
      if (!valid) {
        res.status(400).json({ error: 'invalid or expired invitation' });
        return;
      }

      res.status(200).json({
        valid: true,
        invitation: {
          instituteId: valid.instituteId,
          email: valid.email,
          role: valid.role,
          expiresAt: valid.expiresAt.toISOString(),
          userExists: valid.userExists,
        },
      });
    } catch {
      res.status(500).json({ error: 'invitation validation failed' });
    }
  });

  // POST /api/auth/invitations/accept — Atomic new-user invitation acceptance.
  // Rejects existing accounts with 409 so passwords can NEVER be overwritten unauthenticated.
  // Does not automatically issue a session; users sign in via POST /api/auth/login.
  router.post('/api/auth/invitations/accept', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = invitationAcceptLimiter.check(`ip:${ip}`);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({ error: 'too many invitation acceptance requests; please try again later' });
      return;
    }

    const { token, password, fullName } = (req.body ?? {}) as {
      token?: unknown;
      password?: unknown;
      fullName?: unknown;
    };

    if (typeof token !== 'string' || !INVITE_TOKEN_RE.test(token.trim())) {
      res.status(400).json({ error: 'invalid or expired invitation' });
      return;
    }

    let validatedPassword: string;
    try {
      validatedPassword = validatePasswordInput(password);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    if (fullName !== undefined && (typeof fullName !== 'string' || fullName.trim().length > 150)) {
      res.status(400).json({ error: 'fullName must be a string up to 150 characters' });
      return;
    }

    try {
      const trimmedToken = token.trim();
      // Pre-validate before expensive Argon2id hashing to prevent unauthenticated CPU/memory DoS.
      // Does NOT consume or reserve the token; acceptInvitationNewUser atomically re-validates
      // under FOR UPDATE before creating the account and consuming the invitation.
      const precheck = await validateInvitationToken(pool, trimmedToken);
      if (!precheck) {
        res.status(400).json({ error: 'invalid or expired invitation' });
        return;
      }
      if (precheck.userExists) {
        res.status(409).json({
          error: 'an account with this email already exists; please sign in to accept the invitation',
        });
        return;
      }

      const passwordHash = await hashPasswordImpl(validatedPassword);
      const accepted = await acceptInvitationNewUser(pool, {
        rawToken: trimmedToken,
        fullName: fullName === undefined ? undefined : fullName.trim(),
        passwordHash,
      });

      res.status(201).json({
        user: {
          id: accepted.userId,
          email: accepted.email,
          fullName: accepted.fullName,
        },
        membership: {
          id: accepted.membershipId,
          instituteId: accepted.instituteId,
          role: accepted.role,
        },
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === 'P0002') {
        res.status(400).json({ error: 'invalid or expired invitation' });
        return;
      }
      if (pgErr.code === '23505') {
        res.status(409).json({
          error: 'an account with this email already exists; please sign in to accept the invitation',
        });
        return;
      }
      res.status(500).json({ error: 'invitation acceptance failed' });
    }
  });

  // POST /api/auth/invitations/accept-existing — Authenticated existing-user acceptance.
  // Verifies live session in DB, compares normalized emails, preserves existing password & memberships.
  router.post(
    '/api/auth/invitations/accept-existing',
    requireAuth(pool),
    async (req: AuthenticatedRequest, res) => {
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Pragma', 'no-cache');

      const auth = req.auth!;
      const ip = req.ip || req.socket.remoteAddress || 'unknown';
      const userLimit = invitationAcceptLimiter.check(`user:${auth.userId}`);
      if (!userLimit.allowed) {
        res.setHeader('Retry-After', String(userLimit.retryAfterSeconds));
        res.status(429).json({
          error: 'too many invitation acceptance requests; please try again later',
        });
        return;
      }
      const ipLimit = invitationAcceptLimiter.check(`ip:${ip}`);
      if (!ipLimit.allowed) {
        res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
        res.status(429).json({
          error: 'too many invitation acceptance requests; please try again later',
        });
        return;
      }

      const { token } = (req.body ?? {}) as { token?: unknown };
      if (typeof token !== 'string' || !INVITE_TOKEN_RE.test(token.trim())) {
        res.status(400).json({ error: 'invalid or expired invitation' });
        return;
      }

      try {
        const accepted = await acceptInvitationExistingUser(pool, {
          actorSessionId: auth.sessionId,
          actorUserId: auth.userId,
          rawToken: token.trim(),
        });

        res.status(200).json({
          user: {
            id: accepted.userId,
            email: accepted.email,
            fullName: accepted.fullName,
          },
          membership: {
            id: accepted.membershipId,
            instituteId: accepted.instituteId,
            role: accepted.role,
          },
        });
      } catch (err) {
        const pgErr = err as { code?: string };
        if (pgErr.code === 'P0002') {
          res.status(400).json({ error: 'invalid or expired invitation' });
          return;
        }
        if (pgErr.code === '42501') {
          res.status(403).json({ error: 'invitation email does not match authenticated user' });
          return;
        }
        if (pgErr.code === '23505') {
          res.status(409).json({ error: 'user is already an active member of this institute' });
          return;
        }
        res.status(500).json({ error: 'invitation acceptance failed' });
      }
    },
  );

  // POST /api/auth/password-reset/request — Account-enumeration-safe password reset request.
  // Never returns the raw token or URL; returns the identical 200 payload for existing,
  // nonexistent, and inactive accounts. Rate-limited per IP and per privacy-hashed email.
  router.post('/api/auth/password-reset/request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const { email } = (req.body ?? {}) as { email?: unknown };
    if (
      typeof email !== 'string' ||
      !EMAIL_RE.test(email.trim()) ||
      email.trim().length > 255
    ) {
      res.status(400).json({ error: 'valid email is required' });
      return;
    }

    const normalizedEmail = normalizeEmail(email);
    const ip = req.ip || req.socket.remoteAddress || 'unknown';

    const ipLimit = passwordResetRequestIpLimiter.check(`ip:${ip}`);
    if (!ipLimit.allowed) {
      res.setHeader('Retry-After', String(ipLimit.retryAfterSeconds));
      res.status(429).json({
        error: 'too many password reset requests; please try again later',
      });
      return;
    }

    // Apply email-based limiter to normalized requested email regardless of account existence,
    // keyed by per-process HMAC-SHA256 so plaintext emails are never stored or dictionary-reversible.
    const emailLimitKey = `email:${createHmac('sha256', passwordResetEmailLimiterHmacKey)
      .update(normalizedEmail)
      .digest('hex')}`;
    const emailLimit = passwordResetRequestEmailLimiter.check(emailLimitKey);
    if (!emailLimit.allowed) {
      res.setHeader('Retry-After', String(emailLimit.retryAfterSeconds));
      res.status(429).json({
        error: 'too many password reset requests; please try again later',
      });
      return;
    }

    // M-1A: When delivery is disabled (no email provider configured), do not persist
    // an unusable active reset token; emit a sanitized operational event and return 200.
    if (passwordResetDelivery.provider === 'disabled') {
      onPasswordResetDeliveryEvent({
        event: 'auth.password_reset.delivery_disabled',
        provider: passwordResetDelivery.provider,
        timestamp: new Date().toISOString(),
      });
      res.status(200).json({ message: PASSWORD_RESET_PUBLIC_MESSAGE });
      return;
    }

    const revokeCreatedResetSafely = async (resetId: string, userId: string): Promise<void> => {
      try {
        await revokePasswordReset(pool, { resetId, userId });
      } catch {
        onPasswordResetDeliveryEvent({
          event: 'auth.password_reset.delivery_failed',
          provider: passwordResetDelivery.provider,
          errorCode: 'RESET_REVOCATION_FAILED',
          timestamp: new Date().toISOString(),
        });
      }
    };

    try {
      const created = await createPasswordReset(pool, { email: normalizedEmail });
      if (created) {
        let resetUrl: string;
        try {
          resetUrl = buildPasswordResetUrl(created.rawToken, {
            baseUrl: options.passwordResetBaseUrl,
          });
        } catch {
          await revokeCreatedResetSafely(created.resetId, created.userId);
          onPasswordResetDeliveryEvent({
            event: 'auth.password_reset.delivery_failed',
            provider: passwordResetDelivery.provider,
            errorCode: 'INVALID_RESET_BASE_URL',
            timestamp: new Date().toISOString(),
          });
          res.status(200).json({ message: PASSWORD_RESET_PUBLIC_MESSAGE });
          return;
        }

        // NOTE (M-2 deferred): When a real external email provider is integrated,
        // dispatch delivery via a durable job/outbox rather than awaiting external
        // network RTT synchronously in the public request path.
        try {
          const deliveryResult = await passwordResetDelivery.deliver({
            email: created.email,
            resetUrl,
            expiresAt: created.expiresAt,
          });
          if (deliveryResult.status === 'disabled') {
            await revokeCreatedResetSafely(created.resetId, created.userId);
            onPasswordResetDeliveryEvent({
              event: 'auth.password_reset.delivery_disabled',
              provider: deliveryResult.provider,
              timestamp: new Date().toISOString(),
            });
          } else if (deliveryResult.status === 'failed') {
            await revokeCreatedResetSafely(created.resetId, created.userId);
            onPasswordResetDeliveryEvent({
              event: 'auth.password_reset.delivery_failed',
              provider: deliveryResult.provider,
              errorCode: sanitizeDeliveryErrorCode(deliveryResult.errorCode),
              timestamp: new Date().toISOString(),
            });
          }
        } catch (err) {
          await revokeCreatedResetSafely(created.resetId, created.userId);
          const errCode = (err as { code?: unknown } | null)?.code;
          onPasswordResetDeliveryEvent({
            event: 'auth.password_reset.delivery_failed',
            provider: passwordResetDelivery.provider,
            errorCode: sanitizeDeliveryErrorCode(errCode),
            timestamp: new Date().toISOString(),
          });
        }
      }
    } catch {
      onPasswordResetDeliveryEvent({
        event: 'auth.password_reset.delivery_failed',
        provider: passwordResetDelivery.provider,
        errorCode: 'RESET_REQUEST_FAILED',
        timestamp: new Date().toISOString(),
      });
    }

    res.status(200).json({ message: PASSWORD_RESET_PUBLIC_MESSAGE });
  });

  // POST /api/auth/password-reset/confirm — Atomic password replacement + account-wide
  // session, refresh-token-family, and login-challenge revocation.
  // Accepts ONLY `{ token, newPassword }`. Pre-validates before bounded Argon2id hashing.
  router.post('/api/auth/password-reset/confirm', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Pragma', 'no-cache');

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const limit = passwordResetConfirmLimiter.check(`ip:${ip}`);
    if (!limit.allowed) {
      res.setHeader('Retry-After', String(limit.retryAfterSeconds));
      res.status(429).json({
        error: 'too many password reset attempts; please try again later',
      });
      return;
    }

    const { token, newPassword } = (req.body ?? {}) as {
      token?: unknown;
      newPassword?: unknown;
    };

    if (typeof token !== 'string' || !INVITE_TOKEN_RE.test(token.trim())) {
      res.status(400).json({ error: 'invalid or expired password reset token' });
      return;
    }

    let validatedPassword: string;
    try {
      validatedPassword = validatePasswordInput(newPassword);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
      return;
    }

    const trimmedToken = token.trim();

    try {
      // Pre-validate before acquiring an Argon2id gate slot or hashing.
      const precheck = await validatePasswordResetToken(pool, trimmedToken);
      if (!precheck) {
        res.status(400).json({ error: 'invalid or expired password reset token' });
        return;
      }

      const releaseHashSlot = passwordResetHashGate.tryAcquire();
      if (!releaseHashSlot) {
        res.setHeader('Retry-After', '1');
        res.status(503).json({ error: 'service temporarily busy; please try again' });
        return;
      }

      let passwordHash: string;
      try {
        passwordHash = await hashPasswordImpl(validatedPassword);
      } finally {
        releaseHashSlot();
      }

      await completePasswordReset(pool, {
        rawToken: trimmedToken,
        passwordHash,
      });

      clearRefreshCookie(res);
      res.status(200).json({
        message: 'Password has been reset successfully. Please sign in with your new password.',
      });
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === 'P0002') {
        res.status(400).json({ error: 'invalid or expired password reset token' });
        return;
      }
      res.status(500).json({ error: 'password reset failed' });
    }
  });

  return router;
}
