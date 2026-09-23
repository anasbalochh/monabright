import { withOrg, type OrgDb } from '@monabright/db';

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
}

interface TriggerRow {
  id: string;
  name: string;
  sequence_id: string;
}

interface DueRow {
  contact_id: string;
  occurrence: string;
}

interface EnrollmentRow {
  id: string;
  status: string;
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
  const result: SweepResult = { triggers: triggers.length, enrolled: 0, alreadyFired: 0, busy: 0 };

  for (const trigger of triggers) {
    // Which contacts this trigger is due for today, worked out in the database
    // rather than by reading every contact into memory to compare a date.
    const due = await db.rpcForOrg<DueRow[]>('contacts_due_for_trigger', {
      p_trigger_id: trigger.id,
      p_now: now.toISOString(),
    });

    for (const row of Array.isArray(due) ? due : []) {
      // Claim the occurrence BEFORE enrolling, for the same reason the sender
      // reserves an idempotency key before dispatch: if this insert is the one
      // that loses, nothing should have happened yet.
      const claimed = await claim(db, trigger.id, row);
      if (!claimed) {
        result.alreadyFired += 1;
        continue;
      }

      const outcome = await startSequence(db, trigger.sequence_id, row.contact_id, now);
      if (outcome === 'enrolled') result.enrolled += 1;
      else result.busy += 1;
    }
  }

  return result;
}

/** True when this firing is ours. False when the occurrence was already taken. */
async function claim(db: OrgDb, triggerId: string, row: DueRow): Promise<boolean> {
  try {
    await db.insert('trigger_fires', {
      trigger_id: triggerId,
      contact_id: row.contact_id,
      occurrence: row.occurrence,
    });
    return true;
  } catch (err) {
    if (isUniqueViolation(err)) return false;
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
 */
async function startSequence(
  db: OrgDb,
  sequenceId: string,
  contactId: string,
  now: Date,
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
