import { describe, expect, it, vi } from 'vitest';
import { expandTemplate } from '../packages/blocks/src/templates.js';
import { sweepAppointmentsWith } from '../packages/messaging/src/appointment-sweep.js';
import { withoutStopLine } from '../packages/messaging/src/channel.js';
import { ResendEmail } from '../packages/messaging/src/providers/resend.js';
import { runClaimed, type EnrollmentRow } from '../packages/messaging/src/runner.js';
import type { MessageProvider, OutboundMessage, OwnerNotice } from '../packages/shared/src/index.js';
import { database, DAYTIME, ORG_ID, type Row } from './support/database.js';

/**
 * How each message reaches each person, decided here and not by the agent.
 *
 * Registering a business for texts takes one to three weeks, and the client
 * chose that the follow-up goes by email meanwhile. Before this the build
 * screen said so and nothing did it: every text waited, and a lead who had
 * agreed to email as well heard nothing at all.
 *
 * What must hold: only somebody who agreed to email gets one, a STOP covers
 * it, an agent we have paused does not get round the pause, and no message is
 * ever sent twice, once each way.
 */

const WAITING = [{ id: ORG_ID, legal_name: 'Acme Life LLC', brand_tier: 'low_volume_standard', campaign_status: 'pending', contact_email: 'sara@acme.example' }];
const APPROVED = [{ ...WAITING[0], campaign_status: 'approved' }];

const FOLLOW_UP = [
  { id: 's0', sequence_id: 'seq1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', subject: null, body: "Hi {first_name}, it's Sara with Acme. When is a good time for a quick call? Reply STOP to opt out." },
  { id: 's1', sequence_id: 'seq1', position: 1, wait_hours: 24, channel: 'sms', audience: 'contact', subject: null, body: 'Hi {first_name}, is a morning or an evening call easier?' },
];

const agreed = (...channels: ('sms' | 'email')[]): Row[] =>
  channels.flatMap((channel) =>
    ['marketing', 'transactional'].map((kind) => ({
      id: `k-${channel}-${kind}`, contact_id: 'c1', channel, kind, granted: true, created_at: '2026-12-01T00:00:00Z',
    })),
  );

const enrolled = (extra: Row = {}): Row => ({
  id: 'e1', sequence_id: 'seq1', contact_id: 'c1', step_index: 0, status: 'active', run: 1, next_run_at: DAYTIME.toISOString(), ...extra,
});

function services() {
  const texts: OutboundMessage[] = [];
  const emails: OutboundMessage[] = [];
  const notices: OwnerNotice[] = [];
  const provider: MessageProvider = {
    name: 'fake',
    send: async (m) => (texts.push(m), { providerId: `SM${texts.length}`, simulated: false }),
    sendEmail: async (m) => (emails.push(m), { providerId: `RE${emails.length}`, simulated: false }),
    sendNotice: async (n) => (notices.push(n), { providerId: `NO${notices.length}`, simulated: false }),
    campaignStatus: async () => 'pending' as const,
  };
  return { provider, texts, emails, notices };
}

const setUp = (seed: Record<string, Row[]> = {}) => {
  const made = database(
    { orgs: WAITING, consents: agreed('sms', 'email'), sequence_steps: FOLLOW_UP, enrollments: [enrolled()], ...seed },
    () => DAYTIME,
  );
  const tick = (provider: MessageProvider, at = DAYTIME) =>
    runClaimed(
      made.db,
      made.rows('enrollments').filter((r) => r.status === 'active').map((r) => ({ ...r })) as unknown as EnrollmentRow[],
      { provider, now: () => at },
    );
  return { ...made, tick };
};

const sarah = (extra: Row): Row[] => [
  { id: 'c1', first_name: 'Sarah', phone: '+12145550101', email: 'sarah@example.com', timezone: 'America/Chicago', ...extra },
];

