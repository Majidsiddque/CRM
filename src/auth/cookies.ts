import type { Request, Response } from 'express';
import {
  isProductionEnv,
  REFRESH_COOKIE_NAME,
  REFRESH_COOKIE_PATH,
  REFRESH_TOKEN_TTL_SECONDS,
} from './config.js';

/**
 * Parses an HTTP Cookie header into a key/value map without external middleware.
 */
export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const val = part.slice(eq + 1).trim();
    if (key) {
      result[key] = decodeURIComponent(val);
    }
  }
  return result;
}

export function readRefreshCookie(req: Request): string | null {
  const cookies = parseCookies(req.header('cookie'));
  const token = cookies[REFRESH_COOKIE_NAME];
  return token && token.trim() !== '' ? token.trim() : null;
}

export function setRefreshCookie(
  res: Response,
  rawToken: string,
  env: Record<string, string | undefined> = process.env,
): void {
  const parts = [
    `${REFRESH_COOKIE_NAME}=${encodeURIComponent(rawToken)}`,
    `Path=${REFRESH_COOKIE_PATH}`,
    `Max-Age=${REFRESH_TOKEN_TTL_SECONDS}`,
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isProductionEnv(env)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

export function clearRefreshCookie(
  res: Response,
  env: Record<string, string | undefined> = process.env,
): void {
  const parts = [
    `${REFRESH_COOKIE_NAME}=`,
    `Path=${REFRESH_COOKIE_PATH}`,
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
    'HttpOnly',
    'SameSite=Lax',
  ];
  if (isProductionEnv(env)) {
    parts.push('Secure');
  }
  res.setHeader('Set-Cookie', parts.join('; '));
}

/**
 * CSRF protection for cookie-authenticated endpoints (/api/auth/refresh, /api/auth/logout).
 * Rejects `Sec-Fetch-Site: cross-site`, and validates `Origin` (or `Referer`
 * when `Origin` is absent) against the request's Host or AUTH_ALLOWED_ORIGINS.
 */
export function isAllowedOrigin(
  req: Request,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const secFetchSite = (req.header('sec-fetch-site') ?? '').trim().toLowerCase();
  if (secFetchSite === 'cross-site') {
    return false;
  }

  const originOrReferer = req.header('origin') ?? req.header('referer');
  if (!originOrReferer) {
    // Non-browser API clients (curl, server-to-server, tests) omit Origin/Referer.
    // SameSite=Lax cookies + Sec-Fetch-Site/Origin/Referer checks mitigate browser CSRF.
    return true;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originOrReferer);
  } catch {
    return false;
  }

  const inProd = isProductionEnv(env);
  if (inProd && parsedOrigin.protocol !== 'https:') {
    return false;
  }

  const configured = (env.AUTH_ALLOWED_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => Boolean(s) && !s.includes('*'));
  if (configured.includes(parsedOrigin.origin)) {
    return true;
  }

  const host = req.header('host');
  if (host && parsedOrigin.host.toLowerCase() === host.toLowerCase()) {
    return true;
  }

  return false;
}
