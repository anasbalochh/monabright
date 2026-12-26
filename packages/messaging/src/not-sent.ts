import type { RefusalReason } from '@monabright/shared';

/**
 * A message that did not go, and whether asking again could help.
 *
 *   send_failed   not now: a rate limit, an outage, something of ours not set up
 *   bad_address   never: the number or email address cannot receive it
 *   opted_out     never: the carrier says they replied STOP
 *
 * Only for a message it is safe to send again. A text whose request got no
 * answer is not this: it may have gone, and a second one is worse than none.
 */
export type NotSentReason = Extract<RefusalReason, 'send_failed' | 'bad_address' | 'opted_out'>;

export class NotSentError extends Error {
  constructor(
    readonly notSent: NotSentReason,
    message: string,
  ) {
    super(message);
    this.name = 'NotSentError';
  }
}

/**
 * For what is looked up before a message is handed over. If that fails the
 * message certainly did not go, so it is asked for again, not counted as one
 * that may have.
 */
export async function beforeSending<T>(lookup: Promise<T>): Promise<T> {
  try {
    return await lookup;
  } catch (err) {
    if (notSentReason(err)) throw err;
    throw new NotSentError('send_failed', `Before sending: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Why it did not go, or null when nobody can say that it did not. */
export function notSentReason(err: unknown): NotSentReason | null {
  const why = (err as { notSent?: unknown } | null | undefined)?.notSent;
  return why === 'send_failed' || why === 'bad_address' || why === 'opted_out' ? why : null;
}
