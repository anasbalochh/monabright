import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { resolveSegment } from '../packages/messaging/src/segments.js';
import { sweepWith } from '../packages/messaging/src/triggers.js';

/**
 * Who a send reaches, and when it comes round.
 *
 * The live eval proves both against Postgres. These are the cases that are
 * cheap to run on every commit, and they are all the same failure wearing
 * different clothes: a filter that quietly matches everybody, or a calendar
 * check that quietly fires twice.
 */

interface Tables {
  contacts?: Record<string, unknown>[];
  stages?: Record<string, unknown>[];
  opportunities?: Record<string, unknown>[];
  segments?: Record<string, unknown>[];
  triggers?: Record<string, unknown>[];
}

function stubDb(tables: Tables, due: { contact_id: string; occurrence: string }[] = []) {
  const fired = new Set<string>();
  const enrolled: Record<string, unknown>[] = [];

  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async selectMany(table: string) {
      return (tables as Record<string, Record<string, unknown>[]>)[table] ?? [];
    },
    async selectAll(table: string) {
      return (tables as Record<string, Record<string, unknown>[]>)[table] ?? [];
    },
    async selectOne(table: string, match: Record<string, unknown>) {
      const rows = (tables as Record<string, Record<string, unknown>[]>)[table] ?? [];
      return (
        rows.find((r) => Object.entries(match).every(([k, v]) => r[k] === v)) ?? null
      );
    },
    async rpcForOrg() {
      // What the database answers for a DATED trigger. Not empty by default
      // in the stage-change case: a stub that says "nobody is due" makes the
      // skip look load-bearing when it is not.
      return due;
    },
    async insert(table: string, row: Record<string, unknown>) {
      if (table === 'trigger_fires') {
        const key = `${row.trigger_id}:${row.contact_id}:${row.occurrence}`;
        // What the unique constraint would do. The guard is the constraint.
        if (fired.has(key)) throw new Error('duplicate key value violates unique constraint');
        fired.add(key);
        return { id: `f${fired.size}` };
      }
      enrolled.push(row);
      return { id: `e${enrolled.length}` };
    },
    async update() {},
  } as unknown as OrgDb;

  return { db, fired, enrolled };
}

const CONTACTS = [
  { id: 'c1', source: 'form:leads', custom: { role: 'agent' } },
  { id: 'c2', source: 'form:leads', custom: { role: 'client' } },
  { id: 'c3', source: 'manual', custom: {} },
];

describe('a saved filter turns into the people it means', () => {
  it('no filters at all is everybody — which is why a build must give one', async () => {
    const { db } = stubDb({ contacts: CONTACTS });
    expect(await resolveSegment(db, {})).toEqual(['c1', 'c2', 'c3']);
  });

  it('leaves out our own agents', async () => {
    const { db } = stubDb({ contacts: CONTACTS });
    const ids = await resolveSegment(db, { notCustom: { key: 'role', equals: 'agent' } });
    expect(ids).toEqual(['c2', 'c3']);
  });

  it('and can pick them out on their own', async () => {
    const { db } = stubDb({ contacts: CONTACTS });
    expect(await resolveSegment(db, { custom: { key: 'role', equals: 'agent' } })).toEqual(['c1']);
  });

  it('matches a source by prefix, so one filter catches every hosted form', async () => {
    const { db } = stubDb({ contacts: CONTACTS });
    expect(await resolveSegment(db, { source: 'form:' })).toEqual(['c1', 'c2']);
  });

  it('reads a stage through opportunities, because a person can be in a pipeline twice', async () => {
    const { db } = stubDb({
      contacts: CONTACTS,
      stages: [
        { id: 's1', name: 'Client' },
        { id: 's2', name: 'New' },
      ],
      opportunities: [
        { contact_id: 'c1', stage_id: 's2' },
        { contact_id: 'c2', stage_id: 's1' },
        // The same person, earlier enquiry, still sitting in New. Being at
        // Client anywhere is what counts.
        { contact_id: 'c2', stage_id: 's2' },
      ],
    });
    expect(await resolveSegment(db, { stage: 'Client' })).toEqual(['c2']);
  });

  it('a stage that does not exist selects nobody, not everybody', async () => {
    const { db } = stubDb({ contacts: CONTACTS, stages: [{ id: 's1', name: 'Client' }] });
    expect(await resolveSegment(db, { stage: 'Renamed Last Week' })).toEqual([]);
  });

  it('filters stack', async () => {
    const { db } = stubDb({ contacts: CONTACTS });
    const ids = await resolveSegment(db, {
      source: 'form:',
      notCustom: { key: 'role', equals: 'agent' },
    });
    expect(ids).toEqual(['c2']);
  });
});

const CHRISTMAS = {
  id: 't1',
  name: 'Christmas',
  sequence_id: 'seq1',
  kind: 'recurring_yearly',
  timezone: 'America/Chicago',
  on_month: 12,
  on_day: 25,
  on_weekday: null,
  segment_id: 'g1',
  active: true,
};

