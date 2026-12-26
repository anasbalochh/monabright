import {
  advanceRegistration,
  messageProvider,
  registrar,
  registrationSubmitOn,
  type RegistrationOutcome,
  sweepAppointments,
  sweepTriggers,
  tickOrg,
  type AppointmentSweepResult,
  type SweepResult,
  type TickResult,
} from '@monabright/messaging';
import { allOrgIds, withOrg } from '@monabright/db';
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

/**
 * Appointment reminders, as something the outside world can poke.
 *
 * This was the hole: bookAppointment wrote reminder rows, the sweep knew how
 * to send them, and nothing ever called the sweep. Every reminder this product
 * has ever laid out would have sat in the table until its meeting passed and
 * then been swept away as stale — a confirmation the client was promised and
 * never received.
 *
 * A third cadence, because it answers a third question. The runner asks "is
 * the next step of this enrolment owed" (minutes). The date sweep asks "has
 * someone's date come round" (daily). This asks "is it two hours before
 * somebody's meeting", and two hours before is a moment that has to be
 * noticed within a few minutes of arriving — so this one runs often, like the
 * runner, and not daily, like the date sweep.
 */
export interface AppointmentSummary extends Partial<AppointmentSweepResult> {
  ok: boolean;
  orgId?: string;
  skipped?: string;
}

export async function sweepOrgAppointments(orgId: string): Promise<AppointmentSummary> {
  if (!orgId) return { ok: false, skipped: 'no orgId given' };

  if (!liveReady().ok) {
    return { ok: false, orgId, skipped: 'live mode is not configured' };
  }

  const result = await sweepAppointments(orgId, { provider: messageProvider() });
  return { ok: true, orgId, ...result };
}

/**
 * Carrier registration, moved on by one step for one org.
 *
 * Hourly is plenty: carrier review takes days to weeks. Anything that costs
 * money (brand, campaign, number) runs only when A2P_SUBMIT is "on"; checking
 * on a submission already made always runs, and is free.
 */
export async function advanceOrgRegistration(
  orgId: string,
): Promise<RegistrationOutcome & { orgId?: string }> {
  if (!orgId) return { ok: false, skipped: 'no orgId given' };
  if (!liveReady().ok) return { ok: false, orgId, skipped: 'live mode is not configured' };
  const result = await withOrg(orgId, (db) =>
    advanceRegistration({ db, registrar: registrar(), submit: registrationSubmitOn() }),
  );
  return { ...result, orgId };
}

/**
 * The same jobs, for every org, from one scheduled call.
 *
 * A hosted scheduler fires a URL. It cannot pass an org id, and it should not
 * have to know one — a deployment with forty clients would otherwise need
 * forty cron entries and a fortieth one added by hand every time somebody
 * signs up.
 *
 * Two things this does NOT do, both on purpose:
 *
 *   It does not stop at the first failure. One org with a broken row must not
 *   silence the other thirty-nine, so a throw is caught, counted and named.
 *
 *   It does not run past its deadline. A serverless function is killed when
 *   its time is up, mid-write, with no record of how far it got. So this stops
 *   itself while it still can and reports how many orgs it did not reach —
 *   which is a number somebody can act on, unlike a timeout.
 */
export interface EveryOrgSummary {
  ok: boolean;
  /** Orgs the run actually got to. */
  ran: number;
  /** Orgs it ran out of time for. Should be zero; a standing number is a problem. */
  skipped: number;
  /** Failures by org, so one broken tenant is visible rather than silent. */
  failed: { orgId: string; error: string }[];
  /** Whatever the jobs themselves counted, added up. */
  totals: Record<string, number>;
}

/**
 * How long a run may take before it stops itself, in milliseconds.
 *
 * Under the function's own ceiling — vercel.json allows sixty seconds — so
 * that stopping is something this code decides rather than something the
 * platform does to it mid-write.
 */
const DEFAULT_BUDGET_MS = 45_000;

export type CronJob = 'sequences' | 'triggers' | 'appointments' | 'registrations';

/**
 * The seams, so the two behaviours that matter can be tested without a
 * database: that one org failing does not silence the rest, and that a run
 * stops itself before the platform kills it. Both are invisible when they
 * break — the first looks like a quiet tenant, the second like a slow one.
 */
export interface EveryOrgDeps {
  budgetMs?: number;
  now?: () => number;
  list?: () => Promise<string[]>;
  run?: (job: CronJob, orgId: string) => Promise<Record<string, unknown>>;
}

export async function everyOrg(
  job: CronJob,
  options: EveryOrgDeps = {},
): Promise<EveryOrgSummary> {
  const summary: EveryOrgSummary = { ok: true, ran: 0, skipped: 0, failed: [], totals: {} };

  // Injected work is the test's, and it is not the platform's business
  // whether live mode is configured.
  if (!options.run && !liveReady().ok) {
    return { ...summary, ok: false, totals: {} };
  }

  const clock = options.now ?? Date.now;
  const deadline = clock() + (options.budgetMs ?? DEFAULT_BUDGET_MS);
  const listed = await (options.list ?? allOrgIds)();
  // Begins somewhere different each time. From the top every time, the orgs
  // past the deadline would be the same ones, and they would never be reached.
  const from = Math.floor(Math.random() * listed.length);
  const orgIds = [...listed.slice(from), ...listed.slice(0, from)];

  for (const orgId of orgIds) {
    if (clock() >= deadline) {
      summary.skipped = orgIds.length - summary.ran - summary.failed.length;
      break;
    }

    try {
      const result = options.run
        ? await options.run(job, orgId)
        : job === 'sequences'
          ? await runSequences(orgId)
          : job === 'triggers'
            ? await sweepOrgTriggers(orgId)
            : job === 'registrations'
              ? await advanceOrgRegistration(orgId)
              : await sweepOrgAppointments(orgId);

      summary.ran += 1;
      // Added up rather than listed per org: a scheduler's log is read when
      // something looks wrong, and "sent: 0" across the whole deployment is
      // the line that says so.
      for (const [key, value] of Object.entries(result)) {
        if (typeof value === 'number') summary.totals[key] = (summary.totals[key] ?? 0) + value;
      }
      // Somebody in this org could not be handled. The rest of it was.
      if ('failed' in result && result.failed) summary.ok = false;
    } catch (err) {
      summary.ok = false;
      summary.failed.push({ orgId, error: err instanceof Error ? err.message : String(err) });
    }
  }

  return summary;
}
