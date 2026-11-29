export type MessageStatus = 'queued' | 'sent' | 'delivered' | 'read' | 'failed';

/**
 * Monotonic progression for successful delivery milestones.
 * `failed` is intentionally NOT placed on this numeric scale because it is a
 * separate failure branch rather than a rank above `read`.
 */
const SUCCESS_PROGRESSION: Record<Exclude<MessageStatus, 'failed'>, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
};

/**
 * Returns true if `current` is allowed to advance to `incoming`.
 *
 * Rules:
 * - Successful milestones only advance forward: queued -> sent -> delivered -> read.
 * - Late `sent` or `delivered` callbacks never regress `delivered` or `read`.
 * - `failed` is permitted from pre-read states (`queued`, `sent`, `delivered`),
 *   but never downgrades an already `read` message.
 * - Once `failed`, a late `sent`/`delivered`/`queued` callback does not overwrite failure.
 */
export function canTransitionStatus(
  current: MessageStatus,
  incoming: MessageStatus,
): boolean {
  if (current === incoming) return false;

  if (current === 'read') {
    return false;
  }

  if (current === 'failed') {
    return false;
  }

  if (incoming === 'failed') {
    return current === 'queued' || current === 'sent' || current === 'delivered';
  }

  return SUCCESS_PROGRESSION[incoming] > SUCCESS_PROGRESSION[current];
}

/**
 * Computes the next persisted `messages.current_status` given the current status
 * and an incoming event status. Always returns either `incoming` (when allowed)
 * or `current` (when the event is late/out-of-order and must not regress state).
 */
export function resolveNextStatus(
  current: MessageStatus,
  incoming: MessageStatus,
): MessageStatus {
  return canTransitionStatus(current, incoming) ? incoming : current;
}

export interface HistoricalStatusEvent {
  status: MessageStatus;
  providerTimestamp: Date;
}

const TIE_BREAK_ORDER: Record<MessageStatus, number> = {
  queued: 0,
  sent: 1,
  delivered: 2,
  read: 3,
  failed: 4,
};

/**
 * Derives the current message status from preserved append-only status events
 * without modifying historical rows. Useful when an outgoing message is later
 * correlated with orphan callbacks that arrived earlier.
 */
export function deriveStatusFromEvents(
  events: ReadonlyArray<HistoricalStatusEvent>,
  initialStatus: MessageStatus = 'queued',
): MessageStatus {
  const ordered = [...events].sort((a, b) => {
    const timeDiff = a.providerTimestamp.getTime() - b.providerTimestamp.getTime();
    if (timeDiff !== 0) return timeDiff;
    return TIE_BREAK_ORDER[a.status] - TIE_BREAK_ORDER[b.status];
  });

  let status: MessageStatus = initialStatus;
  for (const ev of ordered) {
    status = resolveNextStatus(status, ev.status);
  }
  return status;
}
