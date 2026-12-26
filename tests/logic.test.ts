import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { z } from 'zod';
import { createSession } from '../packages/web/server/sessions.js';
import {
  Catalog,
  computeSignals,
  fitsDailyCeiling,
  rank,
  segmentCount,
  type BuildAction,
  type Snapshot,
  type Target,
} from '../packages/shared/src/index.js';

/**
 * These cover the logic that must be right without a database or a model:
 * the sending caps, the dependency ordering, and the judgment layer's maths.
 */

describe('A2P sending limits', () => {
  it('counts SMS segments the way carriers bill them', () => {
    expect(segmentCount('short')).toBe(1);
    expect(segmentCount('a'.repeat(160))).toBe(1);
    expect(segmentCount('a'.repeat(161))).toBe(2);
    // One emoji forces UCS-2, which drops the limit to 70.
    expect(segmentCount('a'.repeat(71) + '👍')).toBeGreaterThan(1);
  });

  it('treats an emoji as switching the whole message to UCS-2', () => {
    // 100 plain characters is one GSM-7 segment. Add a single emoji and the
    // whole message becomes UCS-2: 102 UTF-16 units against a 70 limit, so
    // it bills as two. One character doubles the cost of every send.
    expect(segmentCount('a'.repeat(100))).toBe(1);
    expect(segmentCount('a'.repeat(100) + '👍')).toBe(2);
  });

  it('refuses a sequence a sole proprietor could not legally send', () => {
    // A team leader with 500 leads a day on a 5-step sequence: 5,000
    // segments against a 3,000 ceiling. This is the case that would have
    // shipped as a system quietly failing to send.
    const steps = Array.from({ length: 5 }, () => 'a'.repeat(300));
    const fit = fitsDailyCeiling('sole_proprietor', 500, steps);
    expect(fit.ok).toBe(false);
    expect(fit.ceiling).toBe(3000);
    expect(fit.projected).toBe(5000);
  });

  it('allows the same sequence for a standard brand', () => {
    const steps = Array.from({ length: 5 }, () => 'a'.repeat(300));
    expect(fitsDailyCeiling('standard', 500, steps).ok).toBe(true);
  });

  it('allows a right-sized sequence for the same sender', () => {
    const shortSteps = Array.from({ length: 3 }, () => 'Quick follow up, are you still looking?');
    expect(fitsDailyCeiling('sole_proprietor', 50, shortSteps).ok).toBe(true);
  });

  it('lets nothing through for an unregistered brand', () => {
    expect(fitsDailyCeiling('unregistered', 1, ['hi']).ok).toBe(false);
  });
});

describe('build plan ordering', () => {
  const make = (id: string, requires?: string[]): BuildAction => ({
    id,
    description: id,
    input: z.object({}),
    preview: () => id,
    requires,
    apply: async () => [],
  });

  const catalog = new Catalog()
    .register(make('form.create', ['consent.enable']))
    .register(make('consent.enable'))
    .register(make('pipeline.create'));

  it('puts dependencies first even when the model lists them last', () => {
    const resolved = catalog.resolve({
      actions: [
        { actionId: 'form.create', input: {} },
        { actionId: 'consent.enable', input: {} },
      ],
    });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(resolved.steps.map((s) => s.action.id)).toEqual(['consent.enable', 'form.create']);
  });

  it('rejects an action outside the catalog instead of guessing', () => {
    const resolved = catalog.resolve({ actions: [{ actionId: 'database.drop', input: {} }] });
    expect(resolved.ok).toBe(false);
    if (resolved.ok) return;
    expect(resolved.errors[0]).toContain('unknown action');
  });

  it('rejects an action whose arguments do not validate', () => {
    const strict = new Catalog().register({
      id: 'x',
      description: 'x',
      input: z.object({ n: z.number() }),
      preview: () => 'x',
      apply: async () => [],
    });
    expect(strict.resolve({ actions: [{ actionId: 'x', input: { n: 'no' } }] }).ok).toBe(false);
  });
});

