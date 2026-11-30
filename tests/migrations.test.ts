import { randomUUID } from 'node:crypto';
import pg from 'pg';
import type { PoolClient } from 'pg';
import { afterAll, describe, expect, it } from 'vitest';
import { asInstitute } from '../src/db/tenant.js';
import { getTestDatabaseUrl } from './helpers/testDatabase.js';

const A = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';

const pool = new pg.Pool({
  connectionString: getTestDatabaseUrl(),
});

afterAll(async () => {
  await pool.end();
});

async function withoutInstitute<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('begin');
    return await fn(c);
  } finally {
    await c.query('rollback').catch(() => undefined);
    c.release();
  }
}

interface TenantTableTestSpec {
  table: string;
  appendOnly?: boolean;
  insertSql: (instituteId: string) => { text: string; values: unknown[] };
  updateSql: string;
  deleteSql: string;
}

/**
 * Reusable automated migration test suite for any institute-scoped table.
 * Verifies schema structure, FK, RLS, FORCE RLS, inst_isolation policy,
 * institute_id index, cross-tenant blocking, missing-context fail-closed,
 * and append-only permission enforcement.
 */
function describeTenantTableMigration(spec: TenantTableTestSpec): void {
  describe(`tenant migration standard: ${spec.table}`, () => {
    it('has NOT NULL uuid institute_id column referencing public.institutes(id)', async () => {
      const col = await pool.query(
        `SELECT data_type, is_nullable
           FROM information_schema.columns
          WHERE table_schema = 'public'
            AND table_name = $1
            AND column_name = 'institute_id'`,
        [spec.table],
      );
      expect(col.rows).toEqual([{ data_type: 'uuid', is_nullable: 'NO' }]);

      const fk = await pool.query(
        `SELECT 1
           FROM pg_catalog.pg_constraint con
           JOIN pg_catalog.pg_class tbl ON tbl.oid = con.conrelid
           JOIN pg_catalog.pg_namespace ns ON ns.oid = tbl.relnamespace
           JOIN pg_catalog.pg_class ref_tbl ON ref_tbl.oid = con.confrelid
           JOIN pg_catalog.pg_attribute src_att
             ON src_att.attrelid = con.conrelid AND src_att.attnum = con.conkey[1]
           JOIN pg_catalog.pg_attribute ref_att
             ON ref_att.attrelid = con.confrelid AND ref_att.attnum = con.confkey[1]
          WHERE ns.nspname = 'public'
            AND tbl.relname = $1
            AND con.contype = 'f'
            AND src_att.attname = 'institute_id'
            AND ref_tbl.relname = 'institutes'
            AND ref_att.attname = 'id'`,
        [spec.table],
      );
      expect(fk.rowCount).toBe(1);
    });

    it('has RLS enabled, FORCE RLS enabled, inst_isolation policy, and institute_id index', async () => {
      const rel = await pool.query(
        `SELECT c.relrowsecurity, c.relforcerowsecurity
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relname = $1`,
        [spec.table],
      );
      expect(rel.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);

      const pol = await pool.query(
        `SELECT policyname
           FROM pg_catalog.pg_policies
          WHERE schemaname = 'public'
            AND tablename = $1
            AND policyname = 'inst_isolation'`,
        [spec.table],
      );
      expect(pol.rowCount).toBe(1);

      const idx = await pool.query(
        `SELECT indexname
           FROM pg_catalog.pg_indexes
          WHERE schemaname = 'public'
            AND tablename = $1
            AND indexname = $2`,
        [spec.table, `idx_${spec.table}_institute_id`],
      );
      expect(idx.rowCount).toBe(1);
    });

    it('blocks cross-institute SELECT and rejects cross-institute INSERT', async () => {
      await asInstitute(pool, A, async (c) => {
        const own = spec.insertSql(A);
        await c.query(own.text, own.values);

        await c.query('SAVEPOINT sp_foreign_insert');
        const foreign = spec.insertSql(B);
        await expect(c.query(foreign.text, foreign.values)).rejects.toThrow(/row-level security/);
        await c.query('ROLLBACK TO SAVEPOINT sp_foreign_insert');

        // Switch transaction-local context to B inside the same transaction:
        // B must not see the row just inserted for A.
        await c.query("SELECT set_config('app.institute_id', $1, true)", [B]);
        const leaked = await c.query(
          `SELECT institute_id FROM public.${spec.table} WHERE institute_id = $1`,
          [A],
        );
        expect(leaked.rowCount).toBe(0);
      });
    });

    it('fails closed when institute context is missing', async () => {
      await withoutInstitute(async (c) => {
        const selected = await c.query(`SELECT * FROM public.${spec.table}`);
        expect(selected.rowCount).toBe(0);

        const ins = spec.insertSql(A);
        await expect(c.query(ins.text, ins.values)).rejects.toThrow(/row-level security/);
      });
    });

    if (spec.appendOnly) {
      it('enforces append-only permissions for app_user (no UPDATE or DELETE)', async () => {
        await asInstitute(pool, A, async (c) => {
          const ins = spec.insertSql(A);
          const inserted = await c.query(ins.text, ins.values);
          expect(inserted.rowCount).toBe(1);

          await c.query('SAVEPOINT sp_update');
          await expect(c.query(spec.updateSql)).rejects.toThrow(/permission denied/);
          await c.query('ROLLBACK TO SAVEPOINT sp_update');

          await c.query('SAVEPOINT sp_delete');
          await expect(c.query(spec.deleteSql)).rejects.toThrow(/permission denied/);
          await c.query('ROLLBACK TO SAVEPOINT sp_delete');
        });
      });
    } else {
      it('disallows DELETE for app_user', async () => {
        await asInstitute(pool, A, async (c) => {
          await expect(c.query(spec.deleteSql)).rejects.toThrow(/permission denied/);
        });
      });
    }
  });
}

