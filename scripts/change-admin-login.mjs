// Changes a user's login email and/or password directly in the database, the
// same way the app's own password reset does: new Argon2id hash, bumped
// password_version, and every session, refresh token, login challenge and
// pending reset for the user revoked. All in one transaction.
//
// Environment (never CLI arguments):
//   MIGRATION_DATABASE_URL  database owner connection
//   CURRENT_EMAIL           the login email to change
//   NEW_EMAIL               optional; leave empty to keep the email
//   NEW_PASSWORD            12-128 characters
// Used by deploy/hostinger/change-admin-login.ps1. Prints no secrets.
import argon2 from 'argon2';
import pg from 'pg';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
// Same parameters as src/auth/password.ts and scripts/bootstrap-admin.mjs.
const ARGON2_OPTIONS = {
  type: argon2.argon2id,
  memoryCost: 19_456,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
};

const dbUrl = (process.env.MIGRATION_DATABASE_URL ?? '').trim();
const currentEmail = (process.env.CURRENT_EMAIL ?? '').trim().toLowerCase();
const newEmail = (process.env.NEW_EMAIL ?? '').trim().toLowerCase() || currentEmail;
const password = process.env.NEW_PASSWORD ?? '';

if (!dbUrl) throw new Error('MIGRATION_DATABASE_URL is required.');
if (!EMAIL_RE.test(currentEmail)) throw new Error('CURRENT_EMAIL must be a valid email address.');
if (!EMAIL_RE.test(newEmail)) throw new Error('NEW_EMAIL must be a valid email address.');
if (password.length < 12 || password.length > 128) {
  throw new Error('NEW_PASSWORD must be between 12 and 128 characters.');
}
if (password.trim().toLowerCase() === 'change_me' || /^password/i.test(password.trim())) {
  throw new Error('NEW_PASSWORD cannot be a default or weak password.');
}

const passwordHash = await argon2.hash(password, ARGON2_OPTIONS);
const client = new pg.Client({ connectionString: dbUrl });
await client.connect();
try {
  await client.query('BEGIN');
  const found = await client.query(
    'SELECT id FROM public.users WHERE lower(email) = $1 FOR UPDATE',
    [currentEmail],
  );
  if (found.rowCount !== 1) throw new Error(`No user with email ${currentEmail}.`);
  const userId = found.rows[0].id;

  if (newEmail !== currentEmail) {
    const taken = await client.query(
      'SELECT 1 FROM public.users WHERE lower(email) = $1 AND id <> $2',
      [newEmail, userId],
    );
    if (taken.rowCount > 0) throw new Error(`Another user already uses ${newEmail}.`);
  }

  await client.query(
    `UPDATE public.users
        SET email = $2, password_hash = $3,
            password_version = password_version + 1, updated_at = now()
      WHERE id = $1`,
    [userId, newEmail, passwordHash],
  );
  await client.query(
    `UPDATE public.auth_refresh_tokens SET revoked_at = COALESCE(revoked_at, now())
      WHERE (session_id IN (SELECT id FROM public.auth_sessions WHERE user_id = $1)
             OR family_id IN (SELECT family_id FROM public.auth_sessions WHERE user_id = $1))
        AND revoked_at IS NULL`,
    [userId],
  );
  await client.query(
    `UPDATE public.auth_sessions
        SET revoked_at = COALESCE(revoked_at, now()),
            revoked_reason = COALESCE(revoked_reason, 'password_reset')
      WHERE user_id = $1 AND revoked_at IS NULL`,
    [userId],
  );
  await client.query(
    `UPDATE public.auth_login_challenges SET revoked_at = COALESCE(revoked_at, now())
      WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
    [userId],
  );
  await client.query(
    `UPDATE public.auth_password_resets SET revoked_at = now()
      WHERE user_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL`,
    [userId],
  );
  await client.query('COMMIT');
  console.log(`Login updated. Email: ${newEmail}. All existing sessions were signed out.`);
} catch (err) {
  await client.query('ROLLBACK').catch(() => undefined);
  throw err;
} finally {
  await client.end();
}
