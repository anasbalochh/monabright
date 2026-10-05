import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { runClaimed, type EnrollmentRow } from '../packages/messaging/src/runner.js';
import { catalog } from '../packages/blocks/src/executor.js';
import type { OwnerAlert, SendResult } from '../packages/shared/src/index.js';

/**
 * The internal text to the owner.
 *
 * The build library ends nearly every pattern with it: the automation does
 * what it can, then it tells the agent to pick up the phone. It is specific
 * about the mechanism too — never a task, always a text, because agents work
 * from their phones and a task list does not get done.
 *
 * What is pinned here is the part that is easy to get subtly wrong: an alert
 * goes to the owner and not the lead, it carries the name of the person it is
 * about, and the owner having alerts switched off must not cost the lead their
 * follow-up.
 */

function stubDb(
  steps: {
    position: number;
    wait_hours: number;
    channel: string;
    audience: string;
    body: string;
  }[],
  contact: { first_name?: string | null; phone?: string | null; email?: string | null } = {
    first_name: 'Marcus',
    phone: '+15551234567',
    email: 'lead@example.com',
  },
) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async selectMany() {
      return steps;
    },
    async selectOne() {
      return contact;
    },
    async update(_table: string, _id: string, patch: Record<string, unknown>) {
      updates.push(patch);
    },
  } as unknown as OrgDb;
  return { db, updates };
}

const enrollment = (stepIndex = 0): EnrollmentRow => ({
  id: 'e1',
  sequence_id: 's1',
  contact_id: 'c1',
  step_index: stepIndex,
  status: 'active',
});

const NOW = new Date('2026-09-23T15:00:00Z');

/** Two messages to the lead, then the nudge — WFB-ARC-005's actual shape. */
const NO_SHOW_RECOVERY = [
  { position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', body: 'Sorry we missed each other.' },
  { position: 1, wait_hours: 48, channel: 'sms', audience: 'contact', body: 'Checking back in.' },
  { position: 2, wait_hours: 72, channel: 'sms', audience: 'owner', body: 'Call {first_name} directly.' },
];

/** Captures what the owner path was handed, without reaching a real gate. */
function recorder(result: SendResult) {
  const alerts: OwnerAlert[] = [];
  return {
    alerts,
    notify: async (_deps: unknown, alert: OwnerAlert) => {
      alerts.push(alert);
      return result;
    },
  };
}

const sent: SendResult = { status: 'simulated', providerId: 'x' };

describe('an owner step goes to the owner, not the lead', () => {
  it('takes the owner path rather than the contact one', async () => {
    const { db } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder(sent);
    let contactSends = 0;

    await runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
      send: async () => {
        contactSends += 1;
        return sent;
      },
    });

    expect(rec.alerts).toHaveLength(1);
    // The assertion that matters: the lead did not receive this step.
    expect(contactSends).toBe(0);
  });

  it('puts the contact name into the alert', async () => {
    // "Call a contact directly" is an alert the agent has to open the CRM to
    // act on, which is the exact habit the internal text exists to avoid.
    const { db } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder(sent);

    await runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
    });

    expect(rec.alerts[0]!.body).toBe('Call Marcus directly.');
  });

  it('names the contact it is about, so the alert can be traced back', () => {
    // contactId is who it is ABOUT, not who receives it.
    const { db } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder(sent);
    return runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
    }).then(() => {
      expect(rec.alerts[0]!.contactId).toBe('c1');
    });
  });

  it('still fires when the lead has no phone number of their own', async () => {
    // The alert goes to the owner. A lead with no number is a reason the agent
    // needs telling, not a reason to say nothing.
    const { db, updates } = stubDb(NO_SHOW_RECOVERY, { first_name: 'Marcus', phone: null, email: null });
    const rec = recorder(sent);

    const result = await runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
    });

    expect(rec.alerts).toHaveLength(1);
    // The contact path stops an enrollment when there is no address. The owner
    // path must not: it finished normally, having sent the nudge.
    expect(result.stopped).toBe(0);
    expect(updates[0]).toHaveProperty('status', 'done');
  });
});

