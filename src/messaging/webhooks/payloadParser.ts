export const META_WHATSAPP_PROVIDER = 'meta_whatsapp_cloud';

export type MetaDeliveryStatus = 'sent' | 'delivered' | 'read' | 'failed';

const VALID_DELIVERY_STATUSES = new Set<string>(['sent', 'delivered', 'read', 'failed']);

export interface ParsedInboundMessage {
  provider: typeof META_WHATSAPP_PROVIDER;
  wabaId: string | null;
  phoneNumberId: string;
  providerMessageId: string;
  senderWaId: string;
  senderName: string | null;
  messageType: string;
  textBody: string | null;
  interactiveType: string | null;
  interactiveId: string | null;
  replyToProviderMessageId: string | null;
  providerTimestamp: Date;
  rawPayload: Record<string, unknown>;
}

export interface ParsedStatusEvent {
  provider: typeof META_WHATSAPP_PROVIDER;
  wabaId: string | null;
  phoneNumberId: string;
  providerMessageId: string;
  status: MetaDeliveryStatus;
  providerTimestampUnix: string;
  providerTimestamp: Date;
  dedupeKey: string;
  errorCode: string | null;
  errorTitle: string | null;
  errorMessage: string | null;
  rawPayload: Record<string, unknown>;
}

export interface ParsedMetaWebhook {
  inboundMessages: ParsedInboundMessage[];
  statusEvents: ParsedStatusEvent[];
  ignoredCount: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value === 'string' && value.trim() !== '') {
    return value.trim();
  }
  return null;
}

function parseUnixTimestamp(value: unknown): { unix: string; date: Date } | null {
  const raw =
    typeof value === 'number' && Number.isFinite(value)
      ? String(Math.trunc(value))
      : asNonEmptyString(value);
  if (!raw || !/^\d{1,13}$/.test(raw)) return null;

  const seconds = Number(raw);
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return null;
  return { unix: raw, date };
}

function buildContactNameMap(rawContacts: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!Array.isArray(rawContacts)) return map;

  for (const item of rawContacts) {
    const contact = asRecord(item);
    const waId = asNonEmptyString(contact?.wa_id);
    const profile = asRecord(contact?.profile);
    const name = asNonEmptyString(profile?.name);
    if (waId && name) {
      map.set(waId, name);
    }
  }
  return map;
}

function extractMessageContent(msg: Record<string, unknown>, messageType: string): {
  textBody: string | null;
  interactiveType: string | null;
  interactiveId: string | null;
} {
  if (messageType === 'text') {
    const textObj = asRecord(msg.text);
    return {
      textBody: typeof textObj?.body === 'string' ? textObj.body : null,
      interactiveType: null,
      interactiveId: null,
    };
  }

  if (messageType === 'interactive') {
    const interactive = asRecord(msg.interactive);
    const interactiveType = asNonEmptyString(interactive?.type);
    if (interactiveType === 'button_reply') {
      const reply = asRecord(interactive?.button_reply);
      return {
        textBody: asNonEmptyString(reply?.title),
        interactiveType: 'button_reply',
        interactiveId: asNonEmptyString(reply?.id),
      };
    }
    if (interactiveType === 'list_reply') {
      const reply = asRecord(interactive?.list_reply);
      return {
        textBody: asNonEmptyString(reply?.title),
        interactiveType: 'list_reply',
        interactiveId: asNonEmptyString(reply?.id),
      };
    }
    return {
      textBody: null,
      interactiveType,
      interactiveId: null,
    };
  }

  if (messageType === 'button') {
    const button = asRecord(msg.button);
    return {
      textBody: asNonEmptyString(button?.text),
      interactiveType: 'button',
      interactiveId: asNonEmptyString(button?.payload),
    };
  }

  return {
    textBody: null,
    interactiveType: null,
    interactiveId: null,
  };
}

/**
 * Pure parser for verified Meta WhatsApp Business Account webhook payloads.
 * Extracts batched inbound messages and delivery status updates while safely
 * ignoring unsupported fields and unknown message types.
 */
