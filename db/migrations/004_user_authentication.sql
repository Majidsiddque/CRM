-- Migration 004: User authentication, institute memberships, sessions, and
-- hashed refresh tokens with rotation & replay detection.
--
-- Security architecture note on RLS:
--   `users`, `institute_memberships`, `auth_sessions`, and `auth_refresh_tokens`
--   are pre-tenant authentication control-plane tables. Login (email lookup),
--   JWT session verification (session ID lookup), and refresh-token rotation
--   (SHA-256 token hash lookup) must run BEFORE an authenticated `app.institute_id`
--   context exists. They therefore do not use `app.institute_id` RLS.
--   All CRM business tables (`people`, `students`, `courses`, `enquiries`,
--   `payments`, `whatsapp_accounts`, `messages`, `message_status_events`,
--   `inbound_messages`) retain `FORCE ROW LEVEL SECURITY`, and every protected
--   API route derives `institute_id` strictly from verified database membership
--   before entering `asInstitute()`.

-- ---------------------------------------------------------------------------
-- 1. users
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email VARCHAR(255) NOT NULL,
    full_name VARCHAR(150) NOT NULL,
    password_hash TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    last_login_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_users_email UNIQUE (email),
    CONSTRAINT chk_users_email_normalized CHECK (email = lower(btrim(email)) AND length(email) >= 3)
);

-- ---------------------------------------------------------------------------
-- 2. institute_memberships
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.institute_memberships (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    role VARCHAR(20) NOT NULL CHECK (role IN ('ADMIN', 'STAFF', 'VIEWER')),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT uq_institute_memberships_user_institute UNIQUE (user_id, institute_id)
);

CREATE INDEX IF NOT EXISTS idx_institute_memberships_user_active
    ON public.institute_memberships (user_id)
    WHERE is_active = true;

CREATE INDEX IF NOT EXISTS idx_institute_memberships_institute_id
    ON public.institute_memberships (institute_id);

-- ---------------------------------------------------------------------------
-- 3. auth_sessions
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES public.users(id),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    membership_id UUID NOT NULL REFERENCES public.institute_memberships(id),
    family_id UUID NOT NULL DEFAULT gen_random_uuid(),
    user_agent VARCHAR(300),
    ip_address VARCHAR(64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    revoked_reason VARCHAR(100)
);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id
    ON public.auth_sessions (user_id);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_family_id
    ON public.auth_sessions (family_id);

CREATE INDEX IF NOT EXISTS idx_auth_sessions_active
    ON public.auth_sessions (id)
    WHERE revoked_at IS NULL;

-- ---------------------------------------------------------------------------
-- 4. auth_refresh_tokens (SHA-256 hashes only; never plaintext)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.auth_refresh_tokens (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID NOT NULL REFERENCES public.auth_sessions(id),
    family_id UUID NOT NULL,
    token_hash CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL,
    consumed_at TIMESTAMPTZ,
    replaced_by_token_id UUID REFERENCES public.auth_refresh_tokens(id),
    revoked_at TIMESTAMPTZ,
    CONSTRAINT uq_auth_refresh_tokens_token_hash UNIQUE (token_hash),
    CONSTRAINT chk_auth_refresh_tokens_hash_hex CHECK (token_hash ~ '^[0-9a-f]{64}$')
);

CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_session_id
    ON public.auth_refresh_tokens (session_id);

CREATE INDEX IF NOT EXISTS idx_auth_refresh_tokens_family_id
    ON public.auth_refresh_tokens (family_id);

-- ---------------------------------------------------------------------------
-- 5. Least-privilege grants for app_user (no DELETE / TRUNCATE)
-- ---------------------------------------------------------------------------
REVOKE ALL ON TABLE public.users FROM PUBLIC;
REVOKE ALL ON TABLE public.institute_memberships FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_sessions FROM PUBLIC;
REVOKE ALL ON TABLE public.auth_refresh_tokens FROM PUBLIC;

GRANT SELECT, INSERT, UPDATE ON TABLE public.users TO app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.institute_memberships TO app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_sessions TO app_user;
GRANT SELECT, INSERT, UPDATE ON TABLE public.auth_refresh_tokens TO app_user;
