import { randomUUID } from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  getAuthJwtConfig,
} from './config.js';

const ALLOWED_ALGORITHMS = ['HS256'] as const;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SignAccessTokenInput {
  userId: string;
  sessionId: string;
  expiresInSeconds?: number;
}

export interface VerifiedAccessToken {
  sub: string;
  sid: string;
  jti: string;
  iss: string;
  aud: string;
  iat: number;
  exp: number;
}

/**
 * Signs a short-lived HS256 JWT access token containing only minimal session
 * identifiers (sub, sid, jti, iss, aud, iat, exp). No passwords or PII.
 */
export async function signAccessToken(
  input: SignAccessTokenInput,
  env: Record<string, string | undefined> = process.env,
): Promise<{ token: string; jti: string; expiresIn: number }> {
  const config = getAuthJwtConfig(env);
  const jti = randomUUID();
  const expiresIn = input.expiresInSeconds ?? ACCESS_TOKEN_TTL_SECONDS;

  const token = await new SignJWT({ sid: input.sessionId })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setSubject(input.userId)
    .setIssuer(config.issuer)
    .setAudience(config.audience)
    .setJti(jti)
    .setIssuedAt()
    .setExpirationTime(`${expiresIn}s`)
    .sign(config.secret);

  return { token, jti, expiresIn };
}

/**
 * Verifies a JWT access token strictly against the HS256 allowlist, configured
 * secret, issuer, audience, expiry, and required claims (sub, sid, jti, iat, exp).
 */
export async function verifyAccessToken(
  token: string,
  env: Record<string, string | undefined> = process.env,
): Promise<VerifiedAccessToken> {
  const config = getAuthJwtConfig(env);
  const { payload } = await jwtVerify(token, config.secret, {
    algorithms: [...ALLOWED_ALGORITHMS],
    issuer: config.issuer,
    audience: config.audience,
  });

  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const sid = typeof payload.sid === 'string' ? payload.sid : '';
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  const iss = typeof payload.iss === 'string' ? payload.iss : '';
  const aud =
    typeof payload.aud === 'string'
      ? payload.aud
      : Array.isArray(payload.aud) && typeof payload.aud[0] === 'string'
        ? payload.aud[0]
        : '';

  if (
    !UUID_RE.test(sub) ||
    !UUID_RE.test(sid) ||
    !UUID_RE.test(jti) ||
    typeof payload.iat !== 'number' ||
    typeof payload.exp !== 'number'
  ) {
    throw new Error('JWT is missing required claims');
  }

  return { sub, sid, jti, iss, aud, iat: payload.iat, exp: payload.exp };
}
