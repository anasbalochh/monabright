import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { recordInbound } from '../packages/messaging/src/inbound.js';
import { sweepAppointmentsWith } from '../packages/messaging/src/appointment-sweep.js';
import { NotSentError } from '../packages/messaging/src/not-sent.js';
import { ResendEmail } from '../packages/messaging/src/providers/resend.js';
import { TwilioError, TwilioProvider } from '../packages/messaging/src/providers/twilio.js';
import { runClaimed, type EnrollmentRow } from '../packages/messaging/src/runner.js';
import { optedOutContacts } from '../packages/messaging/src/send.js';
import { sweepWith } from '../packages/messaging/src/triggers.js';
import type { ConsentRecord } from '../packages/web/src/api.js';
import { grantedChannels } from '../packages/web/src/consent.js';
import type { MessageProvider, OutboundMessage } from '../packages/shared/src/index.js';
import { carrier, database, DAYTIME, ORG_ID, type Row } from './support/database.js';

/**
 * What happens to a follow-up when a message does not go, and when the same
 * follow-up comes round again.
 *
 * Both were broken and neither was visible. A text the carrier refused was
 * left at "sending" with its key taken, so the follow-up met its own key every
 * five minutes for ever. A weekly send restarted a finished enrollment, met
 * last week's key, and stopped the same way: in production "Training night"
 * went once, in September, and never again.
 *
 * The database here enforces the rules the real one does (the unique indexes,
 * and the check that a text has at least one segment), because a fake without
 * them is how a STOP that could never be saved passed every test.
 */

const twilio = (status: number, code: number | null, message = 'no') => new TwilioError('send', status, code, message);

const STEPS = [
  { id: 's0', sequence_id: 'seq1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', subject: null, body: 'Hi {first_name}, training is tonight.' },
];
const TWO_STEPS = [...STEPS, { ...STEPS[0]!, id: 's1', position: 1, wait_hours: 24, body: 'See you there.' }];

const enrolled = (extra: Row = {}): Row => ({
  id: 'e1',
  sequence_id: 'seq1',
  contact_id: 'c1',
  step_index: 0,
  status: 'active',
  run: 1,
  next_run_at: DAYTIME.toISOString(),
  ...extra,
});

const tick = (db: OrgDb, rows: Row[], provider: MessageProvider, at: Date) =>
  runClaimed(db, rows.filter((r) => r.status === 'active').map((r) => ({ ...r })) as unknown as EnrollmentRow[], { provider, now: () => at });

const later = (minutes: number) => new Date(DAYTIME.getTime() + minutes * 60_000);

afterEach(() => vi.restoreAllMocks());
const quiet = () => vi.spyOn(console, 'error').mockImplementation(() => {});

