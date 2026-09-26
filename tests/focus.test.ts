import { describe, expect, it } from 'vitest';
import { focusList, formatValue } from '../packages/web/src/screens/focus.js';
import type { Board, DashboardView, TeamMember } from '../packages/web/src/api.js';

/**
 * "What to focus on" on the overview.
 *
 * It counts and orders; it never guesses. Risks come before warnings, and a
 * dashboard on its first day asks for a reading rather than showing zeros.
 */
const NOW = Date.parse('2026-09-26T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const board: Board = {
  pipeline: 'Lead to policy',
  stages: ['New lead', 'Contacted', 'Issued'],
  leads: [
    { id: '1', name: 'Nora Diaz', contact: 'nora@example.com', stage: 'New lead', sample: false, createdAt: NOW - 3 * DAY, consents: [] },
    { id: '2', name: 'Sam Lee', contact: '555', stage: 'New lead', sample: false, createdAt: NOW - 1 * DAY, consents: [{ channel: 'sms', kind: 'marketing', granted: true, source: 'form', textShown: '', at: NOW }] },
    { id: '3', name: 'Sample Person', contact: '', stage: 'New lead', sample: true, createdAt: NOW - 9 * DAY },
  ],
};

const member = (over: Partial<TeamMember>): TeamMember => ({
  id: 'm',
  name: 'Ana',
  contractLevel: '50',
  overridePoints: null,
  statesLicensed: ['TX'],
  ceDueOn: '2026-08-01',
  ceStatus: 'current',
  chargebackExposureUsd: 0,
  status: 'active',
  ...over,
});

const view = (over: Partial<DashboardView>): DashboardView => ({
  name: 'Your numbers',
  source: 'manual',
  metrics: ['policies_issued'],
  signals: [],
  targets: [],
  snapshotCount: 0,
  ...over,
});

describe('what to focus on', () => {
  it('puts an overdue CE and a target behind pace before everything else', () => {
    const items = focusList(
      view({
        targets: [{ key: 'team_premium', label: 'Team premium', target: 250000, deadline: '2026-12-31' }],
        snapshotCount: 3,
        signals: [{ kind: 'pace', key: 'team_premium', label: 'Team premium', perWeek: 2000, weeksToTarget: 54, weeksToDeadline: 14, onTrack: false }],
      }),
      board,
      [member({ id: 'a', name: 'Ana', ceStatus: 'overdue' }), member({ id: 'b', name: 'Ben', chargebackExposureUsd: 4200 })],
      NOW,
    );
    expect(items[0]!.tone).toBe('risk');
    expect(items[1]!.tone).toBe('risk');
    expect(items.map((i) => i.title)).toContain("Ana's CE is overdue");
    expect(items.map((i) => i.title)).toContain('Team premium is behind pace');
    expect(items.find((i) => i.title.includes('chargeback'))!.detail).toMatch(/Ben/);
  });

  it('counts real leads only: a sample is never "waiting", and consent is by record', () => {
    const items = focusList(null, board, null, NOW);
    expect(items.find((i) => i.title.includes('waited'))!.title).toBe('1 lead has waited over two days');
    expect(items.find((i) => i.title.includes('only be called'))!.title).toBe('1 lead can only be called');
  });

  it('a dashboard on its first day asks for a target and a reading, not zeros', () => {
    const titles = focusList(view({}), { ...board, leads: [] }, null, NOW).map((i) => i.title);
    expect(titles).toEqual(['Set a target', "Record today's numbers"]);
  });

  it('an inactive agent is not somebody to chase about CE', () => {
    const items = focusList(null, null, [member({ ceStatus: 'overdue', status: 'inactive' })], NOW);
    expect(items).toEqual([]);
  });
});

describe('numbers on the overview', () => {
  it('money reads as money, counts as counts', () => {
    expect(formatValue('team_premium', 142000)).toBe('$142k');
    expect(formatValue('premium_written', 8400)).toBe('$8,400');
    expect(formatValue('policies_issued', 1200)).toBe('1,200');
  });
});

describe('dates in the focus list', () => {
  it('a CE date reads as a date', () => {
    const items = focusList(null, null, [
      { id: 'k', name: 'Kevin', contractLevel: '50', overridePoints: null, statesLicensed: ['TX'], ceDueOn: '2026-10-20', ceStatus: 'due_soon', chargebackExposureUsd: 0, status: 'active' },
    ]);
    expect(items[0]!.detail).toBe('Due Oct 20, 2026.');
  });
});
