/**
 * When the model cannot be reached, in words a person can act on.
 *
 * What an owner saw when the workspace ran out of allowance:
 *
 *   {"error":"400 {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",
 *   \"message\":\"You have reached your specified workspace API usage limits...
 *
 * as an HTTP 500, on the first click, on the landing page. That is a stack
 * trace wearing a JSON costume. The provider's message is good — it says what
 * happened and when it stops — it just arrives wrapped in three layers of
 * somebody else's format and a status code that says our server broke.
 *
 * So the handful of ways a model call fails for reasons that are not a bug
 * are named here, each with a sentence for the person looking at the screen
 * and a status that says what kind of problem it is. Anything not on this list
 * is still an error and still thrown as one.
 */

export type Unavailable =
  /** The workspace has spent what it was allowed. Will not fix itself soon. */
  | 'usage_limit'
  /** Too many requests right now. Will fix itself in seconds. */
  | 'busy'
  /** The key was refused. Somebody has to change a setting. */
  | 'misconfigured';

export class ModelUnavailable extends Error {
  readonly code = 'model_unavailable';

  constructor(
    readonly reason: Unavailable,
    /** For the person on the screen. */
    readonly userMessage: string,
    /** What the provider actually said, for the log and the run record. */
    readonly detail: string,
  ) {
    super(userMessage);
    this.name = 'ModelUnavailable';
  }

  /** 503 for all three: the service is there, it cannot answer right now. */
  get status(): number {
    return 503;
  }
}

/** Pulls whatever text an SDK error carries, however deeply it is wrapped. */
function text(err: unknown): string {
  if (!err) return '';
  if (typeof err === 'string') return err;
  if (err instanceof Error) {
    const nested = (err as { error?: unknown }).error;
    return `${err.message} ${nested ? JSON.stringify(nested) : ''}`;
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function status(err: unknown): number | undefined {
  const s = (err as { status?: unknown })?.status;
  return typeof s === 'number' ? s : undefined;
}

/**
 * Is this one of the failures that is not a bug?
 *
 * Returns null for everything else, so the caller rethrows the original: an
 * error this does not recognise must not be softened into "try again later",
 * because that is how a real defect goes unreported for a week.
 */
export function classifyModelError(err: unknown): ModelUnavailable | null {
  if (err instanceof ModelUnavailable) return err;

  const said = text(err);
  const code = status(err);

  /**
   * Out of allowance — the case that actually happened.
   *
   * Matched on the provider's words as well as the status, because it arrives
   * as a 400: an invalid request, as far as HTTP is concerned. The date it
   * lifts is in the message and is worth passing on — "come back on the 1st"
   * is an answer, "something went wrong" is not.
   */
  if (/usage limit|credit balance|spend limit|billing/i.test(said)) {
    const until = /regain access on ([0-9-]+(?: at [0-9:]+ UTC)?)/i.exec(said)?.[1];
    return new ModelUnavailable(
      'usage_limit',
      until
        ? `Sage is paused — this workspace has used its AI allowance for the month. It comes back on ${until}, or as soon as the limit is raised.`
        : 'Sage is paused — this workspace has used its AI allowance. It comes back as soon as the limit is raised.',
      said.slice(0, 500),
    );
  }

  if (code === 401 || code === 403 || /invalid (x-)?api.?key|authentication_error|permission/i.test(said)) {
    return new ModelUnavailable(
      'misconfigured',
      'Sage is not set up correctly on this server — the AI key was refused. This needs fixing in the deployment settings.',
      said.slice(0, 500),
    );
  }

  if (code === 429 || code === 529 || code === 503 || /overloaded|rate.?limit/i.test(said)) {
    return new ModelUnavailable(
      'busy',
      'Sage is getting a lot of requests right now. Give it a few seconds and send that again.',
      said.slice(0, 500),
    );
  }

  return null;
}
