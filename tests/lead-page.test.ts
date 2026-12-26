import { describe, expect, it } from 'vitest';
import { changeWith, detailWith, outcomeOf, readable } from '../packages/web/server/lead.js';
import { DAYTIME, ORG_ID, database, type Row } from './support/database.js';

/**
 * A lead, opened.
 *
 * Clicking a lead opened nothing, so an agent could not see what had been
 * sent, whether it arrived, or why a follow-up was waiting. What the page says
 * has to match what the send gate does: these run against the same consent,
 * STOP and channel rules.
 */

const said = (channel: string, granted = true, at = '2026-12-01T00:00:00Z', kind = 'marketing'): Row => ({
  id: `k-${channel}-${at}-${kind}`, contact_id: 'c1', channel, kind, granted, source: 'form', text_shown: 'I agree.', created_at: at,
});

const world = (over: Record<string, Row[]> = {}) =>
  database(
    {
      orgs: [{ id: ORG_ID, campaign_status: 'pending' }],
      contacts: [
        { id: 'c1', first_name: 'Marcus', last_name: 'Hill', phone: '+12145550111', email: 'marcus@example.com', timezone: 'America/Chicago', source: 'form', custom: {}, created_at: '2026-12-01T00:00:00Z' },
        { id: 'c2', first_name: 'Dana', last_name: 'Cole', phone: '(214) 555-0122', email: null, timezone: 'America/Chicago', custom: {}, created_at: '2026-12-01T00:00:00Z' },
      ],
      stages: [{ id: 's0', pipeline_id: 'p1', name: 'New Lead', position: 0 }],
      opportunities: [{ id: 'o1', contact_id: 'c1', pipeline_id: 'p1', stage_id: 's0', created_at: '2026-12-01T00:00:00Z' }],
      consents: [said('sms'), said('email')],
      sequences: [
        { id: 'q1', name: 'New Lead Follow-Up', active: true },
        { id: 'q2', name: 'No-Show', active: true },
        { id: 'q0', name: 'Old one', active: false },
      ],
      sequence_steps: [
        { sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', body: 'Hi {{first_name}}, this is Sara. Reply STOP to opt out.' },
        { sequence_id: 'q1', position: 1, wait_hours: 24, channel: 'sms', audience: 'contact', body: 'Hi {{first_name}}, still here to help. Reply STOP to opt out.' },
        { sequence_id: 'q1', position: 2, wait_hours: 24, channel: 'sms', audience: 'owner', body: 'Call {first_name}' },
      ],
      enrollments: [{ id: 'e1', sequence_id: 'q1', contact_id: 'c1', step_index: 1, status: 'active', next_run_at: '2026-12-16T19:00:00Z' }],
      activities: [],
      appointments: [],
      texting_suspensions: [],
      custom_fields: [{ key: 'recruit_date', label: 'Recruit Date', kind: 'date' }],
      ...over,
    },
    () => DAYTIME,
  );

describe('what the page shows', () => {
  it('gathers one person: stage, follow-up, next message, and what they agreed to', async () => {
    const { db } = world();
    const lead = (await detailWith(db, 'o1'))!;
    expect(lead).toMatchObject({ name: 'Marcus Hill', stage: 'New Lead', optedOut: false, agreed: { sms: true, email: true } });
    expect(lead.followUps).toHaveLength(1);
    expect(lead.followUps[0]).toMatchObject({ name: 'New Lead Follow-Up', status: 'running', done: 1, of: 3, held: null });
    // Not approved yet, so it goes by email, without the text's own STOP line.
    expect(lead.followUps[0]!.next).toMatchObject({ to: 'them', channel: 'email', body: 'Hi Marcus, still here to help.' });
    expect(lead.startable).toEqual([{ id: 'q2', name: 'No-Show' }]);
  });

  it('opens somebody who is on file but not on the pipeline', async () => {
    const { db } = world();
    expect(await detailWith(db, 'contact:c2')).toMatchObject({ name: 'Dana Cole', stage: null });
    expect(await detailWith(db, 'contact:nobody')).toBeNull();
    expect(await detailWith(db, 'nothing')).toBeNull();
  });

  const held = async (over: Record<string, Row[]>) => (await detailWith(world(over).db, 'o1'))!.followUps[0]!.held;
  const person = (patch: Row) => [{ id: 'c1', first_name: 'Marcus', phone: '+12145550111', email: 'marcus@example.com', timezone: 'America/Chicago', created_at: '2026-12-01', ...patch }];

  it('says why the next message is waiting, and tells the reasons apart', async () => {
    expect(await held({ consents: [said('sms')] })).toMatch(/agreed to texts only/);
    expect(await held({ consents: [] })).toMatch(/not agreed to texts or email/);
    expect(await held({ messages: [{ id: 'm', contact_id: 'c1', direction: 'in', body: 'Stop', created_at: '2026-12-10' }] })).toMatch(/opted out/);
    expect(await held({ contacts: person({ email: null }) })).toMatch(/Add a working email address/);
    expect(await held({ contacts: person({ phone: null, email: null }) })).toMatch(/no mobile number or working email/);
    expect(await held({ texting_suspensions: [{ id: 's', active: true, reason: 'x' }] })).toMatch(/paused by Monabright AI/);
  });

  it('says nothing is in the way of a text once texting is approved', async () => {
    const { db } = world({ orgs: [{ id: ORG_ID, campaign_status: 'approved' }] });
    const f = (await detailWith(db, 'o1'))!.followUps[0]!;
    expect(f.held).toBeNull();
    expect(f.next).toMatchObject({ channel: 'sms', body: expect.stringContaining('STOP') });
  });

  it('reads the latest answer, not any yes', async () => {
    const { db } = world({ consents: [said('email'), said('email', false, '2026-12-05T00:00:00Z')] });
    expect((await detailWith(db, 'o1'))!.agreed).toEqual({ sms: false, email: false });
  });
});

describe('what became of a message', () => {
  const row = (patch: Row) => ({ id: 'm', created_at: '2026-12-10T00:00:00Z', direction: 'out', channel: 'sms', audience: 'contact', body: 'Hi', status: 'sent', refused_reason: null, delivery_status: null, ...patch }) as never;

  it('is said in plain words, and a sent text is not called delivered', () => {
    expect(outcomeOf(row({}))).toEqual({ status: 'Sent', tone: 'good' });
    expect(outcomeOf(row({ delivery_status: 'delivered' })).status).toBe('Delivered');
    expect(outcomeOf(row({ delivery_status: 'undelivered' }))).toMatchObject({ tone: 'bad' });
    expect(outcomeOf(row({ status: 'simulated' })).status).toMatch(/nothing was really sent/);
    expect(outcomeOf(row({ status: 'refused', refused_reason: 'bad_address', channel: 'email' })).status).toBe('Not sent: that email address does not work');
  });

  it('leaves out a held text whose words then went, and keeps one that never did', () => {
    const held = row({ id: 'm1', status: 'refused', refused_reason: 'campaign_not_approved', body: 'Hi Marcus. Reply STOP to opt out.' });
    const went = row({ id: 'm2', channel: 'email', body: 'Hi Marcus.' });
    expect(readable([went, held]).map((m) => m.id)).toEqual(['m2']);
    expect(readable([held]).map((m) => m.id)).toEqual(['m1']);
  });
});

describe('changing a lead', () => {
  it('corrects their details, keeps the old number on record, and leaves the rest alone', async () => {
    const { db, rows } = world();
    expect(await changeWith(db, 'o1', { do: 'edit', phone: '(214) 555-0199', custom: { recruit_date: '2026-10-01', nonsense: 'x' } })).toEqual({ ok: true });
    expect(rows('contacts')[0]).toMatchObject({ first_name: 'Marcus', phone: '(214) 555-0199', email: 'marcus@example.com', custom: { recruit_date: '2026-10-01' } });
    expect(rows('activities')[0]).toMatchObject({ kind: 'details_changed', meta: { from: { phone: '+12145550111' } } });
  });

  it("refuses a bad number, a bad email, no name, and another person's number", async () => {
    const { db, rows } = world();
    const before = JSON.stringify(rows('contacts'));
    for (const change of [{ phone: '12' }, { email: 'nope' }, { firstName: ' ' }, { phone: '214-555-0122' }]) {
      expect(await changeWith(db, 'o1', { do: 'edit', ...change })).toMatchObject({ ok: false });
    }
    expect(JSON.stringify(rows('contacts'))).toBe(before);
  });

  it('keeps a note', async () => {
    const { db, rows } = world();
    await changeWith(db, 'o1', { do: 'note', body: ' Wants a call after 5. ' });
    expect(rows('activities')).toMatchObject([{ contact_id: 'c1', kind: 'note', body: 'Wants a call after 5.' }]);
    expect(await changeWith(db, 'o1', { do: 'note', body: '  ' })).toMatchObject({ ok: false });
  });

  it('stops a follow-up when they answered by email, which the system cannot see', async () => {
    const { db, rows } = world();
    expect(await changeWith(db, 'o1', { do: 'stop', enrollmentId: 'e1', replied: true })).toEqual({ ok: true });
    expect(rows('enrollments')[0]).toMatchObject({ status: 'stopped', step_index: 1 });
    expect(rows('activities')[0]!.body).toMatch(/They replied/);
  });

  it("will not stop another person's follow-up", async () => {
    const { db, rows } = world();
    expect(await changeWith(db, 'contact:c2', { do: 'stop', enrollmentId: 'e1' })).toMatchObject({ ok: false });
    expect(rows('enrollments')[0]!.status).toBe('active');
  });

  it('carries a stopped follow-up on from where it was, and never before its time', async () => {
    const { db, rows } = world({ enrollments: [{ id: 'e1', sequence_id: 'q1', contact_id: 'c1', step_index: 1, status: 'stopped', next_run_at: '2026-12-16T19:00:00Z' }] });
    expect(await changeWith(db, 'o1', { do: 'start', sequenceId: 'q1' }, DAYTIME)).toEqual({ ok: true });
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 1, next_run_at: '2026-12-16T19:00:00.000Z' });
  });

  it('starts one they were never in, but not a replaced one, a running one, or without consent', async () => {
    const { db, rows } = world();
    expect(await changeWith(db, 'o1', { do: 'start', sequenceId: 'q2' }, DAYTIME)).toEqual({ ok: true });
    expect(rows('enrollments')).toHaveLength(2);
    expect(await changeWith(db, 'o1', { do: 'start', sequenceId: 'q0' })).toMatchObject({ ok: false });
    expect(await changeWith(db, 'o1', { do: 'start', sequenceId: 'q1' })).toMatchObject({ ok: false });
    expect(await changeWith(db, 'contact:c2', { do: 'start', sequenceId: 'q1' })).toMatchObject({ ok: false, error: expect.stringMatching(/agreed/) });
    expect(rows('enrollments')).toHaveLength(2);
  });
});

