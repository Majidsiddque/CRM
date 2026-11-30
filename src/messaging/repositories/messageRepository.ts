import type { PoolClient } from 'pg';
import {
  deriveStatusFromEvents,
  resolveNextStatus,
  type MessageStatus,
} from '../statusMachine.js';
import type { MessagingChannel, TemplateValues } from '../types.js';
import type {
  ParsedInboundMessage,
  ParsedStatusEvent,
} from '../webhooks/payloadParser.js';

export interface CreateQueuedMessageInput {
  instituteId: string;
  channel: MessagingChannel;
  provider: string;
  phoneNumberId: string | null;
  recipient: string;
  templateName: string;
  templateLanguage: string;
  templateValues: TemplateValues | undefined;
}

/**
 * Inserts an outgoing message row in `queued` status AND appends its matching
 * internal `queued` event to `public.message_status_events` in the same
 * `asInstitute` transaction before calling the external provider.
 */
export async function createQueuedMessage(
  c: PoolClient,
  input: CreateQueuedMessageInput,
): Promise<{ id: string; status: MessageStatus }> {
  const result = await c.query<{ id: string; current_status: MessageStatus }>(
    `INSERT INTO public.messages (
       institute_id,
       channel,
       provider,
       phone_number_id,
       recipient,
       template_name,
       template_language,
       template_values,
       current_status
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'queued')
     RETURNING id, current_status`,
    [
      input.instituteId,
      input.channel,
      input.provider,
      input.phoneNumberId,
      input.recipient,
      input.templateName,
      input.templateLanguage,
      JSON.stringify(input.templateValues ?? {}),
    ],
  );

  const row = result.rows[0];
  if (!row) {
    throw new Error('Failed to create queued message row');
  }

  await c.query(
    `INSERT INTO public.message_status_events (
       institute_id,
       message_id,
       provider,
       provider_message_id,
       phone_number_id,
       status,
       provider_timestamp,
       raw_payload,
       dedupe_key
     )
     VALUES ($1, $2, $3, NULL, $4, 'queued', now(), $5::jsonb, $6)
     ON CONFLICT (institute_id, dedupe_key) DO NOTHING`,
    [
      input.instituteId,
      row.id,
      input.provider,
      input.phoneNumberId,
      JSON.stringify({
        source: 'internal',
        channel: input.channel,
        template: input.templateName,
      }),
      `internal:${row.id}:queued`,
    ],
  );

  return { id: row.id, status: row.current_status };
}

/**
 * Persists the provider's message ID (e.g. Meta `wamid`) on an accepted message
 * while keeping `current_status = 'queued'` unless earlier webhook status events
 * already arrived (which are reconciled atomically without mutating history).
 *
 * Does NOT insert a false `sent` event on HTTP 200 API acceptance.
 * Handles duplicate `(provider, provider_message_id)` violations cleanly.
 */
export async function attachProviderMessageIdAndReconcile(
  c: PoolClient,
  params: {
    instituteId: string;
    messageId: string;
    provider: string;
    providerMessageId: string;
    phoneNumberId: string | null;
  },
): Promise<{ status: MessageStatus; duplicateProviderMessageId: boolean }> {
  await c.query('SAVEPOINT sp_attach_provider_id');
  try {
    await c.query(
      `UPDATE public.messages
          SET provider_message_id = $1,
              phone_number_id = COALESCE($2, phone_number_id),
              updated_at = now()
        WHERE id = $3`,
      [params.providerMessageId, params.phoneNumberId, params.messageId],
    );
    await c.query('RELEASE SAVEPOINT sp_attach_provider_id');
  } catch (err) {
    await c.query('ROLLBACK TO SAVEPOINT sp_attach_provider_id');
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') {
      await markMessageFailed(c, {
        instituteId: params.instituteId,
        messageId: params.messageId,
        provider: params.provider,
        phoneNumberId: params.phoneNumberId,
        errorCode: 'DUPLICATE_PROVIDER_MESSAGE_ID',
        errorMessage: 'Provider returned a duplicate provider message ID that already exists',
        retryable: false,
      });
      return { status: 'failed', duplicateProviderMessageId: true };
    }
    throw err;
  }

  const reconciled = await reconcileMessageStatusFromEvents(
    c,
    params.provider,
    params.providerMessageId,
  );
  return {
    status: reconciled ?? 'queued',
    duplicateProviderMessageId: false,
  };
}

export interface MarkMessageFailedParams {
  instituteId: string;
  messageId: string;
  provider: string;
  phoneNumberId?: string | null;
  providerMessageId?: string | null;
  errorCode?: string | null;
  errorTitle?: string | null;
  errorMessage?: string | null;
  retryable?: boolean;
}

/**
 * Marks a queued outgoing message as `failed` AND appends a matching `failed`
 * audit event to `public.message_status_events` in the same transaction.
 */
export async function markMessageFailed(
  c: PoolClient,
  params: MarkMessageFailedParams,
): Promise<void> {
  await c.query(
    `UPDATE public.messages
        SET current_status = 'failed',
            phone_number_id = COALESCE($2, phone_number_id),
            last_status_at = now(),
            updated_at = now()
      WHERE id = $1`,
    [params.messageId, params.phoneNumberId ?? null],
  );

  await c.query(
    `INSERT INTO public.message_status_events (
       institute_id,
       message_id,
       provider,
       provider_message_id,
       phone_number_id,
       status,
       provider_timestamp,
       error_code,
       error_title,
       error_message,
       raw_payload,
       dedupe_key
     )
     VALUES ($1, $2, $3, $4, $5, 'failed', now(), $6, $7, $8, $9::jsonb, $10)
     ON CONFLICT (institute_id, dedupe_key) DO NOTHING`,
    [
      params.instituteId,
      params.messageId,
      params.provider,
      params.providerMessageId ?? null,
      params.phoneNumberId ?? null,
      params.errorCode ?? null,
      params.errorTitle ?? null,
      params.errorMessage ?? null,
      JSON.stringify({
        source: 'internal',
        code: params.errorCode ?? null,
        retryable: params.retryable ?? false,
      }),
      `internal:${params.messageId}:failed`,
    ],
  );
}

