import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { scanForVirus } from '../src/virusScan.js';

const oldHost = process.env.CLAMAV_HOST;
const oldPort = process.env.CLAMAV_PORT;
const oldNodeEnv = process.env.NODE_ENV;
const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise<void>((resolve) => server.close(() => resolve()));
  if (oldHost === undefined) delete process.env.CLAMAV_HOST; else process.env.CLAMAV_HOST = oldHost;
  if (oldPort === undefined) delete process.env.CLAMAV_PORT; else process.env.CLAMAV_PORT = oldPort;
  if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
});

async function fakeClam(response: string): Promise<void> {
  const server = net.createServer((socket) => {
    let request = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      request = Buffer.concat([request, Buffer.from(chunk)]);
      if (request.length >= 4 && request.subarray(-4).equals(Buffer.alloc(4))) socket.end(Buffer.from(response));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as net.AddressInfo;
  process.env.CLAMAV_HOST = '127.0.0.1';
  process.env.CLAMAV_PORT = String(address.port);
  process.env.NODE_ENV = 'production';
}

describe('ClamAV scanning', () => {
  it('streams file bytes and accepts a clean response', async () => {
    await fakeClam('stream: OK\0');
    await expect(scanForVirus(Buffer.from('synthetic clean sample'))).resolves.toBeUndefined();
  });

  it('rejects infected files and fails closed when the scanner is missing', async () => {
    await fakeClam('stream: Eicar-Test-Signature FOUND\0');
    await expect(scanForVirus(Buffer.from('synthetic sample'))).rejects.toThrow('rejected by virus scanning');
    delete process.env.CLAMAV_HOST;
    await expect(scanForVirus(Buffer.from('synthetic sample'))).rejects.toThrow('scanner is not configured');
  });
});