describe('judgment layer', () => {
  const day = (n: number) => new Date(Date.UTC(2026, 8, n));

  const snapshots: Snapshot[] = [
    { takenAt: day(1), metrics: { points: 1000, premiumsDue: 7000 } },
    { takenAt: day(8), metrics: { points: 1080, premiumsDue: 7200 } },
    { takenAt: day(15), metrics: { points: 1160, premiumsDue: 7560 } },
    { takenAt: day(22), metrics: { points: 1240, premiumsDue: 8400 } },
  ];

  const targets: Target[] = [
    { key: 'points', label: 'Next contract level', target: 1500, deadline: day(64), origin: 'imo' },
  ];

  it('reports the gap to the target', () => {
    const standing = computeSignals(snapshots, targets).find((s) => s.kind === 'standing');
    expect(standing).toMatchObject({ current: 1240, target: 1500, gap: 260 });
  });

  it('projects pace against the deadline', () => {
    const pace = computeSignals(snapshots, targets).find((s) => s.kind === 'pace');
    expect(pace).toBeDefined();
    if (pace?.kind !== 'pace') return;
    expect(pace.perWeek).toBeCloseTo(80, 0);
    expect(pace.onTrack).toBe(true);
  });

  it('says not on track when the pace misses the window', () => {
    const tight: Target[] = [{ ...targets[0], deadline: day(23) }];
    const pace = computeSignals(snapshots, tight).find((s) => s.kind === 'pace');
    if (pace?.kind !== 'pace') throw new Error('expected a pace signal');
    expect(pace.onTrack).toBe(false);
  });

  it('accepts a deadline as the date string the database returns', () => {
    // A target row's deadline column comes back as "YYYY-MM-DD". Passed through
    // as-is it threw "t.deadline.getTime is not a function" and the whole
    // dashboard showed that error instead of the numbers.
    const fromDb = [{ ...targets[0], deadline: day(23).toISOString().slice(0, 10) }] as unknown as Target[];
    const pace = computeSignals(snapshots, fromDb).find((s) => s.kind === 'pace');
    if (pace?.kind !== 'pace') throw new Error('expected a pace signal');
    expect(pace.weeksToDeadline).not.toBeNull();
    expect(pace.onTrack).toBe(false);
  });

  it('reports what changed since the last reading', () => {
    const change = computeSignals(snapshots, targets).find(
      (s) => s.kind === 'change' && s.key === 'premiumsDue',
    );
    expect(change).toMatchObject({ from: 7560, to: 8400, delta: 840 });
  });

  it('puts risk above progress when ranking', () => {
    const ranked = rank(
      [
        { kind: 'standing', key: 'points', label: 'Points', current: 1240, target: 1500, gap: 260, pct: 0.83 },
        { kind: 'risk', key: 'chargeback', label: 'Chargeback exposure', detail: '4 policies', amount: 3120 },
      ],
      snapshots,
    );
    expect(ranked[0].signal.kind).toBe('risk');
  });

  it('cites the snapshots an insight came from', () => {
    const ranked = rank(computeSignals(snapshots, targets), snapshots);
    expect(ranked[0].sources[0]).toEqual(day(22));
  });

  it('needs two readings before it claims anything changed', () => {
    expect(computeSignals([snapshots[3]], targets).some((s) => s.kind === 'change')).toBe(false);
  });

});

describe('the spend cap has to span conversations', () => {
  /**
   * The bug this pins, found by reading the real table rather than the code:
   * 35 distinct orgs, 209 calls, and the most any single org had ever reached
   * was $1.63 against a $2 cap. It had never fired once.
   *
   * Every anonymous Coach session mints `orgId: randomUUID()`, so a per-org
   * daily total is really a per-conversation total — it starts at zero every
   * time somebody says hello, and the deployment's spend is unbounded.
   */
  it('gives every new session a fresh org, which is why a per-org cap cannot hold', () => {
    const a = createSession('demo', 'text');
    const b = createSession('demo', 'text');
    expect(a.orgId).not.toBe(b.orgId);
  });

  it('reads the deployment ceiling from DAILY_USD_CAP, not the per-org one', () => {
    // A guard on the wiring: if this variable stops being read, the only
    // ceiling left is the one that was proved not to work.
    // A path relative to the repo root, because import.meta is not available
    // under the CommonJS target this file typechecks against.
    const run = readFileSync('packages/agents/src/run.ts', 'utf8');
    expect(run).toContain('DAILY_USD_CAP');
    expect(run).toContain('spend_since_all');
    // And it must be checked before the agent_runs row is opened, not after.
    expect(run.indexOf('spend_since_all')).toBeLessThan(run.indexOf("insert('agent_runs'"));
  });
});

describe('pace needs time between readings', () => {
  it('two readings minutes apart say what changed, not how fast', async () => {
    const { computeSignals } = await import('../packages/shared/src/insight.js');
    const t = new Date('2026-09-26T09:30:00Z');
    const signals = computeSignals(
      [
        { takenAt: t, metrics: { team_premium: 142000 } },
        { takenAt: new Date(t.getTime() + 5 * 60 * 1000), metrics: { team_premium: 151500 } },
      ],
      [{ key: 'team_premium', label: 'Team premium', target: 250000, origin: 'agent' }],
    );
    expect(signals.some((s) => s.kind === 'pace')).toBe(false);
    expect(signals.find((s) => s.kind === 'change')).toMatchObject({ delta: 9500 });
  });
});
