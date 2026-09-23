import { describe, expect, it } from 'vitest';
import { demoPlan } from '../packages/web/server/demo-build.js';
import { catalog } from '../packages/blocks/src/executor.js';
import { Diagnosis } from '../packages/shared/src/index.js';

/**
 * Demo mode's Builder.
 *
 * The README makes a specific promise about this path — that it is not a mock,
 * and that a plan refused in production is refused here too. That promise
 * rots quietly: the demo plan is hand-written, so every capability added to
 * the catalog leaves it one step further behind, and nobody notices because
 * the demo still runs.
 *
 * It had already happened once. The demo was building an SMS follow-up with no
 * carrier registration — a CRM that provisions messages `sendSms` would refuse
 * every one of, shown to a prospect as though it were finished.
 */

const DIAGNOSIS = Diagnosis.parse({
  version: '1',
  business: {
    legalName: 'Hill Financial Services LLC',
    entityType: 'llc',
    addressLine1: '412 Oak Street',
    city: 'Dallas',
    state: 'TX',
    postalCode: '75201',
    contactName: 'Marcus Hill',
    email: 'marcus@example.com',
    phone: '+12145550101',
  },
  practice: { teamSize: 3 },
  leadFlow: { sources: ['Bought leads'], monthlyVolume: 40 },
  recommendation: { headline: 'x', rationale: 'y', expectedOutcome: 'z' },
  requested: {
    pipelines: [{ name: 'New leads', stages: ['New', 'Contacted', 'Placed'] }],
    forms: [{ name: 'Lead capture' }],
    sequences: [{ name: 'Ten day follow-up', channel: 'sms', stepCount: 5 }],
  },
});

const ids = (d: typeof DIAGNOSIS) => demoPlan(d).actions.map((a) => a.actionId);

describe('the demo plan is a real plan', () => {
  it('validates against the catalog and orders by dependency', () => {
    // Same resolve() the live path runs. If the demo plan drifts into
    // something the catalog rejects, this is where it shows up.
    const resolved = catalog.resolve(demoPlan(DIAGNOSIS));
    expect(resolved.ok, 'ok' in resolved ? '' : (resolved as { errors: string[] }).errors.join('; ')).toBe(true);
  });

  it('puts consent before anything that sends', () => {
    const order = 'steps' in catalog.resolve(demoPlan(DIAGNOSIS))
      ? (catalog.resolve(demoPlan(DIAGNOSIS)) as { steps: { action: { id: string } }[] }).steps.map((s) => s.action.id)
      : [];
    expect(order.indexOf('consent.enable')).toBeLessThan(order.indexOf('sequence.create'));
  });
});

describe('what the demo leaves out, and why', () => {
  it('does not plan a carrier registration it could not complete', () => {
    /**
     * A real build includes a2p.register. The demo cannot: it runs on
     * localhost, so there is no publicly reachable Privacy Policy, the action
     * refuses — correctly — and the executor rolls the whole build back.
     *
     * Pinned as a decision rather than left as an absence, because the
     * absence is the kind that gets "fixed" by someone adding the action back
     * and then spending an afternoon on why every demo build fails.
     */
    expect(ids(DIAGNOSIS)).not.toContain('a2p.register');
  });

  it('ends the follow-up where a human has to take over', () => {
    // The build library ends nearly every pattern this way. A demo whose
    // sequence simply stops after the last text shows less than the product.
    const plan = demoPlan(DIAGNOSIS);
    expect(plan.actions.map((a) => a.actionId)).toContain('notify.enable');

    const sequence = plan.actions.find((a) => a.actionId === 'sequence.create');
    const steps = (sequence?.input as { steps: { audience?: string }[] }).steps;
    expect(steps.some((s) => s.audience === 'owner')).toBe(true);
  });

  it('builds nothing that sends when nothing was requested', () => {
    const quiet = Diagnosis.parse({
      ...DIAGNOSIS,
      requested: { ...DIAGNOSIS.requested, sequences: [], forms: [] },
    });
    expect(ids(quiet)).not.toContain('notify.enable');
  });
});
