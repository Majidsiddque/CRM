-- Migration 002: WhatsApp messaging tables and restricted tenant lookup.
--
-- Tables created (all institute-scoped with FORCE ROW LEVEL SECURITY):
--   1. public.whatsapp_accounts      (SELECT, INSERT, UPDATE for app_user)
--   2. public.messages               (SELECT, INSERT, UPDATE for app_user)
--   3. public.message_status_events  (append-only: SELECT, INSERT for app_user)
--   4. public.inbound_messages       (append-only: SELECT, INSERT for app_user)
--
-- Security design for inbound Meta webhooks:
--   - Dedicated NOLOGIN/NOSUPERUSER/NOBYPASSRLS/NOINHERIT role `whatsapp_lookup_executor`
--     with SELECT-only privilege on `public.whatsapp_accounts` and a dedicated RLS
--     SELECT policy restricted to active rows.
--   - `public.resolve_whatsapp_institute(TEXT)` is SECURITY DEFINER owned by
--     `whatsapp_lookup_executor`, with `SET search_path = pg_catalog, pg_temp`,
--     returning only `institute_id` (or NULL for unknown/inactive numbers).
--   - No plaintext access tokens or Meta App Secrets are stored in any table.

-- ---------------------------------------------------------------------------
-- 1. whatsapp_accounts
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.whatsapp_accounts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    waba_id VARCHAR(64) NOT NULL,
    phone_number_id VARCHAR(64) NOT NULL,
    display_phone_number VARCHAR(32),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_whatsapp_accounts_phone_number_id UNIQUE (phone_number_id)
);

SELECT public.apply_tenant_table_security(
    'public',
    'whatsapp_accounts',
    'SELECT, INSERT, UPDATE'
);

-- ---------------------------------------------------------------------------
-- 2. messages
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    channel VARCHAR(20) NOT NULL CHECK (channel IN ('whatsapp', 'sms')),
    provider VARCHAR(40) NOT NULL,
    provider_message_id VARCHAR(128),
    phone_number_id VARCHAR(64),
    recipient VARCHAR(32) NOT NULL,
    template_name VARCHAR(128),
    template_language VARCHAR(16),
    template_values JSONB NOT NULL DEFAULT '{}'::jsonb,
    current_status VARCHAR(20) NOT NULL DEFAULT 'queued'
        CHECK (current_status IN ('queued', 'sent', 'delivered', 'read', 'failed')),
    last_status_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

SELECT public.apply_tenant_table_security(
    'public',
    'messages',
    'SELECT, INSERT, UPDATE'
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_provider_message_id
    ON public.messages (provider, provider_message_id)
    WHERE provider_message_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_messages_institute_created_at
    ON public.messages (institute_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_institute_status
    ON public.messages (institute_id, current_status);

-- ---------------------------------------------------------------------------
-- 3. message_status_events (append-only; correlates via provider + provider_message_id)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.message_status_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    provider VARCHAR(40) NOT NULL,
    provider_message_id VARCHAR(128) NOT NULL,
    phone_number_id VARCHAR(64) NOT NULL,
    status VARCHAR(20) NOT NULL
        CHECK (status IN ('queued', 'sent', 'delivered', 'read', 'failed')),
    provider_timestamp TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    error_code VARCHAR(64),
    error_title TEXT,
    error_message TEXT,
    raw_payload JSONB NOT NULL,
    dedupe_key VARCHAR(255) NOT NULL,
    CONSTRAINT uq_message_status_events_institute_dedupe
        UNIQUE (institute_id, dedupe_key)
);

SELECT public.apply_tenant_table_security(
    'public',
    'message_status_events',
    'SELECT, INSERT'
);

CREATE INDEX IF NOT EXISTS idx_message_status_events_correlation
    ON public.message_status_events (institute_id, provider, provider_message_id, provider_timestamp DESC);

-- ---------------------------------------------------------------------------
-- 4. inbound_messages (append-only)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.inbound_messages (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    provider VARCHAR(40) NOT NULL DEFAULT 'meta_whatsapp_cloud',
    provider_message_id VARCHAR(128) NOT NULL,
    phone_number_id VARCHAR(64) NOT NULL,
    sender_wa_id VARCHAR(32) NOT NULL,
    sender_name VARCHAR(150),
    message_type VARCHAR(32) NOT NULL,
    text_body TEXT,
    interactive_type VARCHAR(32),
    interactive_id VARCHAR(128),
    reply_to_provider_message_id VARCHAR(128),
    provider_timestamp TIMESTAMPTZ NOT NULL,
    received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    raw_payload JSONB NOT NULL,
    CONSTRAINT uq_inbound_messages_institute_provider_msg
        UNIQUE (institute_id, provider, provider_message_id)
);

SELECT public.apply_tenant_table_security(
    'public',
    'inbound_messages',
    'SELECT, INSERT'
);

CREATE INDEX IF NOT EXISTS idx_inbound_messages_institute_sender
    ON public.inbound_messages (institute_id, sender_wa_id, provider_timestamp DESC);

-- ---------------------------------------------------------------------------
-- 5. Restricted lookup role & SECURITY DEFINER mapping function
-- ---------------------------------------------------------------------------
DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'whatsapp_lookup_executor'
    ) THEN
        CREATE ROLE whatsapp_lookup_executor
            NOLOGIN
            NOSUPERUSER
            NOCREATEDB
            NOCREATEROLE
            NOINHERIT
            NOBYPASSRLS;
    END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO whatsapp_lookup_executor;
REVOKE ALL ON TABLE public.whatsapp_accounts FROM whatsapp_lookup_executor;
GRANT SELECT ON TABLE public.whatsapp_accounts TO whatsapp_lookup_executor;

DROP POLICY IF EXISTS whatsapp_lookup_select ON public.whatsapp_accounts;
CREATE POLICY whatsapp_lookup_select
    ON public.whatsapp_accounts
    FOR SELECT
    TO whatsapp_lookup_executor
    USING (is_active = true);

CREATE OR REPLACE FUNCTION public.resolve_whatsapp_institute(p_phone_number_id TEXT)
RETURNS UUID
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
    SELECT institute_id
      FROM public.whatsapp_accounts
     WHERE phone_number_id = p_phone_number_id
       AND is_active = true
     LIMIT 1;
$$;

ALTER FUNCTION public.resolve_whatsapp_institute(TEXT)
    OWNER TO whatsapp_lookup_executor;

REVOKE ALL ON FUNCTION public.resolve_whatsapp_institute(TEXT) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.resolve_whatsapp_institute(TEXT) TO app_user;