describe('consent recorded by the agent', () => {
  it('adds rows saying who said so, and never edits the old ones', async () => {
    const { db, rows } = world({ consents: [] });
    expect(await changeWith(db, 'o1', { do: 'consent', channel: 'email', granted: true })).toEqual({ ok: true });
    expect(rows('consents')).toMatchObject([
      { channel: 'email', kind: 'marketing', granted: true, source: 'manual:owner_attested' },
      { channel: 'email', kind: 'transactional', granted: true },
    ]);
  });

  it("cannot undo the person's own STOP", async () => {
    const { db, rows } = world({ consents: [], messages: [{ id: 'm', contact_id: 'c1', direction: 'in', body: 'STOP', created_at: '2026-12-10' }] });
    expect(await changeWith(db, 'o1', { do: 'consent', channel: 'sms', granted: true })).toMatchObject({ ok: false });
    expect(await changeWith(db, 'o1', { do: 'start', sequenceId: 'q2' })).toMatchObject({ ok: false });
    expect(rows('consents')).toHaveLength(0);
  });

  it('stops their follow-ups once they agree to nothing, and not before', async () => {
    const { db, rows } = world();
    await changeWith(db, 'o1', { do: 'consent', channel: 'sms', granted: false });
    expect(rows('enrollments')[0]!.status).toBe('active');
    await changeWith(db, 'o1', { do: 'consent', channel: 'email', granted: false });
    expect(rows('enrollments')[0]!.status).toBe('stopped');
  });

  it('restarts by itself a follow-up that stopped only for want of consent', async () => {
    const stopped = () => ({ id: 'e1', sequence_id: 'q1', contact_id: 'c1', step_index: 0, status: 'stopped', next_run_at: '2026-12-01T00:00:00Z' });
    const refused = (reason: string) => [{ id: 'm', contact_id: 'c1', direction: 'out', channel: 'sms', audience: 'contact', body: 'Hi', status: 'refused', refused_reason: reason, created_at: '2026-12-02' }];
    const a = world({ consents: [], enrollments: [stopped()], messages: refused('no_consent') });
    await changeWith(a.db, 'o1', { do: 'consent', channel: 'email', granted: true }, DAYTIME);
    expect(a.rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0, next_run_at: DAYTIME.toISOString() });

    const b = world({ consents: [], enrollments: [stopped()], messages: refused('bad_address') });
    await changeWith(b.db, 'o1', { do: 'consent', channel: 'email', granted: true }, DAYTIME);
    expect(b.rows('enrollments')[0]!.status).toBe('stopped');
  });
});
