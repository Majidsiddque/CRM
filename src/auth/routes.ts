import express from 'express';
import type { Router } from 'express';
import type pg from 'pg';
import {
  consumeLoginChallenge,
  createAuthSession,
  createInstituteUser,
  createLoginChallenge,
  findUserForLogin,
  normalizeEmail,
  revokeSessionById,
  revokeSessionByRefreshToken,
  rotateRefreshToken,
} from './authRepository.js';
import { ALLOWED_ROLES, type UserRole } from './config.js';
import {
  clearRefreshCookie,
  isAllowedOrigin,
  readRefreshCookie,
  setRefreshCookie,
} from './cookies.js';
import { signAccessToken, verifyAccessToken } from './jwt.js';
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
import { createRateLimiter, type RateLimiter } from './rateLimit.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface AuthRoutesOptions {
  loginRateLimiter?: RateLimiter;
  challengeRateLimiter?: RateLimiter;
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

    try {
      const user = await findUserForLogin(pool, normalizedEmail);
      if (!user) {
        await verifyDummyPassword(password);
        res.status(401).json({ error: 'invalid email or password' });
        return;
      }

      const passwordOk = await verifyPassword(password, user.passwordHash);
      if (!passwordOk || !user.userActive || user.memberships.length === 0) {
        res.status(401).json({ error: 'invalid email or password' });
        return;
      }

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
    } catch {
      res.status(500).json({ error: 'login failed' });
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

  return router;
}
