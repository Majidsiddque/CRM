import type { MessageStatus } from './statusMachine.js';

export type { MessageStatus };

export type MessagingChannel = 'whatsapp' | 'sms';

export type TemplateValues = Record<string, string> | readonly string[];

export interface MessagingError {
  code: string;
  message: string;
  retryable: boolean;
  httpStatus?: number | null;
  providerSubcode?: number | null;
}

export interface SendMessageInput {
  instituteId: string;
  channel: MessagingChannel;
  recipient: string;
  template: string;
  values?: TemplateValues;
  language?: string;
  phoneNumberId?: string;
}

export interface SendMessageResult {
  messageId: string;
  channel: MessagingChannel;
  provider: string;
  providerMessageId: string | null;
  status: MessageStatus;
  accepted: boolean;
  error: MessagingError | null;
}

export interface AdapterSendRequest {
  channel: MessagingChannel;
  recipient: string;
  template: string;
  language: string;
  values?: TemplateValues;
  phoneNumberId?: string;
}

export interface AdapterSendResult {
  provider: string;
  phoneNumberId: string | null;
  providerMessageId: string | null;
  accepted: boolean;
  error: MessagingError | null;
}

export interface MessagingAdapter {
  readonly provider: string;
  readonly channels: readonly MessagingChannel[];
  send(request: AdapterSendRequest): Promise<AdapterSendResult>;
}