describe('a text the carrier refuses', () => {
  it('is asked for again when the refusal was for now, and then goes', async () => {
    quiet();
    let at = DAYTIME;
    const { db, rows } = database({ sequence_steps: TWO_STEPS, enrollments: [enrolled()] }, () => at);
    const p = carrier(twilio(429, 20429, 'Too many requests'));

    const first = await tick(db, rows('enrollments'), p, at);
    expect(first.waiting.send_failed).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
    expect(rows('messages')[0]).toMatchObject({ status: 'refused', refused_reason: 'send_failed', idempotency_key: null });
    expect(String(rows('messages')[0]!.delivery_error)).toContain('Too many requests');

    at = later(61);
    const second = await tick(db, rows('enrollments'), p, at);
    expect(second.sent).toBe(1);
    expect(p.asked).toHaveLength(2);
    expect(rows('enrollments')[0]).toMatchObject({ step_index: 1 });
  });

  it('ends the follow-up when the number cannot receive texts', async () => {
    quiet();
    const { db, rows } = database({ sequence_steps: TWO_STEPS, enrollments: [enrolled()] }, () => DAYTIME);
    const r = await tick(db, rows('enrollments'), carrier(twilio(400, 21614)), DAYTIME);
    expect(r.stopped).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'stopped' });
    expect(rows('messages')[0]).toMatchObject({ status: 'refused', refused_reason: 'bad_address' });
  });

  it('is recorded as a STOP when the carrier says they opted out, so email stops too', async () => {
    quiet();
    const { db, rows } = database({ sequence_steps: TWO_STEPS, enrollments: [enrolled()] }, () => DAYTIME);
    await tick(db, rows('enrollments'), carrier(twilio(400, 21610)), DAYTIME);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'stopped' });
    expect(rows('messages').find((m) => m.direction === 'in')?.body).toMatch(/^STOP/);
  });

  it('does not hold up the other leads due in the same run', async () => {
    quiet();
    const { db, rows } = database(
      {
        contacts: [
          { id: 'c1', first_name: 'Sarah', phone: '+12145550101', timezone: 'America/Chicago' },
          { id: 'c2', first_name: 'Omar', phone: '+12145550102', timezone: 'America/Chicago' },
        ],
        consents: ['c1', 'c2'].map((c) => ({ id: `k-${c}`, contact_id: c, channel: 'sms', kind: 'marketing', granted: true, created_at: '2026-01-01T00:00:00Z' })),
        sequence_steps: STEPS,
        enrollments: [enrolled(), enrolled({ id: 'e2', contact_id: 'c2' })],
      },
      () => DAYTIME,
    );
    const r = await tick(db, rows('enrollments'), carrier(twilio(400, 21211)), DAYTIME);
    expect(r).toMatchObject({ stopped: 1, sent: 1 });
  });
});

describe('a text that got no answer', () => {
  it('may have gone, so it is never sent twice, and the follow-up still moves on', async () => {
    quiet();
    let at = DAYTIME;
    const { db, rows } = database({ sequence_steps: TWO_STEPS, enrollments: [enrolled()] }, () => at);
    const p = carrier(new Error('socket hang up'));

    await tick(db, rows('enrollments'), p, at);
    expect(rows('messages')[0]).toMatchObject({ status: 'sending' });
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });

    at = later(61);
    await tick(db, rows('enrollments'), p, at);
    expect(p.asked).toHaveLength(1);
    expect(rows('enrollments')[0]).toMatchObject({ step_index: 1 });
  });

  it('a 5xx from Twilio is no answer either', () => {
    expect(twilio(503, null).notSent).toBeNull();
    expect(twilio(400, null).notSent).toBe('send_failed');
  });

  it('is not what happened when we could not look up who it is from', async () => {
    const asked: string[] = [];
    const p = new TwilioProvider({
      accountSid: `AC${'0'.repeat(32)}`,
      authToken: 't',
      resolveOrg: async () => Promise.reject(new Error('database is restarting')),
      fetchImpl: (async (url: string) => {
        asked.push(url);
        return new Response('{}');
      }) as unknown as typeof fetch,
    });
    const msg: OutboundMessage = { orgId: ORG_ID, contactId: 'c1', to: '+12145550101', body: 'Hi', kind: 'marketing', idempotencyKey: 'e1:0' };
    await expect(p.send(msg)).rejects.toMatchObject({ notSent: 'send_failed' });
    expect(asked).toHaveLength(0);
  });

  it('waits while another run may still be sending it', async () => {
    const { db, rows } = database(
      {
        sequence_steps: TWO_STEPS,
        enrollments: [enrolled()],
        messages: [{ id: 'm1', contact_id: 'c1', channel: 'sms', direction: 'out', status: 'sending', segments: 1, idempotency_key: 'e1:0', created_at: later(-1).toISOString() }],
      },
      () => DAYTIME,
    );
    const p = carrier();
    const r = await tick(db, rows('enrollments'), p, DAYTIME);
    expect(r.waiting.rate_limited).toBe(1);
    expect(p.asked).toHaveLength(0);
  });
});

