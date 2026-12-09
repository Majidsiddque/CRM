import { isProductionEnv } from './config.js';

const LOCAL_DEV_RESET_BASE_URL = 'http://localhost:3000';
const DEFAULT_RESET_PATH = '/reset-password';
const SAFE_TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export interface PasswordResetDeliveryRequest {
  email: string;
  resetUrl: string;
  expiresAt: Date;
}

export interface PasswordResetDeliveryResult {
  status: 'sent' | 'disabled' | 'failed';
  provider: string;
  errorCode?: string | undefined;
}

export interface PasswordResetDelivery {
  readonly provider: string;
  deliver(request: PasswordResetDeliveryRequest): Promise<PasswordResetDeliveryResult>;
}

export interface CapturePasswordResetDelivery extends PasswordResetDelivery {
  readonly entries: ReadonlyArray<PasswordResetDeliveryRequest>;
  clear(): void;
}

export interface BuildPasswordResetUrlOptions {
  baseUrl?: string | undefined;
  path?: string | undefined;
  env?: Record<string, string | undefined> | undefined;
}

/**
 * Validates the server-configured base URL and constructs a safe password-reset
 * URL without ever trusting incoming request `Host` or `X-Forwarded-Host` headers.
 *
 * Security invariants:
 * - Production (`NODE_ENV=production`) requires an explicit `https://` `PASSWORD_RESET_BASE_URL`.
 * - Rejects embedded credentials, query strings, fragments, and non-HTTP(S) schemes.
 * - Rejects protocol-relative paths (`//...`), backslashes, and path traversal (`..`) to prevent open redirects.
 * - URL-encodes the raw token safely and never logs the token or resulting URL.
 */
export function buildPasswordResetUrl(
  rawToken: string,
  options: BuildPasswordResetUrlOptions = {},
): string {
  const trimmedToken = rawToken.trim();
  if (!SAFE_TOKEN_RE.test(trimmedToken)) {
    throw new Error('Invalid password reset token format');
  }

  const env = options.env ?? process.env;
  const inProd = isProductionEnv(env);
  const configuredBase = (options.baseUrl ?? env.PASSWORD_RESET_BASE_URL ?? '').trim();

  if (!configuredBase && inProd) {
    throw new Error('PASSWORD_RESET_BASE_URL is required in production');
  }

  const effectiveBase = configuredBase || LOCAL_DEV_RESET_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(effectiveBase);
  } catch {
    throw new Error('PASSWORD_RESET_BASE_URL must be a valid URL');
  }

  if (inProd && parsed.protocol !== 'https:') {
    throw new Error('PASSWORD_RESET_BASE_URL must use https:// in production');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('PASSWORD_RESET_BASE_URL must use http:// or https://');
  }
  if (parsed.username || parsed.password) {
    throw new Error('PASSWORD_RESET_BASE_URL must not contain embedded credentials');
  }
  if (parsed.search || parsed.hash) {
    throw new Error('PASSWORD_RESET_BASE_URL must not contain query parameters or fragments');
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('PASSWORD_RESET_BASE_URL must be an origin without a custom path');
  }

  const resetPath = (options.path ?? DEFAULT_RESET_PATH).trim();
  if (
    !resetPath.startsWith('/') ||
    resetPath.startsWith('//') ||
    resetPath.includes('\\') ||
    resetPath.includes('..') ||
    resetPath.includes('?') ||
    resetPath.includes('#')
  ) {
    throw new Error('Invalid password reset path');
  }

  return `${parsed.origin}${resetPath}?token=${encodeURIComponent(trimmedToken)}`;
}

/**
 * Safe default delivery adapter when no external email provider is configured.
 * Never logs the raw token, reset URL, or recipient email PII.
 */
export function createDisabledPasswordResetDelivery(): PasswordResetDelivery {
  return {
    provider: 'disabled',
    async deliver(): Promise<PasswordResetDeliveryResult> {
      return {
        status: 'disabled',
        provider: 'disabled',
      };
    },
  };
}

/**
 * In-memory capture delivery adapter for automated tests.
 */
export function createCapturePasswordResetDelivery(): CapturePasswordResetDelivery {
  const captured: PasswordResetDeliveryRequest[] = [];
  return {
    provider: 'capture',
    get entries(): ReadonlyArray<PasswordResetDeliveryRequest> {
      return captured;
    },
    clear(): void {
      captured.length = 0;
    },
    async deliver(request: PasswordResetDeliveryRequest): Promise<PasswordResetDeliveryResult> {
      captured.push({ ...request });
      return {
        status: 'sent',
        provider: 'capture',
      };
    },
  };
}
