
import { spawn, type ChildProcess } from 'node:child_process';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createAuthenticatedTestUser,
  ensureTestJwtEnv,
  getTestAuthDatabaseUrl,
  TEST_JWT_SECRET,
} from './helpers/testAuth.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const PORT = 3100;
const BASE_URL = `http://127.0.0.1:${PORT}`;

const instituteA = '11111111-1111-1111-1111-111111111111';
const instituteB = '22222222-2222-2222-2222-222222222222';

const authPool = new pg.Pool({ connectionString: getTestAuthDatabaseUrl() });
let server: ChildProcess;
let tokenA = '';
let tokenB = '';

async function waitForServer() {
  for (let i = 0; i < 30; i++) {
    if (server.exitCode !== null) {
      throw new Error('Backend process exited before becoming ready');
    }

    try {
      const response = await fetch(`${BASE_URL}/health`);

      if (response.ok) {
        return;
      }
    } catch {
      // Server is not ready yet.
    }

    await new Promise(resolve => setTimeout(resolve, 1000));
  }

  throw new Error('Backend did not start within 30 seconds');
}

async function attack(action: string) {
  const response = await fetch(`${BASE_URL}/api/attack`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      as: instituteA,
      target: instituteB,
      action,
    }),
  });

  if (!response.ok) {
    throw new Error(`Attack endpoint returned HTTP ${response.status}`);
  }

  return response.json() as Promise<{ result: string }>;
}

describe('API and institute data isolation', () => {
  beforeAll(async () => {
    ensureTestJwtEnv();
    server = spawn(
      process.execPath,
      ['--import', 'tsx', 'src/index.ts'],
      {
        env: {
          ...process.env,
          // Never inherit a development database: the child gets the validated test DB only.
          NODE_ENV: 'test',
          DATABASE_URL: getTestDatabaseUrl(),
          AUTH_DATABASE_URL: getTestAuthDatabaseUrl(),
          AUTH_JWT_SECRET: process.env.AUTH_JWT_SECRET ?? TEST_JWT_SECRET,
          AUTH_JWT_ISSUER: process.env.AUTH_JWT_ISSUER ?? 'crm-api',
          AUTH_JWT_AUDIENCE: process.env.AUTH_JWT_AUDIENCE ?? 'crm-client',
          // The queue worker must not poll the shared jobs table during API tests.
          JOB_WORKER: 'off',
          PORT: String(PORT),
        },
        stdio: 'ignore',
      },
    );

    const userA = await createAuthenticatedTestUser(authPool, instituteA, 'ADMIN');
    const userB = await createAuthenticatedTestUser(authPool, instituteB, 'ADMIN');
    tokenA = userA.accessToken;
    tokenB = userB.accessToken;

    await waitForServer();
  }, 40000);

  afterAll(async () => {
    await authPool.end();
    if (!server || server.exitCode !== null) {
      return;
    }

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        server.kill('SIGKILL');
        reject(new Error('Backend process did not stop in time'));
      }, 5000);

      server.once('exit', () => {
        clearTimeout(timeout);
        resolve();
      });

      server.kill();
    });
  });

  it('should return a healthy status', async () => {
    const response = await fetch(`${BASE_URL}/health`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'running',
    });
  });

  it('should confirm the database is ready', async () => {
    const response = await fetch(`${BASE_URL}/ready`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: 'running',
      database: 'available',
    });
  });

  it('should return 1000 people for Institute A', async () => {
    const response = await fetch(`${BASE_URL}/api/people`, {
      headers: { Authorization: `Bearer ${tokenA}` },
    });

    expect(response.status).toBe(200);

    const data = await response.json();

    expect(data.total).toBe(1000);
    expect(data.rows).toHaveLength(10);

    expect(
      data.rows.every(
        (person: { institute_id: string }) =>
          person.institute_id === instituteA,
      ),
    ).toBe(true);
  });

  it('should return 1000 people for Institute B', async () => {
    const response = await fetch(`${BASE_URL}/api/people`, {
      headers: { Authorization: `Bearer ${tokenB}` },
    });

    expect(response.status).toBe(200);

    const data = await response.json();

    expect(data.total).toBe(1000);
    expect(data.rows).toHaveLength(10);

    expect(
      data.rows.every(
        (person: { institute_id: string }) =>
          person.institute_id === instituteB,
      ),
    ).toBe(true);
  });

  it('should reject unauthenticated requests to /api/people', async () => {
    const response = await fetch(
      `${BASE_URL}/api/people?institute=33333333-3333-3333-3333-333333333333`,
    );

    expect(response.status).toBe(401);
  });

  it('should block cross-institute read', async () => {
    const result = await attack('read');

    expect(result.result).toContain('0 rows affected');
  });

  it('should block cross-institute update', async () => {
    const result = await attack('update');

    expect(result.result).toContain('0 rows affected');
  });

  it('should block cross-institute delete', async () => {
    const result = await attack('delete');

    expect(result.result).toContain('0 rows affected');
  });

  it('should block cross-institute insert', async () => {
    const result = await attack('insert');

    expect(result.result).toContain('blocked');
    expect(result.result).toContain('row-level security policy');
  });
});