const TUESDAY = {
  id: 't2',
  name: 'Training night',
  sequence_id: 'seq2',
  kind: 'recurring_weekly',
  timezone: 'America/Chicago',
  on_month: null,
  on_day: null,
  on_weekday: 2,
  segment_id: null,
  active: true,
};

const CLIENTS = [{ id: 'g1', name: 'Clients', filters: { notCustom: { key: 'role', equals: 'agent' } } }];

describe('a send that comes round on a calendar', () => {
  it('lands on its date, and only on its date', async () => {
    const quiet = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: CLIENTS });
    await sweepWith(quiet.db, new Date('2026-12-24T18:00:00Z'));
    expect(quiet.fired.size).toBe(0);

    const day = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: CLIENTS });
    const result = await sweepWith(day.db, new Date('2026-12-25T18:00:00Z'));
    expect(result.enrolled).toBe(2);
  });

  it('in the timezone the business keeps, not the one the server does', async () => {
    // 06:00 UTC on the 26th is still the evening of Christmas Day in Chicago.
    const still = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: CLIENTS });
    await sweepWith(still.db, new Date('2026-12-26T02:00:00Z'));
    expect(still.fired.size).toBe(2);
  });

  it('reaches the group and not our own agents', async () => {
    const { db, fired } = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: CLIENTS });
    await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
    expect([...fired].some((k) => k.includes(':c1:'))).toBe(false);
  });

  it('with no group named it reaches everybody — the case a build must not leave to chance', async () => {
    const open = { ...CHRISTMAS, segment_id: null };
    const { db, fired } = stubDb({ triggers: [open], contacts: CONTACTS });
    await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
    expect(fired.size).toBe(3);
  });

  it('a group that has been deleted selects nobody rather than everybody', async () => {
    const { db, fired } = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: [] });
    await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
    expect(fired.size).toBe(0);
  });

  it('is named by the year, so an hourly sweep sends once', async () => {
    const { db, fired } = stubDb({ triggers: [CHRISTMAS], contacts: CONTACTS, segments: CLIENTS });
    await sweepWith(db, new Date('2026-12-25T15:00:00Z'));
    const after = await sweepWith(db, new Date('2026-12-25T21:00:00Z'));
    expect(fired.size).toBe(2);
    expect(after.alreadyFired).toBe(2);
    // The year, and the year alone. Keyed by the date instead, the run-twice
    // case above would still pass while next Christmas never fired again —
    // a bug that takes twelve months to show itself.
    for (const key of fired) expect(key.endsWith(':2026')).toBe(true);
  });

  it('and by the ISO week when it is weekly, so two Tuesdays are two sends', async () => {
    const { db, fired } = stubDb({ triggers: [TUESDAY], contacts: CONTACTS });
    await sweepWith(db, new Date('2026-12-08T18:00:00Z'));
    await sweepWith(db, new Date('2026-12-08T23:30:00Z'));
    expect(fired.size).toBe(3);

    await sweepWith(db, new Date('2026-12-15T18:00:00Z'));
    expect(fired.size).toBe(6);
    expect([...fired].some((k) => k.endsWith('2026-W50'))).toBe(true);
    expect([...fired].some((k) => k.endsWith('2026-W51'))).toBe(true);
  });

  /**
   * The turn of the year is where a naive year-plus-week goes wrong. 1 January
   * 2027 is a Friday, so that whole week belongs to 2026 — and a key built
   * from the calendar year would call it 2027-W53, a week that has already
   * sent, and skip it.
   */
  it('gets the year boundary right', async () => {
    const friday = { ...TUESDAY, on_weekday: 5 };
    const { db, fired } = stubDb({ triggers: [friday], contacts: CONTACTS });
    await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
    await sweepWith(db, new Date('2027-01-01T18:00:00Z'));
    expect([...fired].filter((k) => k.includes(':c1:')).map((k) => k.split(':').pop())).toEqual([
      '2026-W52',
      '2026-W53',
    ]);
  });

  it('a stage trigger is left to the stage change, not fired once a day forever', async () => {
    /**
     * The database is told somebody IS due — which is what it would answer if
     * the sweep asked. The point of the case is that the sweep must not ask:
     * a stage trigger fires when the stage changes, and sweeping it as well
     * would re-run every no-show recovery once a day, forever.
     */
    const stage = { ...CHRISTMAS, kind: 'stage_change', segment_id: null };
    const { db, fired } = stubDb({ triggers: [stage], contacts: CONTACTS }, [
      { contact_id: 'c2', occurrence: '2026-12-25' },
    ]);
    await sweepWith(db, new Date('2026-12-25T18:00:00Z'));
    expect(fired.size).toBe(0);
  });

  it('and a dated trigger does ask, so the two are not both skipped', async () => {
    // The other half of the case above. Without this, a mutation that skipped
    // every trigger kind would pass.
    const dated = { ...CHRISTMAS, kind: 'birthday', segment_id: null };
    const { db, fired } = stubDb({ triggers: [dated], contacts: CONTACTS }, [
      { contact_id: 'c2', occurrence: '2026' },
    ]);
    await sweepWith(db, new Date('2026-06-01T18:00:00Z'));
    expect(fired.size).toBe(1);
  });
});