/**
 * Inserts a verified incoming WhatsApp message into the append-only
 * `public.inbound_messages` table inside an active `asInstitute` transaction.
 */
export async function insertInboundMessage(
  c: PoolClient,
  instituteId: string,
  msg: ParsedInboundMessage,
): Promise<{ inserted: boolean }> {
  const result = await c.query(
    `INSERT INTO public.inbound_messages (
       institute_id,
       provider,
       provider_message_id,
       phone_number_id,
       sender_wa_id,
       sender_name,
       message_type,
       text_body,
       interactive_type,
       interactive_id,
       reply_to_provider_message_id,
       provider_timestamp,
       raw_payload
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb)
     ON CONFLICT (institute_id, provider, provider_message_id) DO NOTHING`,
    [
      instituteId,
      msg.provider,
      msg.providerMessageId,
      msg.phoneNumberId,
      msg.senderWaId,
      msg.senderName,
      msg.messageType,
      msg.textBody,
      msg.interactiveType,
      msg.interactiveId,
      msg.replyToProviderMessageId,
      msg.providerTimestamp,
      JSON.stringify(msg.rawPayload),
    ],
  );
  return { inserted: result.rowCount === 1 };
}

/**
 * Appends a verified delivery status event into `public.message_status_events`
 * (idempotent via `(institute_id, dedupe_key)`) and atomically advances
 * `public.messages.current_status` using row locking (`FOR UPDATE`) when a
 * matching outgoing message exists.
 *
 * Orphan callbacks (where no `messages` row exists yet) are still preserved in
 * `message_status_events` for later correlation.
 */
export async function recordStatusEvent(
  c: PoolClient,
  instituteId: string,
  ev: ParsedStatusEvent,
): Promise<{ inserted: boolean; statusUpdated: boolean; matchedMessage: boolean }> {
  const insertedRes = await c.query(
    `INSERT INTO public.message_status_events (
       institute_id,
       provider,
       provider_message_id,
       phone_number_id,
       status,
       provider_timestamp,
       error_code,
       error_title,
       error_message,
       raw_payload,
       dedupe_key
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11)
     ON CONFLICT (institute_id, dedupe_key) DO NOTHING`,
    [
      instituteId,
      ev.provider,
      ev.providerMessageId,
      ev.phoneNumberId,
      ev.status,
      ev.providerTimestamp,
      ev.errorCode,
      ev.errorTitle,
      ev.errorMessage,
      JSON.stringify(ev.rawPayload),
      ev.dedupeKey,
    ],
  );

  const inserted = insertedRes.rowCount === 1;

  const existing = await c.query<{ id: string; current_status: MessageStatus }>(
    `SELECT id, current_status
       FROM public.messages
      WHERE provider = $1
        AND provider_message_id = $2
      FOR UPDATE`,
    [ev.provider, ev.providerMessageId],
  );

  const messageRow = existing.rows[0];
  if (!messageRow) {
    return { inserted, statusUpdated: false, matchedMessage: false };
  }

  const nextStatus = resolveNextStatus(messageRow.current_status, ev.status);
  if (nextStatus === messageRow.current_status) {
    return { inserted, statusUpdated: false, matchedMessage: true };
  }

  await c.query(
    `UPDATE public.messages
        SET current_status = $1,
            last_status_at = GREATEST(COALESCE(last_status_at, $2::timestamptz), $2::timestamptz),
            updated_at = now()
      WHERE id = $3`,
    [nextStatus, ev.providerTimestamp, messageRow.id],
  );

  return { inserted, statusUpdated: true, matchedMessage: true };
}

/**
 * Derives and reconciles `messages.current_status` from preserved append-only
 * `message_status_events` when an outgoing message is correlated with orphan
 * callbacks that arrived earlier. Historical event rows are never modified.
 */
export async function reconcileMessageStatusFromEvents(
  c: PoolClient,
  provider: string,
  providerMessageId: string,
): Promise<MessageStatus | null> {
  const existing = await c.query<{ id: string; current_status: MessageStatus }>(
    `SELECT id, current_status
       FROM public.messages
      WHERE provider = $1
        AND provider_message_id = $2
      FOR UPDATE`,
    [provider, providerMessageId],
  );

  const messageRow = existing.rows[0];
  if (!messageRow) return null;

  const eventsRes = await c.query<{ status: MessageStatus; provider_timestamp: Date }>(
    `SELECT status, provider_timestamp
       FROM public.message_status_events
      WHERE provider = $1
        AND provider_message_id = $2
      ORDER BY provider_timestamp ASC`,
    [provider, providerMessageId],
  );

  if (eventsRes.rows.length === 0) {
    return messageRow.current_status;
  }

  const derived = deriveStatusFromEvents(
    eventsRes.rows.map((r) => ({
      status: r.status,
      providerTimestamp: new Date(r.provider_timestamp),
    })),
    messageRow.current_status,
  );

  const latestTimestamp = eventsRes.rows[eventsRes.rows.length - 1]?.provider_timestamp;
  if (derived !== messageRow.current_status && latestTimestamp) {
    await c.query(
      `UPDATE public.messages
          SET current_status = $1,
              last_status_at = GREATEST(COALESCE(last_status_at, $2::timestamptz), $2::timestamptz),
              updated_at = now()
        WHERE id = $3`,
      [derived, latestTimestamp, messageRow.id],
    );
  }

  return derived;
}
