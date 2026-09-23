import { messageProvider, sweepTriggers, tickOrg, type SweepResult, type TickResult } from '@monabright/messaging';
import { liveReady } from './coach-live.js';

/**
 * The runner, as something the outside world can poke.
 *
 * A scheduler — pg_cron, the edge function in supabase/functions, a cron
 * container — decides WHEN to tick. It does not decide what goes out, and it
 * does not send: that stays behind sendSms, which is the only code in the
 * repo allowed to hand a message to a carrier. Duplicating the consent, quiet
 * hours and cap checks into a second runtime would mean two places to get
 * compliance right, and only one of them would stay right.
 *
 * So this endpoint is deliberately thin: authorise, pick the provider, tick.
 */

/**
 * Twilio when it is configured, the log provider when it is not.
 *
 * The choice is made in one place, in packages/messaging, and nothing here
 * knows which it got — the consent, STOP, quiet-hours and cap checks in
 * sendSms run identically against either.
 */
const provider = () => messageProvider();

export interface RunSummary extends Partial<TickResult> {
  ok: boolean;
  orgId?: string;
  skipped?: string;
}

export async function runSequences(orgId: string): Promise<RunSummary> {
  if (!orgId) return { ok: false, skipped: 'no orgId given' };

  // Without the service role there is no database to run against. Saying so is
  // better than a tick that silently does nothing every minute.
  if (!liveReady().ok) {
    return { ok: false, orgId, skipped: 'live mode is not configured' };
  }

  const result = await tickOrg(orgId, { provider: provider() });
  return { ok: true, orgId, ...result };
}

export interface SweepSummary extends Partial<SweepResult> {
  ok: boolean;
  orgId?: string;
  skipped?: string;
}

/**
 * The date sweep, as something the outside world can poke.
 *
 * Kept separate from runSequences rather than folded into it, because the two
 * want different cadences and merging them would make one of the two wrong.
 * A sequence tick is minute-by-minute work — a lead who replied at 09:01 is
 * owed their next step at 09:01. A date sweep is asking "has anyone's date
 * come round", and a date changes once a day.
 *
 * Running the sweep every minute would be 1,440 passes over the contact book
 * to get the same answer 1,439 times.
 *
 * Firing it produces enrolments and nothing else. Whatever it starts still
 * goes out through sendSms, under every check that already applies — which is
 * also why a trigger firing at midnight local is not a problem: the first
 * message meets quiet hours, is refused, and the runner brings it back round
 * until 8am.
 */
export async function sweepOrgTriggers(orgId: string): Promise<SweepSummary> {
  if (!orgId) return { ok: false, skipped: 'no orgId given' };

  if (!liveReady().ok) {
    return { ok: false, orgId, skipped: 'live mode is not configured' };
  }

  const result = await sweepTriggers(orgId);
  return { ok: true, orgId, ...result };
}
