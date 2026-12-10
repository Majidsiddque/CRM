CREATE TABLE IF NOT EXISTS public.outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT NOT NULL UNIQUE,
  kind VARCHAR(100) NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  published_at TIMESTAMPTZ,
  last_error TEXT
);

ALTER TABLE public.jobs ADD COLUMN IF NOT EXISTS outbox_event_id UUID UNIQUE
  REFERENCES public.outbox_events(id);
CREATE INDEX IF NOT EXISTS outbox_unpublished_idx
  ON public.outbox_events (created_at) WHERE published_at IS NULL;
GRANT SELECT, INSERT, UPDATE ON public.outbox_events TO app_user;

CREATE TABLE IF NOT EXISTS public.pending_video_uploads (
  id UUID PRIMARY KEY,
  object_key TEXT NOT NULL UNIQUE,
  size_bytes BIGINT NOT NULL CHECK (size_bytes > 0),
  content_type VARCHAR(120) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pending_video_expiry_idx ON public.pending_video_uploads (expires_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pending_video_uploads TO app_user;
