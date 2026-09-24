import { describe, expect, it } from 'vitest';
import { segmentCreate, triggerCreate } from '../packages/blocks/src/actions.js';

/**
 * What the Builder is not allowed to build.
 *
 * Every refusal here is a row that would otherwise be written, look perfectly
 * healthy, and reach nobody — a group filtered on a field that does not exist,
 * a holiday send aimed at a group that was never created, a yearly trigger set
 * for the 31st of April. Nothing fires, nothing errors, and the owner finds out
 * on the morning it did not send.
 *
 * The live eval proves these against real Supabase. They are here as well
 * because they cost nothing to run and they are the Builder's guardrail: the
 * model proposes, and these are the sentences that say no.
 */

interface Ctx {
  db: {
    selectOne(table: string, match: Record<string, unknown>): Promise<unknown>;
    selectMany(table: string, match?: Record<string, unknown>): Promise<unknown[]>;
    insert(table: string, row: Record<string, unknown>): Promise<{ id: string }>;
    insertMany(table: string, rows: Record<string, unknown>[]): Promise<{ id: string }[]>;
    deleteById(table: string, id: string): Promise<void>;
  };
  orgId: string;
}

function ctx(tables: Record<string, Record<string, unknown>[]> = {}) {
  const written: { table: string; row: Record<string, unknown> }[] = [];
  let n = 0;
  const rows = (t: string) => tables[t] ?? [];

  return {
    written,
    ctx: {
      orgId: '00000000-0000-4000-8000-000000000001',
      db: {
        async selectOne(table: string, match: Record<string, unknown>) {
          return rows(table).find((r) => Object.entries(match).every(([k, v]) => r[k] === v)) ?? null;
        },
        async selectMany(table: string) {
          return rows(table);
        },
        async insert(table: string, row: Record<string, unknown>) {
          written.push({ table, row });
          return { id: `id-${++n}` };
        },
        async insertMany(table: string, list: Record<string, unknown>[]) {
          for (const row of list) written.push({ table, row });
          return list.map(() => ({ id: `id-${++n}` }));
        },
        async deleteById() {},
      },
    } as unknown as Ctx,
  };
}

const FIELDS = [{ key: 'role' }, { key: 'renewal_date' }];
const STAGES = [{ name: 'New' }, { name: 'Client' }];
const SEQUENCES = [{ id: 'seq1', name: 'Holiday note' }];

describe('a group has to mean somebody', () => {
  it('is built when its filter is something the data can answer', async () => {
    const { ctx: c, written } = ctx({ custom_fields: FIELDS, stages: STAGES });
    const effects = await segmentCreate.apply(c as never, {
      name: 'Clients',
      notCustom: { key: 'role', equals: 'agent' },
    } as never);

    expect(written[0]!.table).toBe('segments');
    expect(written[0]!.row.filters).toEqual({ notCustom: { key: 'role', equals: 'agent' } });
    expect(effects).toHaveLength(1);
  });

  it('is refused when it filters on a field nobody defined', async () => {
    const { ctx: c, written } = ctx({ custom_fields: FIELDS });
    await expect(
      segmentCreate.apply(c as never, {
        name: 'Ghosts',
        custom: { key: 'never_defined', equals: 'x' },
      } as never),
    ).rejects.toThrow(/never_defined/);
    expect(written).toHaveLength(0);
  });

  it('is refused when it names a stage no pipeline has', async () => {
    const { ctx: c } = ctx({ custom_fields: FIELDS, stages: STAGES });
    await expect(
      segmentCreate.apply(c as never, { name: 'Old timers', stage: 'Renamed Last Week' } as never),
    ).rejects.toThrow(/not on any pipeline/);
  });

  it('is refused with no filter at all, because that is everybody', async () => {
    const { ctx: c } = ctx({ custom_fields: FIELDS });
    await expect(
      segmentCreate.apply(c as never, { name: 'Everyone really' } as never),
    ).rejects.toThrow(/every contact/);
  });

  it('the same group again does nothing, rather than failing the whole plan', async () => {
    const { ctx: c, written } = ctx({
      custom_fields: FIELDS,
      segments: [{ id: 'g1', name: 'Clients', filters: { notCustom: { key: 'role', equals: 'agent' } } }],
    });
    const effects = await segmentCreate.apply(c as never, {
      name: 'Clients',
      notCustom: { key: 'role', equals: 'agent' },
    } as never);

    expect(written).toHaveLength(0);
    // And no effect either: an effect is what rollback deletes, and this is
    // an audience somebody may already be sending to.
    expect(effects).toHaveLength(0);
  });

  it('but the same NAME meaning something else is refused out loud', async () => {
    const { ctx: c } = ctx({
      custom_fields: FIELDS,
      segments: [{ id: 'g1', name: 'Clients', filters: { notCustom: { key: 'role', equals: 'agent' } } }],
    });
    await expect(
      segmentCreate.apply(c as never, {
        name: 'Clients',
        custom: { key: 'role', equals: 'agent' },
      } as never),
    ).rejects.toThrow(/already exists/);
  });
});

