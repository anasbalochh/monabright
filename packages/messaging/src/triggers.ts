import { withOrg, type OrgDb } from '@monabright/db';
import { eachOne } from './each.js';
import { resolveSegment, type SegmentFilters } from './segments.js';

/**
 * The date sweep.
 *
 * Until this existed a follow-up could only start because someone enrolled
 * somebody. Everything in the build library that begins on its own — a policy
 * coming up for renewal, a birthday, a licensing deadline ninety days out —
 * had no way to begin.
 *
 * It lives beside the runner rather than in a package of its own because the
 * two do the same kind of job: the runner decides when the next step of a
 * sequence is owed, this decides when a sequence is owed at all. Neither sends
 * anything. Firing a trigger produces an enrollment, and the runner does the
 * rest under every check it already applies.
 *
 * Date-driven only. A trigger on a stage changing needs something that notices
 * the change, and there is no surface in this product yet where a stage
 * changes — see the note at the top of the migration.
 */

export interface SweepResult {
  triggers: number;
  /** Contacts newly enrolled by a trigger firing. */
  enrolled: number;
  /** Occurrences already recorded. Re-running a sweep should be all of these. */
  alreadyFired: number;
  /** Due, but the contact is already working through that sequence. */
  busy: number;
  /** Triggers or people this run could not handle. Still owed, so tried again next time. */
  failed: number;
}

interface TriggerRow {
  id: string;
  name: string;
  sequence_id: string;
  kind: string;
  timezone: string;
  on_month: number | null;
  on_day: number | null;
  on_weekday: number | null;
  segment_id: string | null;
}

