import type pg from 'pg';
import { asInstitute } from '../db/tenant.js';
import { unconfiguredSmsAdapter } from './adapters/fakeAdapter.js';
import { createWhatsAppCloudAdapter } from './adapters/whatsappCloudAdapter.js';
import {
  DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE,
  normalizeRecipient,
  TEMPLATE_LANGUAGE_RE,
  TEMPLATE_NAME_RE,
  UUID_RE,
} from './config.js';
import {
  attachProviderMessageIdAndReconcile,
  createQueuedMessage,
  markMessageFailed,
} from './repositories/messageRepository.js';
import type {
  AdapterSendRequest,
  MessagingAdapter,
  MessagingChannel,
  SendMessageInput,
  SendMessageResult,
} from './types.js';

export class MessagingValidationError extends Error {
  readonly code = 'VALIDATION_ERROR';
  constructor(message: string) {
    super(message);
    this.name = 'MessagingValidationError';
  }
}

export interface MessagingServiceOptions {
  adapters?: Partial<Record<MessagingChannel, MessagingAdapter>>;
}

export interface MessagingService {
  sendMessage(input: SendMessageInput): Promise<SendMessageResult>;
}

function validateInput(input: SendMessageInput): {
  instituteId: string;
  channel: MessagingChannel;
  recipient: string;
  template: string;
  language: string;
} {
  if (!input || typeof input !== 'object') {
    throw new MessagingValidationError('message input is required');
  }

  const instituteId = (input.instituteId ?? '').trim();
  if (!UUID_RE.test(instituteId)) {
    throw new MessagingValidationError('instituteId must be a valid UUID');
  }

  if (input.channel !== 'whatsapp' && input.channel !== 'sms') {
    throw new MessagingValidationError('channel must be "whatsapp" or "sms"');
  }

  let recipient: string;
  try {
    recipient = normalizeRecipient(input.recipient ?? '');
  } catch (err) {
    throw new MessagingValidationError(
      err instanceof Error ? err.message : 'invalid recipient',
    );
  }

  const template = (input.template ?? '').trim();
  if (!template) {
    throw new MessagingValidationError('template is required');
  }
  if (!TEMPLATE_NAME_RE.test(template)) {
    throw new MessagingValidationError(
      'template must contain only lowercase letters, digits, and underscores',
    );
  }

  const language = (input.language ?? '').trim() || DEFAULT_WHATSAPP_TEMPLATE_LANGUAGE;
  if (!TEMPLATE_LANGUAGE_RE.test(language)) {
    throw new MessagingValidationError('language must be a valid language code (for example en_US)');
  }

  return { instituteId, channel: input.channel, recipient, template, language };
}

/**
 * Creates the standard CRM messaging service with dependency-injected adapters.
 *
 * Transaction boundary guarantee:
 *   1. Short RLS transaction commits the `queued` row in `public.messages`.
 *   2. External provider HTTP call runs completely OUTSIDE any DB transaction.
 *   3. Short RLS transaction attaches `provider_message_id` and reconciles any
 *      early webhook status events (or marks the row `failed` on error).
 */
export function createMessagingService(
  pool: pg.Pool,
  options: MessagingServiceOptions = {},
): MessagingService {
  const defaultWhatsApp = createWhatsAppCloudAdapter();

  function resolveAdapter(channel: MessagingChannel): MessagingAdapter {
    const custom = options.adapters?.[channel];
    if (custom) return custom;
    if (channel === 'whatsapp') return defaultWhatsApp;
    return unconfiguredSmsAdapter;
  }

  return {
    async sendMessage(input: SendMessageInput): Promise<SendMessageResult> {
      const validated = validateInput(input);
      const adapter = resolveAdapter(validated.channel);

      // Transaction 1: persist queued message under institute RLS, then release connection.
      const queued = await asInstitute(pool, validated.instituteId, async (c) => {
        const created = await createQueuedMessage(c, {
          instituteId: validated.instituteId,
          channel: validated.channel,
          provider: adapter.provider,
          phoneNumberId: input.phoneNumberId ?? null,
          recipient: validated.recipient,
          templateName: validated.template,
          templateLanguage: validated.language,
          templateValues: input.values,
        });
        await c.query('commit');
        return created;
      });

      // External call runs OUTSIDE any database transaction.
      const adapterRequest: AdapterSendRequest = {
        channel: validated.channel,
        recipient: validated.recipient,
        template: validated.template,
        language: validated.language,
        ...(input.values !== undefined ? { values: input.values } : {}),
        ...(input.phoneNumberId !== undefined ? { phoneNumberId: input.phoneNumberId } : {}),
      };
      const adapterResult = await adapter.send(adapterRequest);

      // Transaction 2: attach provider_message_id + reconcile early webhook events, or mark failed.
      if (adapterResult.accepted && adapterResult.providerMessageId) {
        const providerMessageId = adapterResult.providerMessageId;
        const outcome = await asInstitute(pool, validated.instituteId, async (c) => {
          const r = await attachProviderMessageIdAndReconcile(c, {
            instituteId: validated.instituteId,
            messageId: queued.id,
            provider: adapterResult.provider,
            providerMessageId,
            phoneNumberId: adapterResult.phoneNumberId,
          });
          await c.query('commit');
          return r;
        });

        if (outcome.duplicateProviderMessageId) {
          return {
            messageId: queued.id,
            channel: validated.channel,
            provider: adapterResult.provider,
            providerMessageId: null,
            status: 'failed',
            accepted: false,
            error: {
              code: 'DUPLICATE_PROVIDER_MESSAGE_ID',
              message: 'Provider returned a duplicate provider message ID that already exists',
              retryable: false,
            },
          };
        }

        return {
          messageId: queued.id,
          channel: validated.channel,
          provider: adapterResult.provider,
          providerMessageId,
          status: outcome.status,
          accepted: true,
          error: null,
        };
      }

      const error = adapterResult.error ?? {
        code: 'PROVIDER_ERROR',
        message: 'Messaging provider rejected the request',
        retryable: false,
      };

      await asInstitute(pool, validated.instituteId, async (c) => {
        await markMessageFailed(c, {
          instituteId: validated.instituteId,
          messageId: queued.id,
          provider: adapterResult.provider,
          phoneNumberId: adapterResult.phoneNumberId,
          errorCode: error.code,
          errorMessage: error.message,
          retryable: error.retryable,
        });
        await c.query('commit');
      });

      return {
        messageId: queued.id,
        channel: validated.channel,
        provider: adapterResult.provider,
        providerMessageId: null,
        status: 'failed',
        accepted: false,
        error,
      };
    },
  };
}
