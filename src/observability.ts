import { randomUUID } from 'node:crypto';
import type { ErrorRequestHandler, RequestHandler } from 'express';

const TRACE_ID_RE = /^[A-Za-z0-9._-]{8,80}$/;

export function requestObservability(): RequestHandler {
  return (req, res, next) => {
    const incoming = req.header('x-trace-id')?.trim();
    const traceId = incoming && TRACE_ID_RE.test(incoming) ? incoming : randomUUID();
    const started = Date.now();
    res.setHeader('x-trace-id', traceId);
    res.on('finish', () => {
      const record = {
        timestamp: new Date().toISOString(),
        level: res.statusCode >= 500 ? 'error' : 'info',
        event: 'http.request',
        trace_id: traceId,
        method: req.method,
        route: req.route?.path ?? req.path,
        status: res.statusCode,
        duration_ms: Date.now() - started,
      };
      process.stdout.write(`${JSON.stringify(record)}\n`);
      if (res.statusCode >= 500) {
        void reportError({ ...record, message: 'HTTP request failed' });
      }
    });
    next();
  };
}

export const observabilityErrorHandler: ErrorRequestHandler = (err, req, res, _next) => {
  void _next;
  const traceId = String(res.getHeader('x-trace-id') ?? 'unknown');
  const error = err instanceof Error ? err : new Error('Unknown request error');
  process.stderr.write(`${JSON.stringify({
    timestamp: new Date().toISOString(), level: 'error', event: 'http.exception',
    trace_id: traceId, name: error.name, message: error.message,
  })}\n`);
  void reportError({ event: 'http.exception', trace_id: traceId, name: error.name, message: error.message });
  if (res.headersSent) return;
  const status = Number((err as { status?: unknown; statusCode?: unknown })?.statusCode ?? (err as { status?: unknown })?.status);
  res.status(status >= 400 && status <= 599 ? status : 500).json({ error: 'request failed', traceId });
};

/** Writes one structured JSON log line (stdout for info/warn, stderr for error). */
export function logEvent(level: 'info' | 'warn' | 'error', event: string, fields: Record<string, unknown> = {}): void {
  const line = `${JSON.stringify({ timestamp: new Date().toISOString(), level, event, ...fields })}\n`;
  if (level === 'error') process.stderr.write(line); else process.stdout.write(line);
}

/**
 * Reports crashes outside HTTP requests (unhandled promise rejections and
 * uncaught exceptions) to the error tracker. An uncaught exception still
 * terminates the process after reporting so ECS replaces the task.
 */
export function installProcessErrorTracking(): void {
  process.on('unhandledRejection', (reason) => {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    logEvent('error', 'process.unhandled_rejection', { name: error.name, message: error.message });
    void reportError({ event: 'process.unhandled_rejection', name: error.name, message: error.message });
  });
  process.on('uncaughtException', (error) => {
    logEvent('error', 'process.uncaught_exception', { name: error.name, message: error.message });
    void reportError({ event: 'process.uncaught_exception', name: error.name, message: error.message })
      .finally(() => process.exit(1));
  });
}

export async function reportError(event: Record<string, unknown>): Promise<void> {
  const endpoint = process.env.ERROR_TRACKING_ENDPOINT?.trim();
  if (!endpoint) return;
  const token = process.env.ERROR_TRACKING_TOKEN;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 3_000);
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ service: 'crm-backend', ...event }),
      signal: controller.signal,
    });
    if (!response.ok) {
      process.stderr.write(`${JSON.stringify({ level: 'error', event: 'error_tracker.rejected', status: response.status, trace_id: event.trace_id })}\n`);
    }
  } catch {
    process.stderr.write(`${JSON.stringify({ level: 'error', event: 'error_tracker.unavailable', trace_id: event.trace_id })}\n`);
  } finally {
    clearTimeout(timeout);
  }
}
