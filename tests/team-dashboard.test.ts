import { describe, expect, it } from 'vitest';
import { catalog, previewPlan } from '../packages/blocks/src/executor.js';
import { dashboardCreate, teamEnable } from '../packages/blocks/src/actions.js';
import {
  PainArea,
  REMEDIES,
  Requested,
  unaddressedPains,
  type PainPoint,
} from '../packages/shared/src/diagnosis.js';

/**
 * The two Phase 1 capabilities the catalog could name but not build.
 *
 * "A simple way to track who's on the team, what contract level they're at,
 * licensing and CE status, and chargeback risk" and "the back office business
 * dashboard" are both in the brief. Until these actions existed the Coach could
 * diagnose either problem and the Builder had nothing to answer it with — the
 * remedy table promised a build that did not exist.
 *
 * These tests hold the promise shut in both directions: the actions build what
 * they claim, and the remedy table now points at something real.
 */

const ctx = () => {
  const written: { table: string; rows: Record<string, unknown>[] }[] = [];
  let n = 0;
  return {
    written,
    db: {
      async insert(table: string, row: Record<string, unknown>) {
        written.push({ table, rows: [row] });
        return { id: `id-${++n}` };
      },
      async insertMany(table: string, rows: Record<string, unknown>[]) {
        written.push({ table, rows });
        return rows.map(() => ({ id: `id-${++n}` }));
      },
      async selectOne() {
        return null;
      },
      async deleteById() {},
    },
    orgId: '00000000-0000-4000-8000-000000000001',
  };
};

const rowsFor = (written: { table: string; rows: Record<string, unknown>[] }[], table: string) =>
  written.filter((w) => w.table === table).flatMap((w) => w.rows);

describe('the catalog can build what the brief asks for', () => {
  it('offers both actions to the Builder', () => {
    expect(catalog.all().map((a) => a.id)).toEqual(
      expect.arrayContaining(['team.enable', 'dashboard.create']),
    );
  });

  it('every remedy names an action the catalog actually has', () => {
    // The check that would have caught the gap: a promise in REMEDIES with no
    // build behind it. Exercised through a request that satisfies each area.
    const satisfying: Record<string, unknown> = {
      lead_followup: { sequences: [{ name: 'S', channel: 'sms', stepCount: 3 }] },
      lead_capture: { forms: [{ name: 'F' }] },
      organisation: { pipelines: [{ name: 'P', stages: ['A', 'B'] }] },
      consent_compliance: { forms: [{ name: 'F' }] },
      visibility: { dashboards: ['Where I stand'] },
      team_tracking: { trackTeam: true },
      recruit_followup: { sequences: [{ name: 'New recruit check-in', channel: 'sms', stepCount: 4 }] },
      client_retention: { sequences: [{ name: 'First-year client check-in', channel: 'email', stepCount: 3 }] },
      client_data: { customFields: [{ key: 'k', label: 'L', kind: 'text' }] },
    };
    for (const area of PainArea.options) {
      const requested = Requested.parse(satisfying[area]);
      expect(REMEDIES[area].needs(requested), `${area} is not satisfiable`).toBe(true);
    }
  });
});

describe('team.enable — the four facts a team leader is paid to know', () => {
  it('previews as something the owner can approve without jargon', () => {
    expect(teamEnable.preview({ members: [] })).toMatch(/contract level, licensing, CE status/i);
  });

  it('records contract level, licensing, CE date and chargeback exposure', async () => {
    const c = ctx();
    await teamEnable.apply(c as never, {
      members: [
        {
          name: 'Marcus Hill',
          contractLevel: '70',
          overridePoints: 15,
          statesLicensed: ['TX', 'OK'],
          ceDueOn: '2026-11-30',
          chargebackExposureUsd: 4200,
          status: 'active',
        },
      ],
    });

    const [row] = rowsFor(c.written, 'team_members');
    expect(row).toMatchObject({
      name: 'Marcus Hill',
      contract_level: '70',
      override_points: 15,
      states_licensed: ['TX', 'OK'],
      ce_due_on: '2026-11-30',
      chargeback_exposure_usd: 4200,
    });
  });

  it('never writes ce_status, because a status typed by hand goes stale', async () => {
    // The database trigger computes it from ce_due_on. Writing it here would
    // let today's answer survive into next month.
    const c = ctx();
    await teamEnable.apply(c as never, {
      members: [{ name: 'Ada', statesLicensed: [], status: 'active' }],
    });
    expect(rowsFor(c.written, 'team_members')[0]).not.toHaveProperty('ce_status');
  });

  it('keeps "not worked out" distinct from zero', async () => {
    const c = ctx();
    await teamEnable.apply(c as never, {
      members: [{ name: 'Unknown level', statesLicensed: [], status: 'active' }],
    });
    const [row] = rowsFor(c.written, 'team_members');
    // No contract level given is null, not 0 — 0 would be a claim about pay.
    expect(row!.contract_level).toBeNull();
    expect(row!.override_points).toBeNull();
    // Exposure is genuinely zero until something says otherwise.
    expect(row!.chargeback_exposure_usd).toBe(0);
  });

  it('sets up the roster even when the owner could not recall their people', async () => {
    const c = ctx();
    const effects = await teamEnable.apply(c as never, { members: [] });
    expect(effects).toEqual([]);
    expect(teamEnable.preview({ members: [] })).toMatch(/ready for you to add your people/i);
  });
});

