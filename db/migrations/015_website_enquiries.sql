-- Enquiries from the public Clientory website ("Get a demo call" and
-- "Try for free" forms). These are prospects, not institute data: they
-- arrive before any institute exists, so the table is global (no
-- institute_id / RLS). The public form can only INSERT; reading is
-- ops-only (GET /api/ops/enquiries, x-ops-token).
CREATE TABLE IF NOT EXISTS public.website_enquiries (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind VARCHAR(20) NOT NULL CHECK (kind IN ('demo_call', 'free_trial')),
  name VARCHAR(120),
  mobile VARCHAR(20) NOT NULL,
  business_name VARCHAR(160),
  industry VARCHAR(80),
  team_size VARCHAR(60),
  source_page VARCHAR(40) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS website_enquiries_created_idx
  ON public.website_enquiries (created_at DESC);

GRANT SELECT, INSERT ON public.website_enquiries TO app_user;