describe('a message that already went', () => {
  it('moves the follow-up on instead of asking every five minutes', async () => {
    const { db, rows } = database(
      {
        sequence_steps: STEPS,
        enrollments: [enrolled()],
        messages: [{ id: 'm1', contact_id: 'c1', channel: 'sms', direction: 'out', status: 'simulated', segments: 1, idempotency_key: 'e1:0', provider_id: 'sim', created_at: '2026-09-29T12:10:00Z' }],
      },
      () => DAYTIME,
    );
    const p = carrier();
    await tick(db, rows('enrollments'), p, DAYTIME);
    expect(p.asked).toHaveLength(0);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'done' });
  });
});

describe('a send that comes round again', () => {
  const weekly = {
    id: 't1', name: 'Training night', sequence_id: 'seq1', kind: 'recurring_weekly', active: true,
    timezone: 'America/Chicago', on_month: null, on_day: null, on_weekday: 2, segment_id: null,
  };

  it('goes every week, not only the first time', async () => {
    let at = DAYTIME;
    const { db, rows } = database({ sequence_steps: STEPS, triggers: [weekly] }, () => at);
    const p = carrier();

    for (let week = 0; week < 3; week++) {
      at = later(week * 7 * 24 * 60);
      expect((await sweepWith(db, at)).enrolled).toBe(1);
      await tick(db, rows('enrollments'), p, at);
      expect(rows('enrollments')[0]).toMatchObject({ status: 'done' });
    }
    expect(p.asked).toHaveLength(3);
    expect(new Set(p.asked.map((m) => m.idempotencyKey)).size).toBe(3);
  });

  it('reaches every contact, not the first five hundred', async () => {
    const contacts = Array.from({ length: 620 }, (_, i) => ({ id: `c${i}`, phone: `+1214555${String(i).padStart(4, '0')}` }));
    const { db } = database({ contacts, triggers: [weekly] }, () => DAYTIME);
    expect((await sweepWith(db, DAYTIME)).enrolled).toBe(620);
  });
});

describe('a send to many leads at once', () => {
  const crowd = (n: number) => ({
    contacts: Array.from({ length: n }, (_, i) => ({ id: `c${i}`, first_name: 'Lead', phone: `+1214555${String(i).padStart(4, '0')}`, timezone: 'America/Chicago' })),
    consents: Array.from({ length: n }, (_, i) => ({ id: `k${i}`, contact_id: `c${i}`, channel: 'sms', kind: 'marketing', granted: true, created_at: '2026-01-01T00:00:00Z' })),
    sequence_steps: STEPS,
    enrollments: Array.from({ length: n }, (_, i) => enrolled({ id: `e${i}`, contact_id: `c${i}` })),
  });

  it('goes to all of them in one run, not one lead per run', async () => {
    const { db, rows } = database(crowd(40), () => DAYTIME);
    const r = await tick(db, rows('enrollments'), carrier(), DAYTIME);
    expect(r.sent).toBe(40);
  });

  it('within what the carriers take from this agent in a minute', async () => {
    const { db, rows } = database(
      { ...crowd(40), orgs: [{ id: ORG_ID, brand_tier: 'sole_proprietor', campaign_status: 'approved' }] },
      () => DAYTIME,
    );
    const r = await tick(db, rows('enrollments'), carrier(), DAYTIME);
    expect(r.sent).toBe(15);
    expect(r.waiting.rate_limited).toBe(25);
  });
});

