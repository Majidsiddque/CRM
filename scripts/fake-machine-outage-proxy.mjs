import { Buffer } from 'node:buffer';
import { createServer } from 'node:http';
import { URL } from 'node:url';

const [target, portArg] = process.argv.slice(2);
if (!target) {
  console.error('Usage: node scripts/fake-machine-outage-proxy.mjs <staging-base-url> [port]');
  process.exit(2);
}

const upstream = new URL(target);
const port = Number(portArg ?? 3301);
let rejectFirstPunch = true;

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

const server = createServer(async (req, res) => {
  try {
    const path = req.url ?? '/';
    if (rejectFirstPunch && req.method === 'POST' && path.startsWith('/iclock/cdata')) {
      rejectFirstPunch = false;
      req.resume();
      console.log(`simulated outage: returning HTTP 500 for ${path}`);
      res.writeHead(500, { 'content-type': 'text/plain' }).end('temporary outage');
      return;
    }

    const body = await readBody(req);
    const headers = {};
    for (const [name, value] of Object.entries(req.headers)) {
      if (value && !['host', 'connection', 'content-length'].includes(name.toLowerCase())) {
        headers[name] = Array.isArray(value) ? value.join(', ') : value;
      }
    }
    const response = await fetch(new URL(path, upstream), {
      method: req.method,
      headers,
      ...(body.length ? { body: new Uint8Array(body) } : {}),
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  } catch (error) {
    console.error(`proxy error: ${error instanceof Error ? error.message : 'unknown error'}`);
    res.writeHead(502, { 'content-type': 'text/plain' }).end('proxy error');
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log(`outage proxy listening on http://127.0.0.1:${port}; first punch POST will return 500`);
});