describe('a send that comes round has to be able to fire', () => {
  const base = { sequenceName: 'Holiday note', timezone: 'America/Chicago', offsetDays: 0 };

  it('is built with a date and a group', async () => {
    const { ctx: c, written } = ctx({
      sequences: SEQUENCES,
      segments: [{ id: 'g1', name: 'Clients' }],
    });
    await triggerCreate.apply(c as never, {
      ...base,
      name: 'Christmas',
      kind: 'recurring_yearly',
      onMonth: 12,
      onDay: 25,
      segmentName: 'Clients',
    } as never);

    const row = written[0]!.row;
    expect(row.on_month).toBe(12);
    expect(row.on_day).toBe(25);
    expect(row.segment_id).toBe('g1');
  });

  it('is refused on a date that is not on the calendar', async () => {
    const { ctx: c, written } = ctx({ sequences: SEQUENCES });
    await expect(
      triggerCreate.apply(c as never, {
        ...base,
        name: 'Never',
        kind: 'recurring_yearly',
        onMonth: 4,
        onDay: 31,
      } as never),
    ).rejects.toThrow(/not\s+a date on the calendar/);
    expect(written).toHaveLength(0);
  });

  it('and 29 February is allowed, because it is a real date', async () => {
    const { ctx: c, written } = ctx({ sequences: SEQUENCES });
    await triggerCreate.apply(c as never, {
      ...base,
      name: 'Leap day',
      kind: 'recurring_yearly',
      onMonth: 2,
      onDay: 29,
    } as never);
    expect(written).toHaveLength(1);
  });

  it('is refused when it names a group that was never built', async () => {
    const { ctx: c, written } = ctx({ sequences: SEQUENCES, segments: [] });
    await expect(
      triggerCreate.apply(c as never, {
        ...base,
        name: 'Aimless',
        kind: 'recurring_weekly',
        onWeekday: 3,
        segmentName: 'People Who Were Never Built',
      } as never),
    ).rejects.toThrow(/People Who Were Never Built/);
    expect(written).toHaveLength(0);
  });

  it('is refused when a dated trigger names a group, which would be ignored', async () => {
    // The dated kinds ask the database which contacts have a date coming up,
    // and that query knows nothing about groups — so an audience named here
    // would be stored and never consulted.
    const { ctx: c } = ctx({ sequences: SEQUENCES, segments: [{ id: 'g1', name: 'Clients' }] });
    await expect(
      triggerCreate.apply(c as never, {
        ...base,
        name: 'Renewals',
        kind: 'date_field',
        sourceField: 'renewal_date',
        segmentName: 'Clients',
      } as never),
    ).rejects.toThrow(/already about one person/);
  });

  it('is refused when it points at a sequence nobody built', async () => {
    const { ctx: c } = ctx({ sequences: [] });
    await expect(
      triggerCreate.apply(c as never, {
        ...base,
        name: 'Orphan',
        kind: 'recurring_weekly',
        onWeekday: 1,
      } as never),
    ).rejects.toThrow(/no\s+sequence by that name/);
  });

  it('is refused when it watches a stage that is not on the pipeline', async () => {
    const { ctx: c } = ctx({ sequences: SEQUENCES, stages: STAGES });
    await expect(
      triggerCreate.apply(c as never, {
        ...base,
        name: 'No-show recovery',
        kind: 'stage_change',
        onStage: 'Ghosted',
      } as never),
    ).rejects.toThrow(/not a stage/);
  });
});
