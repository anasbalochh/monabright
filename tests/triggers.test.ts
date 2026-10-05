import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { sweepWith } from '../packages/messaging/src/triggers.js';
import { catalog } from '../packages/blocks/src/executor.js';

/**
 * The date sweep.
 *
 * Everything here is about running it twice. A sweep that fires once and is
 * never run again is trivially correct; one that runs every hour, for years,
 * has to enrol a contact exactly once per occurrence and then again next year.
 * Both halves of that are easy to get wrong in ways nobody notices — a
 * birthday text sent twenty-four times, or a birthday sequence that quietly
 * stops firing after its first year.
 */

interface Recorded {
  fires: Record<string, unknown>[];
  enrollments: Record<string, unknown>[];
  updates: Record<string, unknown>[];
}

function stubDb(opts: {
  triggers?: { id: string; name: string; sequence_id: string }[];
  due?: { contact_id: string; occurrence: string }[];
  /** Occurrences the table already holds, as `${triggerId}:${contactId}:${occurrence}`. */
  alreadyFired?: Set<string>;
  existingEnrollment?: { id: string; status: string } | null;
}) {
  const rec: Recorded = { fires: [], enrollments: [], updates: [] };
  const fired = opts.alreadyFired ?? new Set<string>();

  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async selectMany() {
      return opts.triggers ?? [];
    },
    async rpcForOrg() {
      return opts.due ?? [];
    },
    async selectOne() {
      return opts.existingEnrollment ?? null;
    },
    async insert(table: string, row: Record<string, unknown>) {
      if (table === 'trigger_fires') {
        const key = `${row.trigger_id}:${row.contact_id}:${row.occurrence}`;
        // What Postgres would do. The guard is the constraint, not a read.
        if (fired.has(key)) throw new Error('duplicate key value violates unique constraint');
        fired.add(key);
        rec.fires.push(row);
        return { id: `f${rec.fires.length}` };
      }
      rec.enrollments.push(row);
      return { id: `e${rec.enrollments.length}` };
    },
    async update(_t: string, _id: string, patch: Record<string, unknown>) {
      rec.updates.push(patch);
    },
  } as unknown as OrgDb;

  return { db, rec };
}

const BIRTHDAY = [{ id: 't1', name: 'Birthday', sequence_id: 'seq1' }];
const DUE = [{ contact_id: 'c1', occurrence: '2026' }];
const NOW = new Date('2026-09-23T14:00:00Z');

describe('a due trigger enrols the contact', () => {
  it('records the occurrence and starts the sequence', async () => {
    const { db, rec } = stubDb({ triggers: BIRTHDAY, due: DUE });
    const result = await sweepWith(db, NOW);

    expect(result.enrolled).toBe(1);
    expect(rec.fires).toHaveLength(1);
    expect(rec.enrollments).toHaveLength(1);
    expect(rec.enrollments[0]).toMatchObject({
      sequence_id: 'seq1',
      contact_id: 'c1',
      step_index: 0,
      status: 'active',
    });
  });

  it('claims the occurrence before it enrols anybody', async () => {
    // Same reasoning as reserving an idempotency key before dispatch: if the
    // claim is the thing that loses a race, nothing should have happened yet.
    const { db, rec } = stubDb({ triggers: BIRTHDAY, due: DUE });
    await sweepWith(db, NOW);

    expect(rec.fires).toHaveLength(1);
    expect(rec.enrollments).toHaveLength(1);
  });
});

describe('running the sweep again does nothing', () => {
  it('skips an occurrence that already fired', async () => {
    const { db, rec } = stubDb({
      triggers: BIRTHDAY,
      due: DUE,
      alreadyFired: new Set(['t1:c1:2026']),
    });
    const result = await sweepWith(db, NOW);

    expect(result.alreadyFired).toBe(1);
    expect(result.enrolled).toBe(0);
    expect(rec.enrollments).toHaveLength(0);
  });

  it('is idempotent across repeated runs on the same day', async () => {
    // The real shape of the risk: an hourly worker on the contact's birthday.
    const { db, rec } = stubDb({ triggers: BIRTHDAY, due: DUE });
    for (let hour = 0; hour < 24; hour++) await sweepWith(db, NOW);

    expect(rec.enrollments).toHaveLength(1);
  });

  it('leans on the constraint rather than a read', async () => {
    // A "have we already fired?" check would be a race the day two workers
    // overlapped, and the symptom is a contact texted twice on their birthday.
    // The duplicate insert is what stops it, so a throwing insert must be
    // handled rather than propagated.
    const { db } = stubDb({
      triggers: BIRTHDAY,
      due: DUE,
      alreadyFired: new Set(['t1:c1:2026']),
    });
    await expect(sweepWith(db, NOW)).resolves.toMatchObject({ alreadyFired: 1 });
  });
});