/** What day it is where this business is. */
function localParts(now: Date, timezone: string): { year: number; month: number; day: number; weekday: number; iso: string } {
  const fmt = (opts: Intl.DateTimeFormatOptions) => {
    try {
      return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: timezone }).format(now);
    } catch {
      return new Intl.DateTimeFormat('en-US', { ...opts, timeZone: 'UTC' }).format(now);
    }
  };
  const year = Number(fmt({ year: 'numeric' }));
  const month = Number(fmt({ month: 'numeric' }));
  const day = Number(fmt({ day: 'numeric' }));
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(fmt({ weekday: 'short' }));
  return { year, month, day, weekday, iso: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}` };
}

/**
 * The ISO week, for a weekly send's occurrence key.
 *
 * A weekly trigger firing twice in one week is the failure to prevent, and a
 * date alone will not do it — the same weekday next week is a different send,
 * and the same weekday this week is not. The year and week number together say
 * exactly which Tuesday this is.
 */
function isoWeek(year: number, month: number, day: number): string {
  const d = new Date(Date.UTC(year, month - 1, day));
  // Thursday decides the week's year, which is the whole point of ISO weeks:
  // a 1 January that falls on a Saturday belongs to the previous year's last
  // week, and a naive year + week would fire twice in eight days.
  const dayNum = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const week =
    1 + Math.round(((d.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
  return `${d.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

interface DueRow {
  contact_id: string;
  occurrence: string;
}

interface EnrollmentRow {
  id: string;
  status: string;
  run?: number;
}

/**
 * Fires every due trigger for one org.
 *
 * Safe to run as often as you like. That safety is not in this function — it
 * is the unique constraint on (trigger_id, contact_id, occurrence), and the
 * insert that loses the race is the one that does nothing. Getting it from a
 * "have we already?" read instead would be a race the day two workers
 * overlapped, and the symptom would be a contact texted twice on their
 * birthday.
 */
export async function sweepTriggers(
  orgId: string,
  now: Date = new Date(),
): Promise<SweepResult> {
  return withOrg(orgId, async (db) => sweepWith(db, now));
}

/** The body, against an already-scoped handle. Separated so it can be tested. */
export async function sweepWith(db: OrgDb, now: Date): Promise<SweepResult> {
  const triggers = await db.selectMany<TriggerRow>('triggers', { active: true });
  const result: SweepResult = { triggers: triggers.length, enrolled: 0, alreadyFired: 0, busy: 0, failed: 0 };

  let people = 0;
  const broken = await eachOne(triggers, (t) => `trigger ${t.id}`, async (trigger) => {
    // A stage trigger fires on an event, not on a date. It is handled where
    // the stage actually changes, and skipping it here is what stops a sweep
    // re-firing every no-show recovery once a day forever.
    if (trigger.kind === 'stage_change') return;

    const due =
      trigger.kind === 'recurring_yearly' || trigger.kind === 'recurring_weekly'
        ? await recurringDue(db, trigger, now)
        : // Which contacts a dated trigger is due for today, worked out in the
          // database rather than by reading every contact into memory.
          await db.rpcForOrg<DueRow[]>('contacts_due_for_trigger', {
            p_trigger_id: trigger.id,
            p_now: now.toISOString(),
          });

    people += await eachOne(Array.isArray(due) ? due : [], (r) => `trigger ${trigger.id} for ${r.contact_id}`, async (row) => {
      // Claim the occurrence BEFORE enrolling, for the same reason the sender
      // reserves an idempotency key before dispatch: if this insert is the one
      // that loses, nothing should have happened yet.
      const claimed = await claim(db, trigger.id, row);
      if (!claimed) {
        result.alreadyFired += 1;
        return;
      }

      try {
        const outcome = await startSequence(db, trigger.sequence_id, row.contact_id, now);
        if (outcome === 'enrolled') result.enrolled += 1;
        else result.busy += 1;
      } catch (err) {
        // Given back, so the next sweep starts it. Kept, a yearly send that
        // failed once would be marked as done until next year.
        await db.deleteById('trigger_fires', claimed);
        throw err;
      }
    });
  });

  return { ...result, failed: broken + people };
}

/**
 * Whether a recurring send lands today, and on whom.
 *
 * The date part is worked out here rather than in SQL, unlike the dated
 * triggers, and for a reason that is about what is being asked. A dated
 * trigger asks a question of every contact row — whose renewal is ninety days
 * out — which is a query. A recurring send asks one question of the calendar,
 * the same answer for everybody, and then asks who is in the segment. Pushing
 * that into a per-contact function would run the calendar check once per
 * contact to get the same answer each time.
 *
 * Everything is in the business's own timezone. A holiday is the business's
 * day; a training night is the business's night.
 */
async function recurringDue(db: OrgDb, trigger: TriggerRow, now: Date): Promise<DueRow[]> {
  const today = localParts(now, trigger.timezone);

  const lands =
    trigger.kind === 'recurring_yearly'
      ? today.month === trigger.on_month && today.day === trigger.on_day
      : today.weekday === trigger.on_weekday;

  if (!lands) return [];

  /**
   * The occurrence, and the two kinds name it differently.
   *
   * Yearly is the year: Christmas fires once in 2026. Weekly is the ISO week,
   * because the same weekday next week is a different send and a date alone
   * could not tell a sweep run twice on Tuesday from a sweep run on two
   * consecutive Tuesdays.
   */
  const occurrence =
    trigger.kind === 'recurring_yearly'
      ? String(today.year)
      : isoWeek(today.year, today.month, today.day);

  const contactIds = trigger.segment_id
    ? await contactsInSegment(db, trigger.segment_id)
    : (await db.selectAll<{ id: string }>('contacts', {})).map((c) => c.id);

  return contactIds.map((contact_id) => ({ contact_id, occurrence }));
}

async function contactsInSegment(db: OrgDb, segmentId: string): Promise<string[]> {
  const segment = await db.selectOne<{ filters: SegmentFilters | null }>('segments', {
    id: segmentId,
  });
  // A segment that has been deleted selects nobody. Falling back to everybody
  // would turn a removed filter into a send to the whole list.
  if (!segment) return [];
  return resolveSegment(db, segment.filters ?? {});
}

/** True when this firing is ours. False when the occurrence was already taken. */
async function claim(db: OrgDb, triggerId: string, row: DueRow): Promise<string | null> {
  try {
    const fire = await db.insert('trigger_fires', {
      trigger_id: triggerId,
      contact_id: row.contact_id,
      occurrence: row.occurrence,
    });
    return fire.id;
  } catch (err) {
    if (isUniqueViolation(err)) return null;
    throw err;
  }
}

/**
 * Puts a contact at the start of a sequence.
 *
 * The complication is that `enrollments` is unique on (sequence_id,
 * contact_id), which is right for its original job — enrolling the same person
 * twice should be a no-op — and wrong for a trigger that comes round every
 * year. A birthday would fire once in a contact's life and never again.
 *
 * So a finished enrollment is restarted. An ACTIVE one is not, and that is the
 * part worth being careful about: the contact may be mid-way through this
 * sequence from somewhere else entirely, and resetting them to step zero would
 * re-send messages they received last week. The trigger is due, the contact is
 * busy, and waiting is the answer that cannot annoy anybody.
 *
 * A restart counts the run, which is what makes this year's message a
 * different message from last year's to the send gate.
 */
export async function startSequence(
  db: OrgDb,
  sequenceId: string,
  contactId: string,
  now: Date = new Date(),
): Promise<'enrolled' | 'busy'> {
  const existing = await db.selectOne<EnrollmentRow>('enrollments', {
    sequence_id: sequenceId,
    contact_id: contactId,
  });

  if (!existing) {
    await db.insert('enrollments', {
      sequence_id: sequenceId,
      contact_id: contactId,
      step_index: 0,
      next_run_at: now.toISOString(),
      status: 'active',
    });
    return 'enrolled';
  }

  if (existing.status === 'active') return 'busy';

  await db.update('enrollments', existing.id, {
    step_index: 0,
    next_run_at: now.toISOString(),
    status: 'active',
    run: (existing.run ?? 1) + 1,
  });
  return 'enrolled';
}

function isUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    String((err as Error).message).includes('duplicate key')
  );
}