describe('while the agent waits for texting to be approved', () => {
  it('a lead who agreed to email gets the same words by email, and the follow-up moves on', async () => {
    const { rows, tick } = setUp();
    const { provider, texts, emails } = services();
    const r = await tick(provider);

    expect(r.sent).toBe(1);
    expect(texts).toHaveLength(0);
    expect(emails).toHaveLength(1);
    expect(emails[0]).toMatchObject({ to: 'sarah@example.com', idempotencyKey: 'e1:0' });
    expect(emails[0]!.body).toBe("Hi Sarah, it's Sara with Acme. When is a good time for a quick call?");
    // One row, and it is the email: no refused text beside it to explain.
    expect(rows('messages')).toHaveLength(1);
    expect(rows('messages')[0]).toMatchObject({ channel: 'email', status: 'sent' });
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 1 });
  });

  it('a lead who agreed to texts only is not emailed: their text waits', async () => {
    const { rows, tick } = setUp({ consents: agreed('sms') });
    const { provider, emails } = services();
    const r = await tick(provider);
    expect(emails).toHaveLength(0);
    expect(r.waiting.campaign_not_approved).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
  });

  it('a lead who took their agreement back is not emailed', async () => {
    const { tick } = setUp({
      consents: [...agreed('sms', 'email'), { id: 'k9', contact_id: 'c1', channel: 'email', kind: 'marketing', granted: false, created_at: '2026-12-10T00:00:00Z' }],
    });
    const { provider, emails } = services();
    await tick(provider);
    expect(emails).toHaveLength(0);
  });

  it('a lead who said STOP is not emailed', async () => {
    const { tick } = setUp({
      messages: [{ id: 'm0', contact_id: 'c1', channel: 'sms', direction: 'in', body: 'STOP', status: 'received', segments: 1, created_at: '2026-12-10T00:00:00Z' }],
    });
    const { provider, texts, emails } = services();
    await tick(provider);
    expect([...texts, ...emails]).toHaveLength(0);
  });

  it('an agent we have paused does not get round it by email', async () => {
    const { rows, tick } = setUp({ texting_suspensions: [{ id: 'x1', active: true, reason: 'complaints' }] });
    const { provider, emails } = services();
    const r = await tick(provider);
    expect(emails).toHaveLength(0);
    expect(r.waiting.texting_suspended).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 0 });
  });

  it('an address that is not one leaves the text waiting, and does not end the follow-up', async () => {
    const { rows, tick } = setUp({ contacts: sarah({ email: 'sarah at example' }) });
    const { provider, emails } = services();
    const r = await tick(provider);
    expect(emails).toHaveLength(0);
    expect(r.waiting.campaign_not_approved).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active' });
  });

  it('once approved, the next step is a text and the emailed one is not sent again', async () => {
    const orgs = [{ ...WAITING[0] }];
    const { rows, tick } = setUp({ orgs });
    const { provider, texts, emails } = services();
    await tick(provider);
    orgs[0]!.campaign_status = 'approved';
    await tick(provider);

    expect(emails.map((m) => m.idempotencyKey)).toEqual(['e1:0']);
    expect(texts.map((m) => m.idempotencyKey)).toEqual(['e1:1']);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'done' });
    // The opening message carried the opt-out line and went by email, so the
    // first text they ever get has to carry it instead.
    expect(texts[0]!.body).toBe('Hi Sarah, is a morning or an evening call easier? Reply STOP to opt out.');
  });

  it('a text to somebody already texted is left as it was written', async () => {
    const { tick } = setUp({
      orgs: APPROVED,
      enrollments: [enrolled({ step_index: 1 })],
      messages: [{ id: 'm0', contact_id: 'c1', channel: 'sms', direction: 'out', audience: 'contact', body: 'Hi', status: 'sent', segments: 1, idempotency_key: 'e1:0', created_at: '2026-12-10T00:00:00Z' }],
    });
    const { provider, texts } = services();
    await tick(provider);
    expect(texts[0]!.body).toBe('Hi Sarah, is a morning or an evening call easier?');
  });
});

describe('once texting is approved', () => {
  it('somebody who agreed to both gets the text', async () => {
    const { tick } = setUp({ orgs: APPROVED });
    const { provider, texts, emails } = services();
    await tick(provider);
    expect(texts).toHaveLength(1);
    expect(emails).toHaveLength(0);
  });

  it('somebody who agreed to email only still gets their follow-up, by email', async () => {
    const { rows, tick } = setUp({ orgs: APPROVED, consents: agreed('email') });
    const { provider, texts, emails } = services();
    await tick(provider);
    expect(texts).toHaveLength(0);
    expect(emails).toHaveLength(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 1 });
  });

  it('so does somebody who left no number', async () => {
    const { rows, tick } = setUp({ orgs: APPROVED, contacts: sarah({ phone: null }), consents: agreed('email') });
    const { provider, emails } = services();
    await tick(provider);
    expect(emails).toHaveLength(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active' });
  });

  it('nobody is written to who agreed to neither', async () => {
    const { rows, tick } = setUp({ orgs: APPROVED, consents: [] });
    const { provider, texts, emails } = services();
    await tick(provider);
    expect([...texts, ...emails]).toHaveLength(0);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'stopped' });
  });
});

