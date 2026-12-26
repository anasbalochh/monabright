import { describe, expect, it } from 'vitest';
import { changeWith, detailWith, sendFirstWith, timeFrom, type LeadChange } from '../packages/web/server/lead.js';
import { contactProblem } from '../packages/web/server/crm.js';
import { DAYTIME, ORG_ID, carrier, database, type Row } from './support/database.js';

/**
 * When a message goes is the agent's to say.
 *
 * A lead was added and nothing on the page could send their first email or put
 * it at a time: it went whenever the scheduler reached it. Sending it by hand
 * uses the same gate as the scheduler, so consent, STOP, quiet hours and one
 * message going once all still hold.
 */

const NIGHT = new Date('2026-12-16T04:00:00Z'); // 10pm in Chicago

const said = (channel: string): Row => ({
  id: `k-${channel}`, contact_id: 'c1', channel, kind: 'marketing', granted: true, source: 'form', text_shown: 'I agree.', created_at: '2026-12-01T00:00:00Z',
});

const world = (over: Record<string, Row[]> = {}, now = DAYTIME) =>
  database(
    {
      orgs: [{ id: ORG_ID, legal_name: 'Acme Life LLC', brand_tier: 'low_volume_standard', campaign_status: 'none' }],
      contacts: [
        { id: 'c1', first_name: 'Marcus', phone: '+12145550111', email: 'marcus@example.com', timezone: 'America/Chicago', custom: {}, created_at: '2026-12-01T00:00:00Z' },
      ],
      opportunities: [{ id: 'o1', contact_id: 'c1', pipeline_id: 'p1', stage_id: 's0', created_at: '2026-12-01T00:00:00Z' }],
      stages: [{ id: 's0', pipeline_id: 'p1', name: 'New Lead', position: 0 }],
      consents: [said('sms'), said('email')],
      sequences: [
        { id: 'q1', name: 'Welcome', active: true },
        { id: 'q2', name: 'No-Show', active: true },
      ],
      sequence_steps: [
        { sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'email', audience: 'contact', body: 'Hi {{first_name}}, this is Sara.' },
        { sequence_id: 'q1', position: 1, wait_hours: 24, channel: 'email', audience: 'contact', body: 'Hi {{first_name}}, still here to help.' },
        { sequence_id: 'q2', position: 0, wait_hours: 0, channel: 'email', audience: 'contact', body: 'Hi {{first_name}}, we missed you today.' },
      ],
      enrollments: [{ id: 'e1', sequence_id: 'q1', contact_id: 'c1', step_index: 0, status: 'active', next_run_at: '2026-12-18T19:00:00Z' }],
      activities: [], appointments: [], texting_suspensions: [], custom_fields: [],
      ...over,
    },
    () => now,
  );

const press = (w: ReturnType<typeof world>, change: LeadChange, mail = carrier(), now = DAYTIME) =>
  changeWith(w.db, 'o1', change, now, () => mail);
const now0: LeadChange = { do: 'send_now', enrollmentId: 'e1', step: 0 };