export function parseMetaWebhookPayload(payload: unknown): ParsedMetaWebhook {
  const inboundMessages: ParsedInboundMessage[] = [];
  const statusEvents: ParsedStatusEvent[] = [];
  let ignoredCount = 0;

  const root = asRecord(payload);
  if (!root || root.object !== 'whatsapp_business_account' || !Array.isArray(root.entry)) {
    return { inboundMessages, statusEvents, ignoredCount: 1 };
  }

  for (const rawEntry of root.entry) {
    const entry = asRecord(rawEntry);
    if (!entry || !Array.isArray(entry.changes)) {
      ignoredCount += 1;
      continue;
    }

    const wabaId = asNonEmptyString(entry.id);

    for (const rawChange of entry.changes) {
      const change = asRecord(rawChange);
      if (!change || change.field !== 'messages') {
        ignoredCount += 1;
        continue;
      }

      const value = asRecord(change.value);
      const metadata = asRecord(value?.metadata);
      const phoneNumberId = asNonEmptyString(metadata?.phone_number_id);
      if (!value || !phoneNumberId) {
        ignoredCount += 1;
        continue;
      }

      const contacts = buildContactNameMap(value.contacts);

      if (Array.isArray(value.messages)) {
        for (const rawMsg of value.messages) {
          const msg = asRecord(rawMsg);
          const providerMessageId = asNonEmptyString(msg?.id);
          const senderWaId = asNonEmptyString(msg?.from);
          const ts = parseUnixTimestamp(msg?.timestamp);

          if (!msg || !providerMessageId || !senderWaId || !ts) {
            ignoredCount += 1;
            continue;
          }

          const messageType = asNonEmptyString(msg.type) ?? 'unknown';
          const content = extractMessageContent(msg, messageType);
          const context = asRecord(msg.context);
          const replyToProviderMessageId = asNonEmptyString(context?.id);

          inboundMessages.push({
            provider: META_WHATSAPP_PROVIDER,
            wabaId,
            phoneNumberId,
            providerMessageId,
            senderWaId,
            senderName: contacts.get(senderWaId) ?? null,
            messageType,
            textBody: content.textBody,
            interactiveType: content.interactiveType,
            interactiveId: content.interactiveId,
            replyToProviderMessageId,
            providerTimestamp: ts.date,
            rawPayload: msg,
          });
        }
      }

      if (Array.isArray(value.statuses)) {
        for (const rawStatus of value.statuses) {
          const st = asRecord(rawStatus);
          const providerMessageId = asNonEmptyString(st?.id);
          const statusStr = asNonEmptyString(st?.status);
          const ts = parseUnixTimestamp(st?.timestamp);

          if (
            !st ||
            !providerMessageId ||
            !statusStr ||
            !VALID_DELIVERY_STATUSES.has(statusStr) ||
            !ts
          ) {
            ignoredCount += 1;
            continue;
          }

          const status = statusStr as MetaDeliveryStatus;
          let errorCode: string | null = null;
          let errorTitle: string | null = null;
          let errorMessage: string | null = null;

          if (Array.isArray(st.errors) && st.errors.length > 0) {
            const firstError = asRecord(st.errors[0]);
            if (firstError) {
              if (typeof firstError.code === 'number' || typeof firstError.code === 'string') {
                errorCode = String(firstError.code);
              }
              errorTitle = asNonEmptyString(firstError.title);
              const errorData = asRecord(firstError.error_data);
              errorMessage =
                asNonEmptyString(errorData?.details) ?? asNonEmptyString(firstError.message);
            }
          }

          statusEvents.push({
            provider: META_WHATSAPP_PROVIDER,
            wabaId,
            phoneNumberId,
            providerMessageId,
            status,
            providerTimestampUnix: ts.unix,
            providerTimestamp: ts.date,
            dedupeKey: `${META_WHATSAPP_PROVIDER}:${providerMessageId}:${status}:${ts.unix}`,
            errorCode,
            errorTitle,
            errorMessage,
            rawPayload: st,
          });
        }
      }
    }
  }

  return { inboundMessages, statusEvents, ignoredCount };
}