describe('alerts being off does not cost the lead their follow-up', () => {
  it('passes the step over and carries on', async () => {
    const { db, updates } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder({ status: 'refused', reason: 'notifications_off' });

    const result = await runClaimed(db, [enrollment(0)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
      send: async () => sent,
    });

    // Step 0 goes to the lead and is sent; nothing is skipped on this pass.
    expect(result.sent).toBe(1);
    expect(result.skippedSteps).toBe(0);
    expect(updates[0]).toHaveProperty('step_index', 1);
  });

  it('advances past the nudge instead of stopping the enrollment', async () => {
    const { db } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder({ status: 'refused', reason: 'notifications_off' });

    const result = await runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
    });

    expect(result.skippedSteps).toBe(1);
    // Not stopped. The owner's own setting says nothing about whether this
    // lead should keep hearing from them.
    expect(result.stopped).toBe(0);
    expect(result.waiting.notifications_off).toBe(1);
    // It was the last step, so the enrollment finishes rather than waits.
    expect(result.finished).toBe(1);
  });

  it('does not sit and retry a step only a human can release', async () => {
    const { db, updates } = stubDb(NO_SHOW_RECOVERY);
    const rec = recorder({ status: 'refused', reason: 'notifications_off' });

    await runClaimed(db, [enrollment(2)], {
      provider: {} as never,
      now: () => NOW,
      notify: rec.notify as never,
    });

    // A retry would hold the rest of the sequence behind a preference.
    for (const patch of updates) expect(patch).not.toHaveProperty('next_run_at');
  });
});

describe('the sequence action refuses a nudge with nowhere to go', () => {
  const ctx = (settings: unknown) =>
    ({
      orgId: '11111111-1111-4111-8111-111111111111',
      db: {
        async selectOne(table: string) {
          return table === 'notification_settings' ? settings : { brand_tier: 'sole_proprietor' };
        },
        async insert() {
          return { id: 'x' };
        },
        async insertMany(_t: string, rows: unknown[]) {
          return rows.map((_r, i) => ({ id: `s${i}` }));
        },
        // No earlier workflow by this name to retire.
        async selectMany() {
          return [];
        },
      },
    }) as never;

  const withOwnerStep = {
    name: 'No show recovery',
    channel: 'sms' as const,
    steps: [
      { waitHours: 0, body: 'Sorry we missed each other.', audience: 'contact' as const },
      { waitHours: 72, body: 'Call {first_name} directly.', audience: 'owner' as const },
    ],
    expectedContactsPerDay: 20,
  };

  const action = catalog.get('sequence.create')!;

  it('refuses when notification settings do not exist', async () => {
    // requires: ['notify.enable'] only ORDERS the dependency when it is in the
    // plan. It does not put it there, so this is the check that stops a
    // sequence being provisioned with a nudge that could only be refused.
    await expect(
      action.apply(ctx(null), action.input.parse(withOwnerStep)),
    ).rejects.toThrow(/alerts to your phone are not set up/i);
  });

  it('provisions it when they do', async () => {
    const effects = await action.apply(ctx({ id: 'n1' }), action.input.parse(withOwnerStep));
    expect(effects.length).toBeGreaterThan(0);
  });

  it('counts owner alerts against the sending ceiling, even in an email sequence', async () => {
    /**
     * The gap this closes: the ceiling check used to run only when the
     * sequence channel was sms. An owner alert is an ordinary SMS over the
     * same registered number whatever the sequence is built on, so an email
     * sequence carrying nudges would have been measured as zero segments.
     */
    const emailWithNudges = action.input.parse({
      name: 'In force value series',
      channel: 'email',
      steps: [
        { waitHours: 0, body: 'Welcome aboard.', audience: 'contact' },
        // Long enough to be several segments each, at high volume.
        { waitHours: 24, body: 'x'.repeat(1000), audience: 'owner' },
      ],
      expectedContactsPerDay: 2000,
    });

    await expect(action.apply(ctx({ id: 'n1' }), emailWithNudges)).rejects.toThrow(
      /message segments a day/i,
    );
  });
});

describe('the owner reads what was built before approving it', () => {
  it('says plainly that some of it texts them', () => {
    const action = catalog.get('sequence.create')!;
    const line = action.preview(
      action.input.parse({
        name: 'No show recovery',
        channel: 'sms',
        steps: [
          { waitHours: 0, body: 'Sorry we missed each other.', audience: 'contact' },
          { waitHours: 72, body: 'Call {first_name} directly.', audience: 'owner' },
        ],
      }),
    );
    expect(line).toMatch(/1 text to you when someone needs a call/);
  });

  it('names the phone the alerts will go to', () => {
    const action = catalog.get('notify.enable')!;
    const line = action.preview(action.input.parse({ phone: '+15559876543' }));
    expect(line).toContain('+15559876543');
    expect(line).toMatch(/held overnight/);
  });
});
