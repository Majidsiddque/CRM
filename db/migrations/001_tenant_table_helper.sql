-- Migration 001: Reusable institute-scoped tenant table security helper.
--
-- Applies the CRM multi-tenant PostgreSQL security standard to any newly created
-- institute-scoped table in the `public` schema:
--   1. Verifies target schema is `public` and the table exists.
--   2. Verifies `institute_id` column exists, is UUID, and is NOT NULL.
--   3. Verifies a FOREIGN KEY from `institute_id` to `public.institutes(id)` exists.
--   4. Validates requested `app_user` grants against an explicit allowlist.
--   5. Enables and forces Row-Level Security.
--   6. Creates the standard `inst_isolation` policy using `app.institute_id`.
--   7. Creates the `institute_id` B-tree index.
--   8. Grants only the requested privileges to `app_user`.

CREATE OR REPLACE FUNCTION public.apply_tenant_table_security(
    p_schema_name TEXT,
    p_table_name TEXT,
    p_grants TEXT DEFAULT 'SELECT, INSERT, UPDATE, DELETE'
)
RETURNS VOID
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_table_oid OID;
    v_col_type TEXT;
    v_is_nullable TEXT;
    v_has_fk BOOLEAN;
    v_grant_token TEXT;
    v_validated_grants TEXT[] := ARRAY[]::TEXT[];
    v_grants_sql TEXT;
    v_index_name TEXT;
BEGIN
    IF p_schema_name IS DISTINCT FROM 'public' THEN
        RAISE EXCEPTION 'apply_tenant_table_security: only the "public" schema is allowed (got %)', COALESCE(p_schema_name, '<null>');
    END IF;

    IF p_table_name IS NULL OR btrim(p_table_name) = '' THEN
        RAISE EXCEPTION 'apply_tenant_table_security: table name is required';
    END IF;

    SELECT c.oid
      INTO v_table_oid
      FROM pg_catalog.pg_class c
      JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = p_schema_name
       AND c.relname = p_table_name
       AND c.relkind IN ('r', 'p');

    IF v_table_oid IS NULL THEN
        RAISE EXCEPTION 'apply_tenant_table_security: table %.% does not exist', p_schema_name, p_table_name;
    END IF;

    SELECT pg_catalog.format_type(a.atttypid, a.atttypmod),
           CASE WHEN a.attnotnull THEN 'NO' ELSE 'YES' END
      INTO v_col_type, v_is_nullable
      FROM pg_catalog.pg_attribute a
     WHERE a.attrelid = v_table_oid
       AND a.attname = 'institute_id'
       AND a.attnum > 0
       AND NOT a.attisdropped;

    IF v_col_type IS NULL THEN
        RAISE EXCEPTION 'apply_tenant_table_security: table %.% is missing required column institute_id', p_schema_name, p_table_name;
    END IF;

    IF v_col_type <> 'uuid' THEN
        RAISE EXCEPTION 'apply_tenant_table_security: %.%.institute_id must be UUID (got %)', p_schema_name, p_table_name, v_col_type;
    END IF;

    IF v_is_nullable <> 'NO' THEN
        RAISE EXCEPTION 'apply_tenant_table_security: %.%.institute_id must be NOT NULL', p_schema_name, p_table_name;
    END IF;

    SELECT EXISTS (
        SELECT 1
          FROM pg_catalog.pg_constraint con
          JOIN pg_catalog.pg_class ref_cls ON ref_cls.oid = con.confrelid
          JOIN pg_catalog.pg_namespace ref_ns ON ref_ns.oid = ref_cls.relnamespace
          JOIN pg_catalog.pg_attribute src_att ON src_att.attrelid = con.conrelid AND src_att.attnum = con.conkey[1]
          JOIN pg_catalog.pg_attribute ref_att ON ref_att.attrelid = con.confrelid AND ref_att.attnum = con.confkey[1]
         WHERE con.conrelid = v_table_oid
           AND con.contype = 'f'
           AND array_length(con.conkey, 1) = 1
           AND src_att.attname = 'institute_id'
           AND ref_ns.nspname = 'public'
           AND ref_cls.relname = 'institutes'
           AND ref_att.attname = 'id'
    ) INTO v_has_fk;

    IF NOT v_has_fk THEN
        RAISE EXCEPTION 'apply_tenant_table_security: %.%.institute_id must reference public.institutes(id)', p_schema_name, p_table_name;
    END IF;

    IF p_grants IS NULL OR btrim(p_grants) = '' THEN
        RAISE EXCEPTION 'apply_tenant_table_security: p_grants must specify at least one privilege';
    END IF;

    FOREACH v_grant_token IN ARRAY string_to_array(p_grants, ',') LOOP
        v_grant_token := upper(btrim(v_grant_token));
        IF v_grant_token NOT IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE') THEN
            RAISE EXCEPTION 'apply_tenant_table_security: unsupported privilege "%" (allowed: SELECT, INSERT, UPDATE, DELETE)', v_grant_token;
        END IF;
        IF NOT (v_grant_token = ANY(v_validated_grants)) THEN
            v_validated_grants := array_append(v_validated_grants, v_grant_token);
        END IF;
    END LOOP;

    v_grants_sql := array_to_string(v_validated_grants, ', ');
    v_index_name := 'idx_' || p_table_name || '_institute_id';

    EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', p_schema_name, p_table_name);
    EXECUTE format('ALTER TABLE %I.%I FORCE ROW LEVEL SECURITY', p_schema_name, p_table_name);
    EXECUTE format('DROP POLICY IF EXISTS inst_isolation ON %I.%I', p_schema_name, p_table_name);
    EXECUTE format(
        'CREATE POLICY inst_isolation ON %I.%I ' ||
        'USING (institute_id = NULLIF(current_setting(''app.institute_id'', true), '''')::UUID) ' ||
        'WITH CHECK (institute_id = NULLIF(current_setting(''app.institute_id'', true), '''')::UUID)',
        p_schema_name,
        p_table_name
    );
    EXECUTE format('CREATE INDEX IF NOT EXISTS %I ON %I.%I (institute_id)', v_index_name, p_schema_name, p_table_name);
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM PUBLIC', p_schema_name, p_table_name);
    EXECUTE format('REVOKE ALL ON TABLE %I.%I FROM app_user', p_schema_name, p_table_name);
    EXECUTE format('GRANT %s ON TABLE %I.%I TO app_user', v_grants_sql, p_schema_name, p_table_name);
END;
$$;

REVOKE ALL ON FUNCTION public.apply_tenant_table_security(TEXT, TEXT, TEXT) FROM PUBLIC;
