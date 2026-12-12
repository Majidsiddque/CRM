import express from 'express';
import type { Express } from 'express';
import pg from 'pg';
import type { PoolClient } from 'pg';
import { createTestPaymentLink, verifyWebhookSignature } from './razorpay.js';
import { machineRoutes } from './punches.js';
import { enqueueJob } from './jobs.js';
import { videoRoutes } from './storage.js';
import { opsApi } from './ops-api.js';
import { asInstitute as runAsInstitute } from './db/tenant.js';
import { metaWebhookRoutes } from './messaging/webhooks/metaWebhook.js';
import { getSiteConfig } from './siteConfig.js';
import { websiteEnquiryRoutes } from './websiteEnquiries.js';
import { dashboardRoutes } from './crm/dashboard.js';
import { leadRoutes } from './crm/leads.js';
import { studentRoutes } from './crm/students.js';
import { courseRoutes } from './crm/courses.js';
import { feeRoutes } from './crm/fees.js';
import { attendanceRoutes } from './crm/attendance.js';
import { taskRoutes } from './crm/tasks.js';
import { teamRoutes } from './crm/team.js';
import {
  requireAuth,
  requireOps,
  requireRole,
  type AuthenticatedRequest,
} from './auth/middleware.js';
import { authRoutes, type AuthRoutesOptions } from './auth/routes.js';
import { observabilityErrorHandler, requestObservability } from './observability.js';
import { recordOutboxEvent } from './outbox.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface WebhookPayload {
  event?: string;
  payload?: {
    payment_link?: { entity?: { id?: string; notes?: Record<string, string> } };
    payment?: {
      entity?: { id?: string; amount?: number; currency?: string; status?: string };
    };
  };
}

export interface CreateAppOptions {
  auth?: AuthRoutesOptions;
  authPool?: pg.Pool;
}