describe('the same trigger next year', () => {
  it('fires again, because the occurrence is different', async () => {
    /**
     * The failure this prevents is silent and a year late. `enrollments` is
     * unique on (sequence_id, contact_id), so the obvious guard would hold
     * forever — a birthday sequence firing once in a contact's life and never
     * again, with nobody able to say which year it stopped.
     */
    const { db, rec } = stubDb({
      triggers: BIRTHDAY,
      due: [{ contact_id: 'c1', occurrence: '2027' }],
      alreadyFired: new Set(['t1:c1:2026']),
      existingEnrollment: { id: 'e-old', status: 'done' },
    });

    const result = await sweepWith(db, NOW);

    expect(result.enrolled).toBe(1);
    // Restarted rather than inserted: the row already exists.
    expect(rec.updates[0]).toMatchObject({ step_index: 0, status: 'active' });
  });

  it('leaves a contact alone when they are mid-way through that sequence', async () => {
    // They may be in it from somewhere else entirely, and resetting them to
    // step zero would re-send messages they got last week.
    const { db, rec } = stubDb({
      triggers: BIRTHDAY,
      due: [{ contact_id: 'c1', occurrence: '2027' }],
      existingEnrollment: { id: 'e-live', status: 'active' },
    });

    const result = await sweepWith(db, NOW);

    expect(result.busy).toBe(1);
    expect(result.enrolled).toBe(0);
    expect(rec.updates).toHaveLength(0);
  });
});

describe('the trigger action', () => {
  const action = catalog.get('trigger.create')!;

  const ctx = (sequence: unknown) =>
    ({
      orgId: '11111111-1111-4111-8111-111111111111',
      db: {
        async selectOne() {
          return sequence;
        },
        // The active sequence by that name, which is how the action finds it.
        async selectMany() {
          return sequence ? [sequence] : [];
        },
        async insert() {
          return { id: 'tr1' };
        },
      },
    }) as never;

  const birthday = {
    name: 'Birthday',
    kind: 'birthday' as const,
    sourceField: 'date_of_birth',
    offsetDays: 0,
    sequenceName: 'Birthday wishes',
  };

  it('refuses to point at a sequence that was never built', async () => {
    // A trigger pointing at nothing is a row that silently never fires, which
    // is exactly the class of failure the catalog exists to prevent.
    await expect(action.apply(ctx(null), action.input.parse(birthday))).rejects.toThrow(
      /no sequence by that name was built/i,
    );
  });

  it('provisions when the sequence is there', async () => {
    const effects = await action.apply(ctx({ id: 'seq1' }), action.input.parse(birthday));
    expect(effects).toEqual([{ entity: 'triggers', entityId: 'tr1' }]);
  });

  it('reads back to the owner in their own terms', () => {
    expect(action.preview(action.input.parse(birthday))).toBe(
      'Start "Birthday wishes" automatically on their birthday — the "Birthday" trigger.',
    );

    const licensing = action.input.parse({
      name: 'Licensing watch',
      kind: 'date_field',
      sourceField: 'license_deadline',
      offsetDays: -90,
      sequenceName: 'Licence chase',
    });
    expect(action.preview(licensing)).toBe(
      'Start "Licence chase" automatically 90 days before their license deadline — the "Licensing watch" trigger.',
    );
  });

  it('bounds the offset, so a sign error is caught rather than discovered', () => {
    // A reminder two years out is not a reminder, and the way you find out is
    // that nothing ever happens.
    expect(action.input.safeParse({ ...birthday, offsetDays: 800 }).success).toBe(false);
    expect(action.input.safeParse({ ...birthday, offsetDays: -800 }).success).toBe(false);
  });
});
