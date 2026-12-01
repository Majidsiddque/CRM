// Single source of truth for which database the automated tests may touch.
//
// Tests never read DATABASE_URL (that is the development database) and never
// fall back to a default. They require an explicit TEST_DATABASE_URL that matches
// an exact allowlist:
//
//   local test database (disposable container) : 127.0.0.1:55433 or [::1]:55433
//   GitHub Actions service database            : localhost:5432
//
// and always the database name `crm_test`. Anything else is rejected, including the
// development port 55432, any other port, any remote host, a missing port, and any
// query string or fragment (a `?host=` parameter could silently redirect the pool).
//
// Error messages never contain the connection string or password.

export const TEST_DATABASE_NAME = 'crm_test';

/** Exact host:port pairs that are allowed. URL.hostname keeps brackets for IPv6. */
export const ALLOWED_TEST_ENDPOINTS: readonly string[] = [
  '127.0.0.1:55433',
  '[::1]:55433',
  'localhost:5432',
];

export function getTestDatabaseUrl(): string {
  const raw = process.env.TEST_DATABASE_URL;
  if (raw === undefined || raw.trim() === '') {
    throw new Error(
      'TEST_DATABASE_URL is not set. Tests refuse to run without an explicit disposable ' +
        'test database (see TESTING.md). DATABASE_URL is never used by tests.',
    );
  }
  const value = raw.trim();

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid URL (expected postgres://user:pass@127.0.0.1:55433/crm_test).');
  }

  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new Error('TEST_DATABASE_URL must use the postgres:// or postgresql:// scheme.');
  }

  if (url.port === '') {
    throw new Error('TEST_DATABASE_URL must include an explicit port.');
  }

  if (url.port === '55432') {
    throw new Error('TEST_DATABASE_URL must not use port 55432, which is reserved for the development database.');
  }

  const endpoint = `${url.hostname.toLowerCase()}:${url.port}`;
  if (!ALLOWED_TEST_ENDPOINTS.includes(endpoint)) {
    throw new Error(
      `TEST_DATABASE_URL host and port are not allowed. Allowed: ${ALLOWED_TEST_ENDPOINTS.join(', ')}.`,
    );
  }

  if (url.search !== '' || url.hash !== '') {
    throw new Error('TEST_DATABASE_URL must not contain a query string or fragment.');
  }

  let dbName: string;
  try {
    dbName = decodeURIComponent(url.pathname.replace(/^\//, ''));
  } catch {
    throw new Error('TEST_DATABASE_URL has an invalid database name.');
  }
  if (dbName !== TEST_DATABASE_NAME) {
    throw new Error(`TEST_DATABASE_URL database name must be exactly "${TEST_DATABASE_NAME}".`);
  }

  return value;
}
