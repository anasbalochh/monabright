import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { runClaimed, type EnrollmentRow } from '../packages/messaging/src/runner.js';
import type { SendResult } from '../packages/shared/src/index.js';

/**
 * The sequence runner.
 *
 * The claim itself is Postgres' job (SKIP LOCKED, verified against the real
 * database). What is tested here is the decision the runner makes about a
 * message that could not go out — which is the whole reason this file exists.
 *
 * The brief's Stage 1 test says the first follow-up must "correctly wait for
 * carrier approval instead of disappearing". A runner that treated a refusal
 * as a completed step would pass a naive smoke test and silently skip the
 * first message of every sequence until the brand was approved.
 */

/** A stand-in for OrgDb that records what the runner did to the enrollment. */
function stubDb(
  steps: { position: number; wait_hours: number; channel: string; body: string; subject?: string }[],
  contact: { phone?: string | null; email?: string | null } = {
    phone: '+15551234567',
    email: 'lead@example.com',
  },
) {
  const updates: Record<string, unknown>[] = [];
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async selectMany() { return steps; },
    async selectOne() { return contact; },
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

const STEPS = [
  { position: 0, wait_hours: 0, channel: 'sms', body: 'Hi, when is a good time?' },
  { position: 1, wait_hours: 24, channel: 'sms', body: 'Still looking?' },
  { position: 2, wait_hours: 48, channel: 'sms', body: 'Last one from me.' },
];

const NOW = new Date('2026-09-11T15:00:00Z');
const sender = (result: SendResult) => async () => result;

const run = (
  db: OrgDb,
  outcome: SendResult,
  rows: EnrollmentRow[] = [enrollment()],
) => runClaimed(db, rows, { provider: {} as never, now: () => NOW, send: sender(outcome) });

describe('a message that cannot go out yet waits', () => {
  it('does not advance the step when the campaign is not approved', async () => {
    const { db, updates } = stubDb(STEPS);
    const result = await run(db, { status: 'refused', reason: 'campaign_not_approved' });

    expect(result.sent).toBe(0);
    expect(result.waiting.campaign_not_approved).toBe(1);
    // The crucial assertion: step_index is untouched, so the SAME message is
    // still owed once the brand is approved.
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty('step_index');
    expect(updates[0]).toHaveProperty('next_run_at');
  });

  it('comes back round rather than being dropped', async () => {
    const { db, updates } = stubDb(STEPS);
    await run(db, { status: 'refused', reason: 'campaign_not_approved' });
    const next = new Date(String(updates[0]!.next_run_at));
    expect(next.getTime()).toBeGreaterThan(NOW.getTime());
    expect(result(next)).toBeLessThanOrEqual(24 * 60); // within a day, not never
  });

  it('waits out quiet hours and a daily cap too', async () => {
    for (const reason of ['quiet_hours', 'daily_cap_reached', 'rate_limited'] as const) {
      const { db, updates } = stubDb(STEPS);
      const r = await run(db, { status: 'refused', reason });
      expect(r.sent).toBe(0);
      expect(r.stopped).toBe(0);
      expect(updates[0]).not.toHaveProperty('step_index');
    }
  });

  it('sends the message once, not twice, when it finally goes out', async () => {
    // The idempotency key is derived from enrollment + step, so a message that
    // waited and then sent cannot also send again.
    const keys: string[] = [];
    const { db } = stubDb(STEPS);
    await runClaimed(db, [enrollment(), enrollment()], {
      provider: {} as never,
      now: () => NOW,
      send: async (_d, msg) => {
        keys.push(msg.idempotencyKey);
        return { status: 'sent', providerId: 'p1' };
      },
    });
    expect(new Set(keys).size).toBe(1);
  });
});

describe('a message that will never be allowed stops', () => {
  it('stops the enrollment when there is no consent', async () => {
    const { db, updates } = stubDb(STEPS);
    const r = await run(db, { status: 'refused', reason: 'no_consent' });
    expect(r.stopped).toBe(1);
    expect(updates[0]).toMatchObject({ status: 'stopped' });
  });

  it('stops the enrollment on an opt-out', async () => {
    const { db, updates } = stubDb(STEPS);
    const r = await run(db, { status: 'refused', reason: 'opted_out' });
    expect(r.stopped).toBe(1);
    expect(updates[0]).toMatchObject({ status: 'stopped' });
    // Retrying an opt-out forever would be its own compliance problem.
    expect(updates[0]).not.toHaveProperty('next_run_at');
  });
});

describe('a message that goes out moves the sequence on', () => {
  it('advances to the next step and schedules it by its wait', async () => {
    const { db, updates } = stubDb(STEPS);
    const r = await run(db, { status: 'sent', providerId: 'p1' });

    expect(r.sent).toBe(1);
    expect(updates[0]).toMatchObject({ step_index: 1 });
    const due = new Date(String(updates[0]!.next_run_at));
    // Step 1 waits 24 hours.
    expect(result(due)).toBeCloseTo(24 * 60, 0);
  });

  it('finishes the enrollment after the last step', async () => {
    const { db, updates } = stubDb(STEPS);
    const r = await run(db, { status: 'sent', providerId: 'p1' }, [enrollment(2)]);
    expect(r.finished).toBe(1);
    expect(updates[0]).toMatchObject({ status: 'done' });
  });

  it('counts a simulated send as sent, so demo mode still advances', async () => {
    const { db } = stubDb(STEPS);
    const r = await run(db, { status: 'simulated', providerId: 'sim_1' });
    expect(r.sent).toBe(1);
  });
});

describe('odd shapes do not stall the queue', () => {
  it('finishes an enrollment whose sequence was shortened underneath it', async () => {
    const { db, updates } = stubDb(STEPS);
    const r = await run(db, { status: 'sent', providerId: 'p1' }, [enrollment(9)]);
    expect(r.finished).toBe(1);
    expect(updates[0]).toMatchObject({ status: 'done' });
  });

  /**
   * Email used to be skipped here — the step advanced and nothing went out,
   * for the life of every sequence. The brief asks for follow-up "by text and
   * email", so these pin the half that was missing.
   */
  it('sends an email step instead of silently skipping it', async () => {
    const withEmail = [
      { position: 0, wait_hours: 0, channel: 'email', subject: 'Following up', body: 'hello' },
      ...STEPS.slice(1),
    ];
    const { db, updates } = stubDb(withEmail);
    const r = await run(db, { status: 'sent', providerId: 'p1' });
    expect(r.sent).toBe(1);
    expect(updates[0]).toMatchObject({ step_index: 1 });
  });

  it('addresses an email step to the email, not the phone', async () => {
    const withEmail = [{ position: 0, wait_hours: 0, channel: 'email', subject: 'Hi', body: 'hello' }];
    const { db } = stubDb(withEmail);
    let seen: Record<string, unknown> | null = null;
    await runClaimed(db, [enrollment()], {
      provider: {} as never,
      now: () => NOW,
      send: async (_deps, msg) => {
        seen = msg as unknown as Record<string, unknown>;
        return { status: 'sent', providerId: 'p1' };
      },
    });
    expect(seen!.to).toBe('lead@example.com');
    expect(seen!.subject).toBe('Hi');
  });

  it('never puts a subject on an SMS', async () => {
    const { db } = stubDb(STEPS);
    let seen: Record<string, unknown> | null = null;
    await runClaimed(db, [enrollment()], {
      provider: {} as never,
      now: () => NOW,
      send: async (_deps, msg) => {
        seen = msg as unknown as Record<string, unknown>;
        return { status: 'sent', providerId: 'p1' };
      },
    });
    expect(seen!.to).toBe('+15551234567');
    expect(seen!.subject).toBeUndefined();
  });

  it('stops an email enrollment for a contact with no email address', async () => {
    // Nothing to refuse and nothing that retrying can fix.
    const withEmail = [{ position: 0, wait_hours: 0, channel: 'email', body: 'hello' }];
    const { db, updates } = stubDb(withEmail, { phone: '+15551234567', email: null });
    const r = await run(db, { status: 'sent', providerId: 'p1' });
    expect(r.stopped).toBe(1);
    expect(updates[0]).toMatchObject({ status: 'stopped' });
  });

  it('stops an enrollment for a contact with no number', async () => {
    const { updates } = stubDb(STEPS);
    const db = {
      orgId: 'o1',
      async selectMany() { return STEPS; },
      async selectOne() { return { phone: null }; },
      async update(_t: string, _i: string, patch: Record<string, unknown>) { updates.push(patch); },
    } as unknown as OrgDb;
    const r = await run(db, { status: 'sent', providerId: 'p1' });
    expect(r.stopped).toBe(1);
  });
});

/** Minutes from NOW. */
function result(d: Date): number {
  return (d.getTime() - NOW.getTime()) / 60_000;
}
