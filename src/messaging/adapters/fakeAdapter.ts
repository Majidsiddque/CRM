import type {
  AdapterSendRequest,
  AdapterSendResult,
  MessagingAdapter,
  MessagingError,
} from '../types.js';

export const FAKE_MESSAGING_PROVIDER = 'fake_messaging';

export interface FakeAdapterOptions {
  provider?: string;
  phoneNumberId?: string;
  idPrefix?: string;
  nextProviderMessageId?: () => string;
  simulateError?: MessagingError | null;
}

export interface FakeMessagingAdapter extends MessagingAdapter {
  readonly sentRequests: AdapterSendRequest[];
  setSimulatedError(error: MessagingError | null): void;
  setNextProviderMessageId(id: string | null): void;
  reset(): void;
}

/**
 * Deterministic in-memory adapter for automated tests.
 * Makes zero network requests and supports both `whatsapp` and `sms` channels.
 */
export function createFakeMessagingAdapter(
  options: FakeAdapterOptions = {},
): FakeMessagingAdapter {
  const provider = options.provider ?? FAKE_MESSAGING_PROVIDER;
  const defaultPhoneNumberId = options.phoneNumberId ?? '106540352242922';
  const idPrefix = options.idPrefix ?? 'fake_msg';

  let counter = 0;
  let simulatedError: MessagingError | null = options.simulateError ?? null;
  let fixedNextId: string | null = null;
  const sentRequests: AdapterSendRequest[] = [];

  return {
    provider,
    channels: ['whatsapp', 'sms'] as const,
    sentRequests,

    setSimulatedError(error: MessagingError | null) {
      simulatedError = error;
    },

    setNextProviderMessageId(id: string | null) {
      fixedNextId = id;
    },

    reset() {
      counter = 0;
      simulatedError = null;
      fixedNextId = null;
      sentRequests.length = 0;
    },

    async send(request: AdapterSendRequest): Promise<AdapterSendResult> {
      sentRequests.push(request);

      if (simulatedError) {
        return {
          provider,
          phoneNumberId: request.phoneNumberId ?? defaultPhoneNumberId,
          providerMessageId: null,
          accepted: false,
          error: { ...simulatedError },
        };
      }

      counter += 1;
      const providerMessageId =
        fixedNextId ??
        (options.nextProviderMessageId
          ? options.nextProviderMessageId()
          : `${idPrefix}_${request.channel}_${counter}`);
      fixedNextId = null;

      return {
        provider,
        phoneNumberId:
          request.channel === 'whatsapp'
            ? (request.phoneNumberId ?? defaultPhoneNumberId)
            : null,
        providerMessageId,
        accepted: true,
        error: null,
      };
    },
  };
}

/**
 * Default SMS adapter until a dedicated SMS provider is selected and approved.
 */
export const unconfiguredSmsAdapter: MessagingAdapter = {
  provider: 'unconfigured_sms',
  channels: ['sms'] as const,
  async send(): Promise<AdapterSendResult> {
    return {
      provider: 'unconfigured_sms',
      phoneNumberId: null,
      providerMessageId: null,
      accepted: false,
      error: {
        code: 'SMS_PROVIDER_NOT_CONFIGURED',
        message: 'No SMS provider is configured yet. Select and configure an SMS provider adapter.',
        retryable: false,
      },
    };
  },
};
