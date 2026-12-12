import express from 'express';
import type pg from 'pg';
import { requireOps } from './auth/middleware.js';
import { createRateLimiter, type RateLimiter } from './auth/rateLimit.js';

/**
 * Enquiries from the public marketing website (public/home.html and
 * public/coaching.html): "Get a demo call" and "Try for free".
 *
 * POST /api/website/enquiries  public, rate limited per IP, honeypot field
 * GET  /api/ops/enquiries      ops-only (x-ops-token), newest first
 */
export type EnquiryKind = 'demo_call' | 'free_trial';

export interface WebsiteEnquiry {
  kind: EnquiryKind;
  name: string | null;
  mobile: string;
  businessName: string | null;
  industry: string | null;
  teamSize: string | null;
  sourcePage: string;
}

const KINDS: readonly EnquiryKind[] = ['demo_call', 'free_trial'];
const PAGES = ['/', '/coaching'];

/** Trim, drop control characters, collapse whitespace and cap the length. Empty -> null. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  // eslint-disable-next-line no-control-regex
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  return clean || null;
}

/**
 * Indian mobile numbers only (the forms show a +91 prefix).
 * Accepts "98765 43210", "+91 98765-43210", "09876543210"; returns "+919876543210".
 */
export function normaliseMobile(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  let digits = value.replace(/[\s()+.-]/g, '');
  if (!/^\d+$/.test(digits)) return null;
  if (digits.length === 12 && digits.startsWith('91')) digits = digits.slice(2);
  else if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? `+91${digits}` : null;
}

export function parseEnquiry(body: unknown): { enquiry: WebsiteEnquiry } | { error: string } {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const kind = KINDS.find((k) => k === b.kind);
  if (!kind) return { error: 'Please choose a valid request type.' };
  const mobile = normaliseMobile(b.mobile);
  if (!mobile) return { error: 'Please enter a valid 10-digit mobile number.' };
  const name = text(b.name, 120);
  if (kind === 'free_trial' && !name) return { error: 'Please enter your name.' };
  const page = typeof b.page === 'string' && PAGES.includes(b.page) ? b.page : 'other';
  return {
    enquiry: {
      kind,
      name,
      mobile,
      businessName: text(b.business, 160),
      industry: text(b.industry, 80),
      teamSize: text(b.team_size, 60),
      sourcePage: page,
    },
  };
}

export interface WebsiteEnquiryOptions {
  /** Defaults to 5 submissions per IP per 10 minutes. */
  rateLimiter?: RateLimiter;
}

export function websiteEnquiryRoutes(pool: pg.Pool, options: WebsiteEnquiryOptions = {}): express.Router {
  const router = express.Router();
  const limiter = options.rateLimiter ?? createRateLimiter({ windowMs: 10 * 60_000, maxAttempts: 5 });

  router.post('/api/website/enquiries', express.json({ limit: '8kb' }), async (req, res) => {
    const check = limiter.check(`ip:${req.ip ?? 'unknown'}`);
    if (!check.allowed) {
      res.set('Retry-After', String(check.retryAfterSeconds));
      res.status(429).json({ error: 'Too many requests from this connection. Please try again in a few minutes.' });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    // Honeypot: a hidden field people never see. Bots that fill it get a normal-looking reply.
    if (typeof body.website === 'string' && body.website.trim() !== '') {
      res.status(201).json({ ok: true });
      return;
    }
    const parsed = parseEnquiry(body);
    if ('error' in parsed) {
      res.status(400).json({ error: parsed.error });
      return;
    }
    const e = parsed.enquiry;
    try {
      await pool.query(
        `insert into website_enquiries (kind, name, mobile, business_name, industry, team_size, source_page)
         values ($1, $2, $3, $4, $5, $6, $7)`,
        [e.kind, e.name, e.mobile, e.businessName, e.industry, e.teamSize, e.sourcePage],
      );
      res.status(201).json({ ok: true });
    } catch (error) {
      console.error('website enquiry not saved:', (error as Error).message);
      res.status(500).json({ error: 'Sorry, we could not send your request right now.' });
    }
  });

  router.get('/api/ops/enquiries', async (req, res) => {
    if (!requireOps(req, res)) return;
    try {
      const result = await pool.query(
        `select id, kind, name, mobile, business_name, industry, team_size, source_page, created_at
         from website_enquiries order by created_at desc limit 200`,
      );
      res.json({ rows: result.rows });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  return router;
}