describe('send now', () => {
  it('sends the next message at once, and the one after it a full wait later', async () => {
    const w = world();
    const mail = carrier();
    expect(await press(w, now0, mail)).toEqual({ ok: true, sent: 'email' });
    expect(mail.asked).toMatchObject([{ to: 'marcus@example.com' }]);
    expect(w.rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 1, next_run_at: '2026-12-16T19:00:00.000Z' });
    expect((await detailWith(w.db, 'o1'))!.history.map((h) => h.body).join()).toMatch(/you sent the next message yourself/);
  });

  it('sends one message for two presses', async () => {
    const w = world();
    const mail = carrier();
    await press(w, now0, mail);
    expect(await press(w, now0, mail)).toMatchObject({ ok: false, error: expect.stringMatching(/already gone/) });
    expect(mail.asked).toHaveLength(1);
  });

  it('leaves a message the scheduler is already sending', async () => {
    const w = world({ messages: [{ id: 'm1', contact_id: 'c1', idempotency_key: 'e1:0', status: 'sending', channel: 'email', direction: 'out', created_at: DAYTIME.toISOString() }] });
    const mail = carrier();
    expect(await press(w, now0, mail)).toMatchObject({ ok: false, error: expect.stringMatching(/going out right now/) });
    expect(mail.asked).toHaveLength(0);
  });

  it('says why when it may not go, sends nothing, and keeps the follow-up running', async () => {
    const stop = [{ id: 'm', contact_id: 'c1', direction: 'in', body: 'Stop', created_at: '2026-12-10' }];
    for (const [over, why] of [
      [{ consents: [said('sms')] }, /agreed/],
      [{ messages: stop }, /opted out/],
      [{ sequences: [{ id: 'q1', name: 'Welcome', active: true, paused_at: '2026-12-14T00:00:00Z' }] }, /paused/],
    ] as [Record<string, Row[]>, RegExp][]) {
      const w = world(over);
      const mail = carrier();
      expect(await press(w, now0, mail)).toMatchObject({ ok: false, error: expect.stringMatching(why) });
      expect(mail.asked).toHaveLength(0);
      expect(w.rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0, next_run_at: '2026-12-18T19:00:00Z' });
    }
  });

  it('holds a text at night, and says when it goes', async () => {
    const w = world(
      {
        orgs: [{ id: ORG_ID, legal_name: 'Acme Life LLC', brand_tier: 'low_volume_standard', campaign_status: 'approved' }],
        sequence_steps: [{ sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', body: 'Hi {{first_name}}, this is Sara. Reply STOP to opt out.' }],
      },
      NIGHT,
    );
    const sms = carrier();
    expect(await press(w, now0, sms, NIGHT)).toMatchObject({ ok: false, error: expect.stringMatching(/after 8 am/) });
    expect(sms.asked).toHaveLength(0);
    expect(w.rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
  });

  it('is only for a follow-up of theirs', async () => {
    const w = world({ enrollments: [{ id: 'e1', sequence_id: 'q1', contact_id: 'someone', step_index: 0, status: 'active', next_run_at: '2026-12-18T19:00:00Z' }] });
    expect(await press(w, now0)).toMatchObject({ ok: false, error: expect.stringMatching(/not running/) });
  });
});

describe('a time they choose', () => {
  it('moves the next message there and writes it down in the lead’s own time', async () => {
    const w = world();
    expect(await press(w, { do: 'send_at', enrollmentId: 'e1', step: 0, at: '2026-12-17T15:30:00Z' })).toEqual({ ok: true });
    expect(w.rows('enrollments')[0]).toMatchObject({ step_index: 0, next_run_at: '2026-12-17T15:30:00.000Z' });
    expect((await detailWith(w.db, 'o1'))!.history[0]!.body).toMatch(/Next message moved to Dec 17, 2026, 9:30\sAM CST$/);
  });

  it('refuses a time that is gone, unreadable or years away', () => {
    expect(timeFrom('2026-12-15T18:59:00Z', DAYTIME)).toMatch(/already passed/);
    expect(timeFrom('soon', DAYTIME)).toMatch(/Choose the day/);
    expect(timeFrom('2028-01-01T00:00:00Z', DAYTIME)).toMatch(/within the next year/);
    expect(timeFrom('2026-12-15T19:01:00Z', DAYTIME)).toBeInstanceOf(Date);
  });

  it('does not put a text in the middle of their night', async () => {
    const w = world({
      orgs: [{ id: ORG_ID, campaign_status: 'approved' }],
      sequence_steps: [{ sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', body: 'Hi. Reply STOP to opt out.' }],
    });
    expect(await press(w, { do: 'send_at', enrollmentId: 'e1', step: 0, at: NIGHT.toISOString() })).toMatchObject({ ok: false, error: expect.stringMatching(/between 9 pm and 8 am/) });
    expect(w.rows('enrollments')[0]!.next_run_at).toBe('2026-12-18T19:00:00Z');
  });
});

describe('starting a follow-up by hand', () => {
  it('goes now, or at the time picked', async () => {
    const w = world({ enrollments: [] });
    const mail = carrier();
    expect(await press(w, { do: 'start', sequenceId: 'q2', at: 'now' }, mail)).toEqual({ ok: true, sent: 'email' });
    expect(mail.asked).toHaveLength(1);
    expect(await press(w, { do: 'start', sequenceId: 'q1', at: '2026-12-17T15:30:00Z' }, mail)).toEqual({ ok: true });
    expect(mail.asked).toHaveLength(1);
    expect(w.rows('enrollments').find((e) => e.sequence_id === 'q1')).toMatchObject({ next_run_at: '2026-12-17T15:30:00.000Z' });
  });

  it('starts nothing when the time is wrong', async () => {
    const w = world({ enrollments: [] });
    expect(await press(w, { do: 'start', sequenceId: 'q1', at: '2020-01-01T00:00:00Z' })).toMatchObject({ ok: false });
    expect(w.rows('enrollments')).toHaveLength(0);
  });
});

describe('the first message of a lead just added', () => {
  const due = (step = 0, at = DAYTIME.toISOString()) => [{ id: 'e1', sequence_id: 'q1', contact_id: 'c1', step_index: step, status: 'active', next_run_at: at }];

  it('goes at once and is reported', async () => {
    const mail = carrier();
    expect(await sendFirstWith(world({ enrollments: due() }).db, 'o1', DAYTIME, () => mail)).toEqual({ sent: 'email', problem: null });
    expect(mail.asked).toHaveLength(1);
  });

  it('is reported when it could not go, and stays to be tried again', async () => {
    const w = world({ enrollments: due() });
    const went = await sendFirstWith(w.db, 'o1', DAYTIME, () => carrier(new Error('down')));
    expect(went).toMatchObject({ sent: null, problem: expect.stringMatching(/tried again/) });
    expect(w.rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
  });

  it('leaves somebody who was already part way through where they are', async () => {
    const mail = carrier();
    expect(await sendFirstWith(world({ enrollments: due(1) }).db, 'o1', DAYTIME, () => mail)).toBeNull();
    expect(mail.asked).toHaveLength(0);
  });
});

describe('what is typed for a new lead', () => {
  it('has to be a number or an address that can be reached', () => {
    expect(contactProblem('aaa', null)).toMatch(/ten digits/);
    expect(contactProblem(null, 'sam@')).toMatch(/name@example.com/);
    expect(contactProblem('(214) 555-0101', 'sam@example.com')).toBeNull();
    expect(contactProblem(null, null)).toBeNull();
  });
});