describe('a message still waiting', () => {
  it('is one row, dated by the last try, not a new row every hour', async () => {
    let at = DAYTIME;
    const { db, rows } = database(
      {
        orgs: [{ id: ORG_ID, brand_tier: 'low_volume_standard', campaign_status: 'pending' }],
        // Texts only: somebody who also agreed to email is emailed instead.
        consents: [{ id: 'k1', contact_id: 'c1', channel: 'sms', kind: 'marketing', granted: true, created_at: '2026-01-01T00:00:00Z' }],
        sequence_steps: STEPS,
        enrollments: [enrolled()],
      },
      () => at,
    );
    for (let hour = 0; hour < 5; hour++) {
      at = later(hour * 60);
      await tick(db, rows('enrollments'), carrier(), at);
    }
    expect(rows('messages')).toHaveLength(1);
    expect(rows('messages')[0]).toMatchObject({ refused_reason: 'campaign_not_approved', created_at: at.toISOString() });
  });
});

describe('the agent who turned their own alerts off by text', () => {
  it('does not end the lead’s follow-up', async () => {
    const steps = [{ ...STEPS[0]!, audience: 'owner', body: 'Call {first_name}.' }, TWO_STEPS[1]!];
    const { db, rows } = database(
      {
        sequence_steps: steps,
        enrollments: [enrolled()],
        notification_settings: [{ id: 'ns1', org_id: ORG_ID, phone: '+12145550199', enabled: true, timezone: 'America/Chicago', quiet_hours: false, opted_out_at: '2026-12-01T00:00:00Z', consent_at: '2026-11-01T00:00:00Z' }],
      },
      () => DAYTIME,
    );
    const r = await tick(db, rows('enrollments'), carrier(), DAYTIME);
    expect(r).toMatchObject({ stopped: 0, skippedSteps: 1 });
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 1 });
  });
});

describe('a text from a lead', () => {
  it('can be saved: STOP, HELP and an ordinary reply', async () => {
    for (const [body, sid] of [['STOP', 'SM1'], ['HELP', 'SM2'], ['Tuesday at 3 works', 'SM3']] as const) {
      const { db, rows } = database({}, () => DAYTIME);
      const out = await recordInbound(
        db,
        { provider: carrier(), notify: async () => ({ status: 'simulated', providerId: 'x' }) },
        { from: '+12145550101', body, messageSid: sid },
      );
      expect(out.recorded).toBe(true);
      expect(rows('messages')[0]).toMatchObject({ direction: 'in', body });
    }
  });
});

describe('what the leads list says about texting someone', () => {
  it('knows who replied STOP, or unsubscribed from an email', async () => {
    const { db } = database(
      {
        messages: [
          { id: 'a', contact_id: 'c1', channel: 'sms', direction: 'in', body: 'Stop' },
          { id: 'b', contact_id: 'c2', channel: 'email', direction: 'in', body: 'STOP (unsubscribed by email link)' },
          { id: 'c', contact_id: 'c3', channel: 'sms', direction: 'in', body: 'Tuesday works' },
          { id: 'd', contact_id: 'c4', channel: 'sms', direction: 'out', body: 'Stop by any time' },
        ],
      },
      () => DAYTIME,
    );
    expect([...(await optedOutContacts(db))].sort()).toEqual(['c1', 'c2']);
  });

  it('goes by the latest answer, as the send gate does', () => {
    const said = (channel: 'sms' | 'email', kind: 'marketing' | 'transactional', granted: boolean, at: number) =>
      ({ channel, kind, granted, at, source: 'form', textShown: '' }) satisfies ConsentRecord;
    expect([...grantedChannels([said('sms', 'marketing', false, 2), said('sms', 'marketing', true, 1), said('email', 'marketing', true, 1)])]).toEqual(['email']);
    expect([...grantedChannels([said('sms', 'marketing', false, 2), said('sms', 'transactional', true, 1)])]).toEqual(['sms']);
  });
});

