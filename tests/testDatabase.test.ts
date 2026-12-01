import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

// Pure validation tests: no database connection is ever opened here.
const PW = 'S3cretPw-do-not-leak';
const url = (hostPort: string, db = 'crm_test', extra = '') => `postgres://app_user:${PW}@${hostPort}/${db}${extra}`;

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.TEST_DATABASE_URL;
});
afterEach(() => {
  if (saved === undefined) delete process.env.TEST_DATABASE_URL;
  else process.env.TEST_DATABASE_URL = saved;
});

function check(value: string | undefined): string {
  if (value === undefined) delete process.env.TEST_DATABASE_URL;
  else process.env.TEST_DATABASE_URL = value;
  return getTestDatabaseUrl();
}

describe('getTestDatabaseUrl: accepted configurations', () => {
  it.each([
    ['local IPv4 test database', url('127.0.0.1:55433')],
    ['local IPv6 test database', url('[::1]:55433')],
    ['GitHub Actions service database', url('localhost:5432')],
    ['postgresql:// scheme', `postgresql://app_user:${PW}@127.0.0.1:55433/crm_test`],
  ])('%s', (_label, value) => {
    expect(check(value)).toBe(value);
  });

  it('trims surrounding whitespace', () => {
    expect(check(`  ${url('127.0.0.1:55433')}\n`)).toBe(url('127.0.0.1:55433'));
  });
});

describe('getTestDatabaseUrl: rejected configurations', () => {
  it.each([
    ['missing variable', undefined],
    ['empty value', ''],
    ['blank value', '   '],
    ['malformed URL', 'not a url'],
    ['unsupported protocol (mysql)', `mysql://app_user:${PW}@127.0.0.1:55433/crm_test`],
    ['unsupported protocol (http)', `http://app_user:${PW}@127.0.0.1:55433/crm_test`],
    ['development port 55432', url('127.0.0.1:55432')],
    ['development port on localhost', url('localhost:55432')],
    ['missing port', url('127.0.0.1')],
    ['unexpected port', url('127.0.0.1:6543')],
    ['CI port on the local-container address', url('127.0.0.1:5432')],
    ['local-container port on localhost', url('localhost:55433')],
    ['remote host', url('db.example.com:5432')],
    ['remote IP', url('10.0.0.5:55433')],
    ['other loopback address', url('127.0.0.2:55433')],
    ['wildcard address', url('0.0.0.0:55433')],
    ['host that merely starts with localhost', url('localhost.evil.com:5432')],
    ['database postgres', url('127.0.0.1:55433', 'postgres')],
    ['database ending in _test but not crm_test', url('127.0.0.1:55433', 'other_test')],
    ['database crm_test with suffix', url('127.0.0.1:55433', 'crm_test2')],
    ['database name in wrong case', url('127.0.0.1:55433', 'CRM_TEST')],
    ['missing database name', url('127.0.0.1:55433', '')],
    ['host override via query string', url('127.0.0.1:55433', 'crm_test', '?host=db.example.com')],
    ['fragment', url('127.0.0.1:55433', 'crm_test', '#x')],
  ])('%s', (_label, value) => {
    expect(() => check(value)).toThrow();
  });

  it('never includes the password or the full URL in any error message', () => {
    const bad = [
      url('127.0.0.1:55432'),
      url('db.example.com:5432'),
      url('127.0.0.1:55433', 'postgres'),
      url('127.0.0.1'),
      url('127.0.0.1:55433', 'crm_test', '?host=evil'),
      `mysql://app_user:${PW}@127.0.0.1:55433/crm_test`,
      `postgres://app_user:${PW}@[bad`,
    ];
    for (const value of bad) {
      let message = '';
      try {
        check(value);
      } catch (e) {
        message = (e as Error).message;
      }
      expect(message).not.toBe('');
      expect(message).not.toContain(PW);
      expect(message).not.toContain('app_user');
      expect(message).not.toContain(value);
    }
  });
});