describeTenantTableMigration({
  table: 'whatsapp_accounts',
  appendOnly: false,
  insertSql: (inst) => ({
    text: `INSERT INTO public.whatsapp_accounts (institute_id, waba_id, phone_number_id, display_phone_number)
           VALUES ($1, $2, $3, $4)`,
    values: [inst, 'waba_test_1', `pn_${randomUUID().slice(0, 12)}`, '+919876543210'],
  }),
  updateSql: "UPDATE public.whatsapp_accounts SET display_phone_number = '+10000000000'",
  deleteSql: 'DELETE FROM public.whatsapp_accounts',
});

describeTenantTableMigration({
  table: 'messages',
  appendOnly: false,
  insertSql: (inst) => ({
    text: `INSERT INTO public.messages
             (institute_id, channel, provider, provider_message_id, phone_number_id, recipient, template_name, template_language, current_status)
           VALUES ($1, 'whatsapp', 'meta_whatsapp_cloud', $2, '106540352242922', '919876543210', 'hello_world', 'en_US', 'queued')`,
    values: [inst, `wamid.test.${randomUUID()}`],
  }),
  updateSql: "UPDATE public.messages SET current_status = 'sent'",
  deleteSql: 'DELETE FROM public.messages',
});

describeTenantTableMigration({
  table: 'message_status_events',
  appendOnly: true,
  insertSql: (inst) => {
    const wamid = `wamid.status.${randomUUID()}`;
    return {
      text: `INSERT INTO public.message_status_events
               (institute_id, provider, provider_message_id, phone_number_id, status, provider_timestamp, raw_payload, dedupe_key)
             VALUES ($1, 'meta_whatsapp_cloud', $2, '106540352242922', 'sent', now(), '{}'::jsonb, $3)`,
      values: [inst, wamid, `meta:${wamid}:sent:1`],
    };
  },
  updateSql: "UPDATE public.message_status_events SET status = 'delivered'",
  deleteSql: 'DELETE FROM public.message_status_events',
});

describeTenantTableMigration({
  table: 'inbound_messages',
  appendOnly: true,
  insertSql: (inst) => ({
    text: `INSERT INTO public.inbound_messages
             (institute_id, provider, provider_message_id, phone_number_id, sender_wa_id, message_type, text_body, provider_timestamp, raw_payload)
           VALUES ($1, 'meta_whatsapp_cloud', $2, '106540352242922', '919876543210', 'text', 'Hello', now(), '{}'::jsonb)`,
    values: [inst, `wamid.in.${randomUUID()}`],
  }),
  updateSql: "UPDATE public.inbound_messages SET text_body = 'tampered'",
  deleteSql: 'DELETE FROM public.inbound_messages',
});