export function createApp(pool: pg.Pool, options: CreateAppOptions = {}): Express {
  const asInstitute = <T>(id: string, fn: (c: PoolClient) => Promise<T>): Promise<T> =>
    runAsInstitute(pool, id, fn);
  // Dedicated authentication pool (`auth_app_user`). If omitted, falls back to
  // `pool` (`app_user`), which PostgreSQL fails closed with `permission denied`
  // on any auth_* function call.
  const authPool = options.authPool ?? pool;
  const authenticated = requireAuth(authPool);

  const app = express();
  // Trust the single AWS ALB reverse-proxy hop so req.ip reflects the real
  // client IP (for login rate limiting) and req.secure / req.protocol reflect
  // X-Forwarded-Proto: https when TLS terminates at the ALB.
  app.set('trust proxy', 1);
  app.use(requestObservability());

  // Razorpay webhook. Must be registered BEFORE any JSON parser: the signature
  // is computed over the exact bytes Razorpay sent, so we need the raw body.
  app.post(
    '/api/razorpay/webhook',
    express.raw({ type: '*/*', limit: '1mb' }),
    async (req, res) => {
      const secret = process.env.RAZORPAY_WEBHOOK_SECRET ?? '';
      if (!secret) {
        res.status(500).json({ error: 'webhook secret not configured' });
        return;
      }
      const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const sig = req.header('x-razorpay-signature');
      if (!verifyWebhookSignature(raw, sig, secret)) {
        res.status(401).json({ error: 'invalid signature' });
        return;
      }

      let body: WebhookPayload;
      try {
        body = JSON.parse(raw.toString('utf8')) as WebhookPayload;
      } catch {
        res.status(400).json({ error: 'invalid JSON' });
        return;
      }

      // Only successful payment-link payments are recorded. Anything else is
      // acknowledged (2xx) so Razorpay does not keep retrying it.
      if (body.event !== 'payment_link.paid') {
        res.json({ status: 'ignored', event: body.event ?? null });
        return;
      }

      const link = body.payload?.payment_link?.entity;
      const pay = body.payload?.payment?.entity;
      const instituteId = link?.notes?.institute_id ?? '';
      if (!pay?.id || !pay.amount || !UUID.test(instituteId)) {
        res.status(400).json({ error: 'payload missing payment id, amount or institute' });
        return;
      }

      // Razorpay's per-delivery id; fall back to the payment id so a missing
      // header still dedupes correctly.
      const eventId = req.header('x-razorpay-event-id') ?? `payment:${pay.id}`;

      try {
        const result = await asInstitute(instituteId, async (c) => {
          const seen = await c.query(
            'insert into webhook_events (event_id) values ($1) on conflict do nothing',
            [eventId],
          );
          const inserted = await c.query(
            `insert into payments
               (institute_id, razorpay_payment_id, razorpay_payment_link_id,
                amount_paise, currency, status)
             values ($1, $2, $3, $4, $5, $6)
             on conflict (razorpay_payment_id) do nothing`,
            [instituteId, pay.id, link?.id ?? null, pay.amount, pay.currency ?? 'INR', pay.status ?? 'captured'],
          );
          if (inserted.rowCount === 1) {
            await recordOutboxEvent(c, `payment.recorded:${pay.id}`, 'payment.recorded', {
              paymentId: pay.id,
              paymentLinkId: link?.id ?? null,
              instituteId,
              amountPaise: pay.amount,
              currency: pay.currency ?? 'INR',
            });
          }
          await c.query('commit');
          return { newEvent: seen.rowCount === 1, newPayment: inserted.rowCount === 1 };
        });
        res.json({
          status: result.newPayment ? 'recorded' : 'duplicate',
          newEvent: result.newEvent,
        });
      } catch (e) {
        // 500 makes Razorpay retry later, which is what we want for a DB hiccup.
        res.status(500).json({ error: (e as Error).message });
      }
    },
  );

  app.use(machineRoutes(pool));
  app.use(videoRoutes(pool));
  app.use(opsApi(pool));
  app.use(metaWebhookRoutes(pool));
  app.use(websiteEnquiryRoutes(pool));
  app.use(express.static('public'));
  app.use(express.json());
  app.use(authRoutes(authPool, options.auth));

  // Operational routes require a secret (verified in constant time) so job
  // payloads and replay controls are never exposed as a public management surface.
  app.get('/ops/jobs/failed', (_req, res) =>
    res.sendFile('ops-jobs.html', { root: 'public' }),
  );
  app.get('/ops', (_req, res) => res.sendFile('ops.html', { root: 'public' }));
  app.post('/api/jobs', async (req, res) => {
    if (!requireOps(req, res)) return;
    const { kind, payload } = (req.body ?? {}) as { kind?: string; payload?: unknown };
    if (!kind || !/^[a-z][a-z0-9_.-]{0,99}$/i.test(kind)) {
      res.status(400).json({ error: 'valid job kind is required' }); return;
    }
    try { res.status(202).json(await enqueueJob(pool, kind, payload ?? {})); }
    catch (e) { res.status(500).json({ error: (e as Error).message }); }
  });
  app.get('/api/jobs/failed', async (req, res) => {
    if (!requireOps(req, res)) return;
    const result = await pool.query('select job_id, kind, payload, attempts, error, failed_at, replayed_at from failed_jobs order by failed_at desc limit 100');
    res.json({ rows: result.rows });
  });
  app.post('/api/jobs/failed/:id/replay', async (req, res) => {
    if (!requireOps(req, res)) return;
    try {
      const result = await pool.query(
        `with old as (select j.* from jobs j join failed_jobs f on f.job_id=j.id where j.id=$1 for update),
         reset as (update jobs set status='queued', attempts=0, run_at=now(), last_error=null, updated_at=now() where id in (select id from old) returning id)
         update failed_jobs set replayed_at=now() where job_id in (select id from reset) returning job_id`,
        [req.params.id],
      );
      if (!result.rowCount) { res.status(404).json({ error: 'failed job not found' }); return; }
      res.json({ replayed: true, jobId: result.rows[0]?.job_id });
    } catch (e) { res.status(400).json({ error: (e as Error).message }); }
  });

  // Public Clientory marketing website (home + coaching workflow page).
  app.get('/', (_req, res) => res.sendFile('home.html', { root: 'public' }));
  app.get('/coaching', (_req, res) => res.sendFile('coaching.html', { root: 'public' }));

  // The CRM app (login screen when signed out).
  app.get('/app', (_req, res) => res.sendFile('crm.html', { root: 'public' }));
  app.get('/login', (_req, res) => res.redirect(302, '/app'));
  // Staff invitation page; the token travels in the URL fragment, which browsers never send to the server.
  app.get('/invite', (_req, res) => res.sendFile('invite.html', { root: 'public' }));

  app.get('/health', (_req, res) => res.json({ status: 'running' }));

  // Public, non-secret page settings (e.g. the WhatsApp chat button number).
  app.get('/api/site-config', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json(getSiteConfig());
  });

  app.get('/ready', async (_req, res) => {
    try {
      await pool.query('select 1');
      res.json({ status: 'running', database: 'available' });
    } catch {
      res.status(503).json({ status: 'unavailable', database: 'unavailable' });
    }
  });

  // Payment page (checkout look-alike for the Razorpay TEST experiment)
  app.get('/pay', (_req, res) => res.sendFile('pay.html', { root: 'public' }));

  app.get(
    '/api/people',
    authenticated,
    requireRole('ADMIN', 'STAFF', 'VIEWER'),
    async (req: AuthenticatedRequest, res) => {
      const inst = req.auth!.instituteId;
      try {
        const out = await asInstitute(inst, async (c) => {
          const total = await c.query('select count(*)::int as n from people');
          const rows = await c.query(
            'select name, email, institute_id from people order by id limit 10',
          );
          return { total: total.rows[0]?.n ?? 0, rows: rows.rows };
        });
        res.json(out);
      } catch (e) {
        res.status(400).json({ error: (e as Error).message });
      }
    },
  );

  // Create a TEST-mode Razorpay payment link for the authenticated user's institute.
  app.post(
    '/api/payment-links',
    authenticated,
    requireRole('ADMIN', 'STAFF'),
    async (req: AuthenticatedRequest, res) => {
      const inst = req.auth!.instituteId;
      const { amount_paise: amount, description } = (req.body ?? {}) as {
        amount_paise?: number;
        description?: string;
      };
      if (!Number.isInteger(amount) || (amount as number) < 100) {
        res.status(400).json({ error: 'amount_paise must be an integer >= 100' });
        return;
      }
      try {
        const link = await createTestPaymentLink({
          instituteId: inst,
          amountPaise: amount as number,
          description: description ?? 'Test payment',
        });
        res.status(201).json({ id: link.id, short_url: link.short_url, status: link.status });
      } catch (e) {
        res.status(502).json({ error: (e as Error).message });
      }
    },
  );

  // Has this payment link been paid yet? Requires authentication and scopes
  // strictly to the authenticated user's verified institute membership.
  app.get(
    '/api/payment-links/:id/status',
    authenticated,
    requireRole('ADMIN', 'STAFF', 'VIEWER'),
    async (req: AuthenticatedRequest, res) => {
      const linkId = String(req.params.id ?? '');
      if (!/^plink_[A-Za-z0-9]+$/.test(linkId)) {
        res.status(400).json({ error: 'invalid payment link id' });
        return;
      }
      try {
        const inst = req.auth!.instituteId;
        const payment = await asInstitute(inst, async (c) => {
          const r = await c.query(
            `select razorpay_payment_id, amount_paise, currency, status, created_at
               from payments where razorpay_payment_link_id = $1
               order by created_at limit 1`,
            [linkId],
          );
          return r.rows[0] ?? null;
        });
        res.json({ paid: payment !== null, payment });
      } catch (e) {
        res.status(400).json({ error: (e as Error).message });
      }
    },
  );

  app.get(
    '/api/payments',
    authenticated,
    requireRole('ADMIN', 'STAFF', 'VIEWER'),
    async (req: AuthenticatedRequest, res) => {
      const inst = req.auth!.instituteId;
      try {
        const rows = await asInstitute(inst, async (c) => {
          const r = await c.query(
            'select razorpay_payment_id, amount_paise, currency, status, created_at from payments order by created_at',
          );
          return r.rows;
        });
        res.json({ total: rows.length, rows });
      } catch (e) {
        res.status(400).json({ error: (e as Error).message });
      }
    },
  );

  // CRM: dashboard, leads, students, courses & batches, fees (src/crm/).
  const crm = { asInstitute, authenticated, authPool };
  app.use(dashboardRoutes(crm));
  app.use(leadRoutes(crm));
  app.use(studentRoutes(crm));
  app.use(courseRoutes(crm));
  app.use(feeRoutes(crm));
  app.use(attendanceRoutes(crm));
  app.use(taskRoutes(crm));
  app.use(teamRoutes(crm));

  // Attack endpoint for testing RLS data isolation - ONLY enabled in test mode
  if (process.env.NODE_ENV === 'test') {
    const attacks: Record<string, string> = {
      read: 'select id from people where institute_id = $1',
      update: "update people set name = 'hacked' where institute_id = $1",
      delete: 'delete from people where institute_id = $1',
      insert: "insert into people (institute_id, name) values ($1, 'intruder')",
    };

    app.post('/api/attack', async (req, res) => {
      const { as, target, action } = (req.body ?? {}) as Record<string, string>;
      const sql = attacks[action ?? ''];
      if (!sql) {
        res.status(400).json({ error: 'unknown action' });
        return;
      }
      try {
        const rowCount = await asInstitute(as ?? '', async (c) => {
          const r = await c.query(sql, [target]);
          return r.rowCount;
        });
        res.json({ result: `allowed, ${rowCount} rows affected` });
      } catch (e) {
        res.json({ result: `blocked: ${(e as Error).message}` });
      }
    });
  }

  app.use(observabilityErrorHandler);

  return app;
}
