import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the database is left holding.
 *
 * Breaking each of these on purpose went unnoticed by every other test: an
 * expired conversation that still answered, a failed build that left half a
 * CRM behind, and a lead moved to a stage its pipeline does not have.
 */

type Row = Record<string, unknown>;

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const tables: Record<string, Row[]> = {};
const rowsOf = (t: string) => (tables[t] ??= []);
let refuse: string | null = null;

vi.mock('../packages/db/src/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/db/src/index.js')>();
  let n = 0;
  const fits = (row: Row, match: Row) => Object.entries(match).every(([k, v]) => row[k] === v);
  const insert = async (t: string, row: Row) => {
    if (refuse === `${t}:${String(row.name)}`) throw new Error(`${t} refused`);
    const saved = { id: `${t}-${++n}`, ...row };
    rowsOf(t).push(saved);
    return saved;
  };
  const db = {
    orgId: ORG_ID,
    selectOne: async (t: string, m: Row) => rowsOf(t).find((r) => fits(r, m)) ?? null,
    selectMany: async (t: string, m: Row = {}) => rowsOf(t).filter((r) => fits(r, m)),
    selectAll: async (t: string, m: Row = {}) => rowsOf(t).filter((r) => fits(r, m)),
    insert,
    insertMany: async (t: string, rows: Row[]) => {
      const out: Row[] = [];
      for (const row of rows) out.push(await insert(t, row));
      return out;
    },
    update: async (t: string, id: string, patch: Row) => {
      Object.assign(rowsOf(t).find((r) => r.id === id) ?? {}, patch);
    },
    deleteById: async (t: string, id: string) => {
      tables[t] = rowsOf(t).filter((r) => r.id !== id);
    },
  };
  return { ...real, withOrg: async (_org: string, fn: (d: unknown) => unknown) => fn(db) };
});

let stored: Row | null = null;
vi.mock('../packages/db/src/client.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/db/src/client.js')>();
  const q = { select: () => q, eq: () => q, maybeSingle: async () => ({ data: stored, error: null }) };
  return { ...real, serviceClient: () => ({ from: () => q }) };
});

const { applyPlan } = await import('../packages/blocks/src/executor.js');
const { moveLead } = await import('../packages/web/server/crm.js');
const { readSession } = await import('../packages/db/src/sessions.js');

beforeEach(() => {
  for (const t of Object.keys(tables)) delete tables[t];
  refuse = null;
});

describe('a conversation past its time', () => {
  const at = (expires: string): Row => ({ id: 's', org_id: ORG_ID, mode: 'live', data: {}, expires_at: expires });
  const now = new Date('2026-12-19T12:00:00Z');

  it('does not answer, whether or not anything has cleaned it up', async () => {
    stored = at('2026-12-19T11:59:59Z');
    expect(await readSession('s', now)).toBeNull();
  });

  it('answers until then', async () => {
    stored = at('2026-12-19T12:00:01Z');
    expect((await readSession('s', now))?.id).toBe('s');
  });
});

describe('a build that fails partway', () => {
  const plan = {
    actions: [
      { actionId: 'pipeline.create', input: { name: 'Clients', stages: ['New', 'Contacted'] } },
      { actionId: 'pipeline.create', input: { name: 'Recruits', stages: ['Invited', 'Joined'] } },
    ],
  };

  it('leaves nothing behind', async () => {
    tables.build_plans = [{ id: 'plan', status: 'approved' }];
    refuse = 'pipelines:Recruits';
    const result = await applyPlan(ORG_ID, 'plan', plan as never);
    expect(result).toMatchObject({ ok: false, failedAt: { actionId: 'pipeline.create', error: 'pipelines refused' } });
    expect(rowsOf('pipelines')).toHaveLength(0);
    expect(rowsOf('stages')).toHaveLength(0);
    expect(rowsOf('build_plans')[0]).toMatchObject({ status: 'rolled_back' });
  });
});

describe('moving a lead', () => {
  it('to a stage the pipeline does not have is refused, and the lead stays put', async () => {
    tables.opportunities = [{ id: 'o1', pipeline_id: 'p1', stage_id: 's1', contact_id: 'c1' }];
    tables.stages = [
      { id: 's1', pipeline_id: 'p1', name: 'New' },
      { id: 's9', pipeline_id: 'p2', name: 'Somewhere else' },
    ];
    expect(await moveLead(ORG_ID, 'o1', 'Somewhere else')).toMatchObject({ ok: false, error: expect.stringContaining('not a stage') });
    expect(tables.opportunities[0]).toMatchObject({ stage_id: 's1' });
  });
});
