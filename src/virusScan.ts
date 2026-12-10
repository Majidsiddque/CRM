import net from 'node:net';

/** ClamAV INSTREAM scan. Production uploads fail closed if no scanner is configured. */
export async function scanForVirus(bytes: Uint8Array): Promise<void> {
  const host = process.env.CLAMAV_HOST?.trim();
  if (!host) {
    if (process.env.NODE_ENV === 'test') return;
    throw new Error('virus scanner is not configured');
  }
  const port = Number(process.env.CLAMAV_PORT ?? 3310);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('virus scanner port is invalid');

  await new Promise<void>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const response: Buffer[] = [];
    let settled = false;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(error); else resolve();
    };
    const timer = setTimeout(() => finish(new Error('virus scanner timed out')), 15_000);
    socket.on('error', () => finish(new Error('virus scanner is unavailable')));
    socket.on('data', (chunk) => response.push(Buffer.from(chunk)));
    socket.on('end', () => {
      const result = Buffer.concat(response).toString('utf8').replace(/\0/g, '').trim();
      if (result.endsWith(' OK')) finish();
      else if (result.includes(' FOUND')) finish(new Error('file was rejected by virus scanning'));
      else finish(new Error('virus scanner returned an invalid result'));
    });
    socket.on('connect', () => {
      socket.write(Buffer.from('zINSTREAM\0'));
      for (let offset = 0; offset < bytes.byteLength; offset += 64 * 1024) {
        const chunk = Buffer.from(bytes.slice(offset, Math.min(offset + 64 * 1024, bytes.byteLength)));
        const length = Buffer.alloc(4);
        length.writeUInt32BE(chunk.byteLength);
        socket.write(length);
        socket.write(chunk);
      }
      socket.end(Buffer.alloc(4));
    });
  });
}
