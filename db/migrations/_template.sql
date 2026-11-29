-- ============================================================================
-- REUSABLE INSTITUTE-SCOPED TABLE MIGRATION TEMPLATE
-- ============================================================================
-- Copy this file to `db/migrations/NNN_your_table_name.sql` (for example
-- `003_student_notes.sql`). Files beginning with `_` are ignored by the runner.
--
-- Requirements enforced by `public.apply_tenant_table_security(...)`:
--   1. Table lives in `public`.
--   2. `institute_id UUID NOT NULL REFERENCES public.institutes(id)` exists.
--   3. Row-Level Security is ENABLED and FORCED.
--   4. Standard `inst_isolation` policy is created (`app.institute_id`).
--   5. `idx_<table_name>_institute_id` index is created.
--   6. Explicit least-privilege `app_user` grants are applied:
--        - Standard CRUD table : 'SELECT, INSERT, UPDATE, DELETE'
--        - No-delete table     : 'SELECT, INSERT, UPDATE'
--        - Append-only ledger  : 'SELECT, INSERT'
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.example_tenant_table (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    institute_id UUID NOT NULL REFERENCES public.institutes(id),
    -- Add domain columns here (never store plaintext secrets or access tokens).
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

SELECT public.apply_tenant_table_security(
    'public',
    'example_tenant_table',
    'SELECT, INSERT, UPDATE, DELETE'
);

-- Optional: add domain-specific composite or unique indexes below.
-- CREATE INDEX IF NOT EXISTS idx_example_tenant_table_institute_created
--     ON public.example_tenant_table (institute_id, created_at DESC);
