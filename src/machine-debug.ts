const MAX_LOG_CHUNK_CHARS = 60_000;
const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-.*(token|secret|key))$/i;

export interface MachineDebugRequest {
  method: string;
  url: string;
  serial: string | null;
  headers: Record<string, string | string[] | undefined>;
}

// Opt-in only: logs the complete request body as base64 chunks so even binary
// or non-UTF8 payload bytes can be reconstructed. Credential-bearing headers
// are redacted; the raw_punches table retains the untouched request separately.
export function logMachineDebug(request: MachineDebugRequest, body: Buffer): void {
  if (process.env.MACHINE_DEBUG_LOG !== '1') return;

  const headers = Object.fromEntries(
    Object.entries(request.headers).map(([name, value]) => [
      name,
      SENSITIVE_HEADER.test(name) ? '[REDACTED]' : value,
    ]),
  );
  const base64 = body.toString('base64');
  const chunkCount = Math.max(1, Math.ceil(base64.length / MAX_LOG_CHUNK_CHARS));
  const requestId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;

  for (let chunkIndex = 0; chunkIndex < chunkCount; chunkIndex += 1) {
    console.info(JSON.stringify({
      event: 'machine.raw_request.debug',
      requestId,
      method: request.method,
      url: request.url,
      serial: request.serial,
      headers,
      bodyByteLength: body.length,
      bodyBase64Chunk: base64.slice(
        chunkIndex * MAX_LOG_CHUNK_CHARS,
        (chunkIndex + 1) * MAX_LOG_CHUNK_CHARS,
      ),
      chunkIndex,
      chunkCount,
    }));
  }
}