describe('status event schema and orphan correlation', () => {
  it('supports queued, sent, delivered, read, failed and stores orphan callbacks with dedupe', async () => {
    await asInstitute(pool, A, async (c) => {
      const wamid = `wamid.orphan.${randomUUID()}`;
      const statuses = ['queued', 'sent', 'delivered', 'read', 'failed'] as const;

      for (const status of statuses) {
        const res = await c.query(
          `INSERT INTO public.message_status_events
             (institute_id, provider, provider_message_id, phone_number_id, status, provider_timestamp, error_code, error_title, error_message, raw_payload, dedupe_key)
           VALUES ($1, 'meta_whatsapp_cloud', $2, '106540352242922', $3, now(), $4, $5, $6, '{}'::jsonb, $7)
           ON CONFLICT (institute_id, dedupe_key) DO NOTHING`,
          [
            A,
            wamid,
            status,
            status === 'failed' ? '131026' : null,
            status === 'failed' ? 'Message undeliverable' : null,
            status === 'failed' ? 'Recipient not on WhatsApp' : null,
            `meta:${wamid}:${status}:1`,
          ],
        );
        expect(res.rowCount).toBe(1);
      }

      // Duplicate dedupe_key is ignored without error
      const dup = await c.query(
        `INSERT INTO public.message_status_events
           (institute_id, provider, provider_message_id, phone_number_id, status, provider_timestamp, raw_payload, dedupe_key)
         VALUES ($1, 'meta_whatsapp_cloud', $2, '106540352242922', 'sent', now(), '{}'::jsonb, $3)
         ON CONFLICT (institute_id, dedupe_key) DO NOTHING`,
        [A, wamid, `meta:${wamid}:sent:1`],
      );
      expect(dup.rowCount).toBe(0);

      const stored = await c.query(
        `SELECT status FROM public.message_status_events
          WHERE provider = 'meta_whatsapp_cloud' AND provider_message_id = $1`,
        [wamid],
      );
      expect(stored.rowCount).toBe(5);
    });
  });

  it('enforces correlation check constraint and indexes message_id for internal events', async () => {
    const idx = await pool.query(
      `SELECT indexname
         FROM pg_catalog.pg_indexes
        WHERE schemaname = 'public'
          AND tablename = 'message_status_events'
          AND indexname = 'idx_message_status_events_message_id'`,
    );
    expect(idx.rowCount).toBe(1);

    await asInstitute(pool, A, async (c) => {
      // Rejects an event that has neither message_id nor provider_message_id.
      await expect(
        c.query(
          `INSERT INTO public.message_status_events
             (institute_id, message_id, provider, provider_message_id, phone_number_id, status, provider_timestamp, raw_payload, dedupe_key)
           VALUES ($1, NULL, 'meta_whatsapp_cloud', NULL, NULL, 'queued', now(), '{}'::jsonb, $2)`,
          [A, `uncorrelated:${randomUUID()}`],
        ),
      ).rejects.toThrow(/chk_message_status_events_correlation/);
    });
  });
});

describe('secure WhatsApp account lookup and role isolation', () => {
  it('resolves active phone_number_id under app_user without institute context, and returns NULL for unknown or inactive', async () => {
    const activePhoneA = `pn_active_a_${randomUUID().slice(0, 8)}`;
    const inactivePhoneA = `pn_inactive_a_${randomUUID().slice(0, 8)}`;
    const unknownPhone = `pn_unknown_${randomUUID().slice(0, 8)}`;

    await asInstitute(pool, A, async (c) => {
      await c.query(
        `INSERT INTO public.whatsapp_accounts (institute_id, waba_id, phone_number_id, is_active)
         VALUES ($1, 'waba_a', $2, true), ($1, 'waba_a', $3, false)`,
        [A, activePhoneA, inactivePhoneA],
      );

      // Clear institute context to simulate an unauthenticated inbound Meta webhook.
      await c.query("SELECT set_config('app.institute_id', '', true)");

      // Direct table read must still fail closed with 0 rows.
      const direct = await c.query('SELECT * FROM public.whatsapp_accounts');
      expect(direct.rowCount).toBe(0);

      // SECURITY DEFINER lookup resolves active number -> Institute A.
      const activeRes = await c.query(
        'SELECT public.resolve_whatsapp_institute($1) AS institute_id',
        [activePhoneA],
      );
      expect(activeRes.rows[0]?.institute_id).toBe(A);

      // Inactive number returns NULL.
      const inactiveRes = await c.query(
        'SELECT public.resolve_whatsapp_institute($1) AS institute_id',
        [inactivePhoneA],
      );
      expect(inactiveRes.rows[0]?.institute_id).toBeNull();

      // Unknown number returns NULL.
      const unknownRes = await c.query(
        'SELECT public.resolve_whatsapp_institute($1) AS institute_id',
        [unknownPhone],
      );
      expect(unknownRes.rows[0]?.institute_id).toBeNull();
    });
  });

  it('prevents app_user from impersonating whatsapp_lookup_executor and confirms least privileges', async () => {
    await withoutInstitute(async (c) => {
      await expect(c.query('SET ROLE whatsapp_lookup_executor')).rejects.toThrow(/permission denied/);
    });

    const roles = await pool.query(
      `SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolinherit
         FROM pg_catalog.pg_roles
        WHERE rolname IN ('app_user', 'whatsapp_lookup_executor')
        ORDER BY rolname`,
    );
    expect(roles.rows).toEqual([
      {
        rolname: 'app_user',
        rolcanlogin: true,
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
      },
      {
        rolname: 'whatsapp_lookup_executor',
        rolcanlogin: false,
        rolsuper: false,
        rolbypassrls: false,
        rolinherit: false,
      },
    ]);

    const membership = await pool.query(
      "SELECT pg_has_role('app_user', 'whatsapp_lookup_executor', 'MEMBER') AS is_member",
    );
    expect(membership.rows[0]?.is_member).toBe(false);

    const fn = await pool.query(
      `SELECT p.prosecdef, pg_get_userbyid(p.proowner) AS owner, p.proconfig
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'
          AND p.proname = 'resolve_whatsapp_institute'`,
    );
    expect(fn.rows).toEqual([
      {
        prosecdef: true,
        owner: 'whatsapp_lookup_executor',
        proconfig: ['search_path=pg_catalog, pg_temp'],
      },
    ]);
  });
});