describe('dashboard.create — the hardest and most valuable piece', () => {
  it('writes the dashboard, a source to fill it, and the owner’s targets', async () => {
    const c = ctx();
    const effects = await dashboardCreate.apply(c as never, {
      name: 'Where I stand',
      source: 'manual',
      metrics: ['cases_written', 'persistency'],
      targets: [{ key: 'cases', label: 'Cases this year', target: 150, deadline: '2026-12-31' }],
    });

    expect(c.written.map((w) => w.table)).toEqual(['dashboards', 'data_sources', 'targets']);
    expect(effects.map((e) => e.entity)).toEqual(['dashboards', 'data_sources', 'targets']);
    expect(rowsFor(c.written, 'dashboards')[0]).toMatchObject({
      name: 'Where I stand',
      source: 'manual',
      metrics: ['cases_written', 'persistency'],
    });
  });

  it('starts the source disconnected, because nothing is connected yet', async () => {
    const c = ctx();
    await dashboardCreate.apply(c as never, {
      name: 'Where I stand',
      source: 'manual',
      metrics: ['cases_written'],
      targets: [],
    });
    expect(rowsFor(c.written, 'data_sources')[0]).toMatchObject({ status: 'disconnected' });
  });

  it('never records a target as coming from the IMO', async () => {
    // We have read nothing from an IMO. A target the owner stated is the only
    // kind this product has, and origin says so.
    const c = ctx();
    await dashboardCreate.apply(c as never, {
      name: 'D',
      source: 'manual',
      metrics: ['cases_written'],
      targets: [{ key: 'cases', label: 'Cases', target: 150 }],
    });
    expect(rowsFor(c.written, 'targets')[0]).toMatchObject({ origin: 'agent' });
  });

  it('says out loud when it has no targets to measure against', () => {
    expect(
      dashboardCreate.preview({
        name: 'Where I stand',
        source: 'manual',
        metrics: ['cases_written'],
        targets: [],
      }),
    ).toMatch(/no targets yet/i);
  });

  it('refuses a dashboard that tracks nothing', () => {
    expect(
      dashboardCreate.input.safeParse({ name: 'Empty', metrics: [], targets: [] }).success,
    ).toBe(false);
  });
});

describe('a team leader’s plan validates end to end', () => {
  it('previews every line the owner will approve', () => {
    const plan = {
      actions: [
        { actionId: 'team.enable', input: { members: [{ name: 'Marcus Hill', statesLicensed: ['TX'] }] } },
        {
          actionId: 'dashboard.create',
          input: {
            name: 'Where I stand',
            metrics: ['cases_written', 'team_active'],
            targets: [{ key: 'cases', label: 'Cases this year', target: 150 }],
          },
        },
      ],
    };
    const check = previewPlan(plan);
    expect(check.ok, check.errors?.join('; ')).toBe(true);
    expect(check.lines).toHaveLength(2);
    expect(check.lines![0]).toMatch(/contract level, licensing, CE status and chargeback/i);
    expect(check.lines![1]).toMatch(/2 signals against 1 of your own targets/i);
  });

  it('answers the two problems it was built for', () => {
    const pains: PainPoint[] = [
      { area: 'team_tracking', evidence: 'I could not tell you whose CE is due', ownerSeverity: 4 },
      { area: 'visibility', evidence: 'I have no idea if I am behind', ownerSeverity: 4 },
    ];
    const requested = Requested.parse({ trackTeam: true, dashboards: ['Where I stand'] });
    expect(unaddressedPains(pains, requested)).toEqual([]);

    // And still catches a build that answers neither.
    const wrong = Requested.parse({ pipelines: [{ name: 'P', stages: ['A', 'B'] }] });
    expect(unaddressedPains(pains, wrong)).toHaveLength(2);
  });
});