describe('the alert to the agent, while texts wait', () => {
  const settings = { id: 'n1', org_id: ORG_ID, phone: '+12145550999', enabled: true, timezone: 'America/Chicago', quiet_hours: true, opted_out_at: null, consent_at: '2026-12-01T00:00:00Z' };
  const steps = expandTemplate('new_lead', 'sms', { owner: 'Sara', business: 'Acme' })!.map((s, i) => ({
    id: `s${i}`, sequence_id: 'seq1', position: i, wait_hours: s.waitHours, channel: 'sms', audience: s.audience, subject: null, body: s.body,
  }));

  it('goes to their own email, so the whole follow-up runs to its end', async () => {
    const { rows, tick } = setUp({ sequence_steps: steps, notification_settings: [settings] });
    const { provider, texts, emails, notices } = services();
    for (let i = 0; i < steps.length; i++) await tick(provider);

    expect(rows('enrollments')[0]).toMatchObject({ status: 'done' });
    expect(texts).toHaveLength(0);
    expect(emails).toHaveLength(4);
    expect(emails.some((m) => /STOP|\btexts?\b/i.test(m.body))).toBe(false);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ to: 'sara@acme.example' });
    expect(notices[0]!.body).toContain('Sarah has not replied to 3 messages');
    expect(rows('messages').find((m) => m.audience === 'owner')).toMatchObject({ channel: 'email', status: 'sent' });
  });

  it('is passed over when there is nowhere to send it, not left blocking the lead', async () => {
    const { rows, tick } = setUp({
      orgs: [{ ...WAITING[0], contact_email: null }],
      sequence_steps: steps,
      notification_settings: [settings],
      enrollments: [enrolled({ step_index: 3 })],
    });
    const { provider, notices } = services();
    const r = await tick(provider);
    expect(notices).toHaveLength(0);
    expect(r.skippedSteps).toBe(1);
    expect(rows('enrollments')[0]).toMatchObject({ status: 'active', step_index: 4 });
  });

  it('is not sent to an agent who has alerts off', async () => {
    const { tick } = setUp({ sequence_steps: steps, notification_settings: [{ ...settings, enabled: false }], enrollments: [enrolled({ step_index: 3 })] });
    const { provider, notices } = services();
    await tick(provider);
    expect(notices).toHaveLength(0);
  });

  it('comes from Sage and carries no unsubscribe link: that link would take the lead off, not the agent', async () => {
    let sent: Record<string, unknown> = {};
    const email = new ResendEmail({
      apiKey: 'k', domain: 'mail.example.com', publicBaseUrl: 'https://sage.example.com', secret: 's',
      sender: async () => ({ displayName: 'Sara', replyTo: null, businessName: 'Acme', postalAddress: '1 Main St' }),
      fetchImpl: (async (_url: string, init: RequestInit) => {
        sent = JSON.parse(String(init.body));
        return new Response(JSON.stringify({ id: 'r1' }));
      }) as unknown as typeof fetch,
    });
    await email.sendNotice({ orgId: ORG_ID, contactId: 'c1', to: 'sara@acme.example', body: 'Sarah has not replied.', idempotencyKey: 'e1:3' });
    expect(sent).toMatchObject({ from: 'Sage <no-reply@mail.example.com>', to: ['sara@acme.example'] });
    expect(JSON.stringify(sent)).not.toMatch(/unsubscribe/i);
  });
});

describe('a meeting reminder, while texts wait', () => {
  const seed = (consents: Row[]) => ({
    orgs: WAITING,
    consents,
    appointments: [{ id: 'a1', contact_id: 'c1', starts_at: '2026-12-15T21:00:00Z', location: null, timezone: 'America/Chicago', status: 'scheduled' }],
    appointment_reminders: [{ id: 'r1', appointment_id: 'a1', body: 'Hi {first_name}, our call is at {time}. Reply STOP to opt out.', due_at: '2026-12-15T18:59:00Z', sent_at: null }],
  });

  it('goes by email to somebody who agreed to email', async () => {
    const { db, rows } = database(seed(agreed('sms', 'email')), () => DAYTIME);
    const { provider, texts, emails } = services();
    const r = await sweepAppointmentsWith(db, { provider, now: () => DAYTIME });
    expect(r.sent).toBe(1);
    expect(texts).toHaveLength(0);
    expect(emails[0]).toMatchObject({ to: 'sarah@example.com', body: 'Hi Sarah, our call is at 3:00 PM.', idempotencyKey: 'apt:r1' });
    expect(rows('appointment_reminders')[0]!.sent_at).toBeTruthy();
  });

  it('waits, as it did, for somebody who agreed to texts only', async () => {
    const { db } = database(seed(agreed('sms')), () => DAYTIME);
    const { provider, emails } = services();
    const r = await sweepAppointmentsWith(db, { provider, now: () => DAYTIME });
    expect(emails).toHaveLength(0);
    expect(r.refused.campaign_not_approved).toBe(1);
  });
});

describe('the opt-out line in an email', () => {
  it('is taken out, whichever way it was written, and nothing else is', () => {
    vi.restoreAllMocks();
    expect(withoutStopLine('Hi there. Reply STOP to opt out.')).toBe('Hi there.');
    expect(withoutStopLine('Happy birthday! - Sara. Reply STOP to opt out.')).toBe('Happy birthday! - Sara.');
    expect(withoutStopLine('Hi there. Text STOP to unsubscribe')).toBe('Hi there.');
    expect(withoutStopLine('Hi. Reply HELP for help, STOP to opt out.')).toBe('Hi.');
    expect(withoutStopLine("Let's stop by the office. Reply with a time.")).toBe("Let's stop by the office. Reply with a time.");
  });
});
