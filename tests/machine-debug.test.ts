import { afterEach, describe, expect, it, vi } from 'vitest';
import { logMachineDebug } from '../src/machine-debug.js';

const oldDebug = process.env.MACHINE_DEBUG_LOG;
const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);

afterEach(() => {
  log.mockClear();
  if (oldDebug === undefined) delete process.env.MACHINE_DEBUG_LOG;
  else process.env.MACHINE_DEBUG_LOG = oldDebug;
});

describe('machine request debug log', () => {
  it('is disabled by default', () => {
    delete process.env.MACHINE_DEBUG_LOG;
    logMachineDebug({ method: 'POST', url: '/iclock/cdata', serial: 'test', headers: {} }, Buffer.from('punch'));
    expect(log).not.toHaveBeenCalled();
  });

  it('logs reconstructable body bytes in chunks and redacts credentials', () => {
    process.env.MACHINE_DEBUG_LOG = '1';
    const body = Buffer.alloc(50_000, 0xfe);
    logMachineDebug({
      method: 'POST',
      url: '/iclock/cdata?SN=debug-test',
      serial: 'debug-test',
      headers: {
        'content-type': 'application/octet-stream',
        authorization: 'sensitive',
        cookie: 'session=sensitive',
      },
    }, body);

    expect(log.mock.calls.length).toBeGreaterThan(1);
    const records = log.mock.calls.map(([line]) => JSON.parse(String(line)) as {
      bodyBase64Chunk: string;
      chunkCount: number;
      chunkIndex: number;
      headers: Record<string, string>;
      requestId: string;
    });
    expect(records.map((item) => item.chunkIndex)).toEqual(records.map((_, i) => i));
    expect(new Set(records.map((item) => item.requestId)).size).toBe(1);
    expect(records.every((item) => item.chunkCount === records.length)).toBe(true);
    expect(Buffer.from(records.map((item) => item.bodyBase64Chunk).join(''), 'base64')).toEqual(body);
    expect(records[0]?.headers.authorization).toBe('[REDACTED]');
    expect(records[0]?.headers.cookie).toBe('[REDACTED]');
    expect(records[0]?.headers['content-type']).toBe('application/octet-stream');
  });
});
