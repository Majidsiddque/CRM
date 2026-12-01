-- Migration 003: Support internal status events (`queued` and locally generated
-- `failed` events) in append-only `public.message_status_events` before Meta
-- assigns a provider message ID (`wamid`).
--
-- Design:
--   - Adds nullable `message_id UUID REFERENCES public.messages(id)` so internal
--     lifecycle events correlate directly to the CRM message row.
--   - Relaxes `provider_message_id` and `phone_number_id` to nullable so
--     pre-provider events (queued, missing credentials, unconfigured SMS, local
--     network/timeout failures) can be appended without fabricating provider IDs.
--   - Enforces `CHECK (message_id IS NOT NULL OR provider_message_id IS NOT NULL)`
--     so every event is correlatable either internally or via provider ID.
--   - Preserves existing FORCE ROW LEVEL SECURITY, `inst_isolation` policy,
--     `(institute_id, dedupe_key)` uniqueness, and append-only `SELECT, INSERT`
--     grants for `app_user`. Historical event rows are never modified.

ALTER TABLE public.message_status_events
    ADD COLUMN IF NOT EXISTS message_id UUID REFERENCES public.messages(id);

ALTER TABLE public.message_status_events
    ALTER COLUMN provider_message_id DROP NOT NULL;

ALTER TABLE public.message_status_events
    ALTER COLUMN phone_number_id DROP NOT NULL;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint
         WHERE conname = 'chk_message_status_events_correlation'
           AND conrelid = 'public.message_status_events'::regclass
    ) THEN
        ALTER TABLE public.message_status_events
            ADD CONSTRAINT chk_message_status_events_correlation
            CHECK (message_id IS NOT NULL OR provider_message_id IS NOT NULL);
    END IF;
END
$$;

CREATE INDEX IF NOT EXISTS idx_message_status_events_message_id
    ON public.message_status_events (institute_id, message_id, received_at ASC)
    WHERE message_id IS NOT NULL;
