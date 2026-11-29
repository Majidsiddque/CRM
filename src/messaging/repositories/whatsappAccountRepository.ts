import type pg from 'pg';

/**
 * Resolves a Meta Phone Number ID to its active CRM institute UUID using the
 * restricted SECURITY DEFINER function `public.resolve_whatsapp_institute`.
 *
 * Returns `null` when the phone number ID is unknown or inactive.
 */
export async function resolveInstituteByPhoneNumberId(
  pool: pg.Pool,
  phoneNumberId: string,
): Promise<string | null> {
  const result = await pool.query<{ institute_id: string | null }>(
    'SELECT public.resolve_whatsapp_institute($1) AS institute_id',
    [phoneNumberId],
  );
  return result.rows[0]?.institute_id ?? null;
}