describe('a reminder that can never arrive', () => {
  it('is dropped, not tried every five minutes until the meeting', async () => {
    quiet();
    const { db, rows } = database(
      {
        appointments: [{ id: 'a1', contact_id: 'c1', starts_at: later(120).toISOString(), location: null, timezone: 'America/Chicago', status: 'scheduled' }],
        appointment_reminders: [{ id: 'r1', appointment_id: 'a1', body: 'See you at {time}', due_at: DAYTIME.toISOString(), sent_at: null }],
      },
      () => DAYTIME,
    );
    const r = await sweepAppointmentsWith(db, { provider: carrier(twilio(400, 21614)), now: () => DAYTIME });
    expect(r.refused.bad_address).toBe(1);
    expect(rows('appointment_reminders')).toHaveLength(0);
  });
});

describe('email', () => {
  const EMAIL_STEP = [{ ...STEPS[0]!, channel: 'email', subject: 'Hello', body: 'Hi {first_name}' }];
  const resend = (answer: () => Promise<Response>, displayName = 'Sara Mitchell') => {
    const bodies: Record<string, unknown>[] = [];
    const email = new ResendEmail({
      apiKey: 'k',
      domain: 'mail.example.com',
      publicBaseUrl: 'https://app.example.com',
      secret: 's',
      sender: async () => ({ displayName, replyTo: null, businessName: 'Acme', postalAddress: '1 Main St' }),
      fetchImpl: (async (_url: string, init: RequestInit) => {
        bodies.push(JSON.parse(String(init.body)));
        return answer();
      }) as unknown as typeof fetch,
    });
    return { email, bodies };
  };
  const ok = async () => new Response(JSON.stringify({ id: 'em1' }), { status: 200 });
  const msg: OutboundMessage = { orgId: ORG_ID, contactId: 'c1', to: 'sarah@example.com', body: 'Hi', kind: 'marketing', idempotencyKey: 'e1:0' };

  it('waits when email is not set up, and never goes to the text carrier', async () => {
    quiet();
    const { db, rows } = database({ sequence_steps: EMAIL_STEP, enrollments: [enrolled()] }, () => DAYTIME);
    const p = carrier();
    const textOnly: MessageProvider = { name: 'twilio', send: p.send, campaignStatus: p.campaignStatus };
    const r = await tick(db, rows('enrollments'), textOnly, DAYTIME);
    expect(p.asked).toHaveLength(0);
    expect(r.waiting.send_failed).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
  });

  it('over the plan’s daily limit is asked for again, not lost', async () => {
    const { email } = resend(async () => new Response('{"name":"daily_quota_exceeded"}', { status: 429 }));
    await expect(email.sendEmail(msg)).rejects.toMatchObject({ notSent: 'send_failed' });
  });

  it('with no answer is safe to ask again: Resend sends one key once', async () => {
    const { email } = resend(async () => Promise.reject(new Error('fetch failed')));
    await expect(email.sendEmail(msg)).rejects.toMatchObject({ notSent: 'send_failed' });
  });

  it('waits when we could not look up who it is from', async () => {
    const email = new ResendEmail({
      apiKey: 'k', domain: 'mail.example.com', publicBaseUrl: 'https://app.example.com', secret: 's',
      sender: async () => Promise.reject(new Error('database is restarting')),
      fetchImpl: (async () => ok()) as unknown as typeof fetch,
    });
    await expect(email.sendEmail(msg)).rejects.toMatchObject({ notSent: 'send_failed' });
  });

  it('to something that is not an address is final', async () => {
    const { email, bodies } = resend(ok);
    await expect(email.sendEmail({ ...msg, to: 'sarah at example' })).rejects.toMatchObject({ notSent: 'bad_address' });
    await expect(email.sendEmail({ ...msg, to: 'sarah at example' })).rejects.toBeInstanceOf(NotSentError);
    expect(bodies).toHaveLength(0);
  });

  it('comes from a name that cannot break the address', async () => {
    const { email, bodies } = resend(ok, 'Monabright AI, LLC');
    await email.sendEmail(msg);
    expect(bodies[0]!.from).toBe('Monabright AI LLC <monabright-ai-llc@mail.example.com>');
  });
});
