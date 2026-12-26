import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { notifyOwner, sendSms } from '../packages/messaging/src/send.js';
import type { MessageProvider, OutboundMessage } from '../packages/shared/src/index.js';

/**
 * The send gate.
 *
 * Every text this product will ever send leaves through sendSms or
 * notifyOwner, and each check in them is the answer to a way of getting a
 * client's number filtered, fined, or their campaign shut down. Until this
 * file existed not one of them was tested: the whole suite passed with consent
 * removed, with STOP ignored, with quiet hours off, with the daily cap
 * disabled and with an unregistered campaign sending freely. That was found by
 * deleting each guard in turn and watching 345 tests stay green.
 *
 * The database here is a small fake rather than a mock that returns whatever
 * the test wants. It holds rows and filters them, because what is being tested
 * is largely WHICH rows the gate looks at — the latest consent, an inbound
 * STOP, today's segments — and a mock told to answer "no consent" proves
 * nothing about the query that asks.
 */

interface Row {
  [key: string]: unknown;
}

function fakeDb(
  seed: {
    org?: Row | null;
    contact?: Row | null;
    settings?: Row | null;
    suspension?: Row | null;
    consents?: Row[];
    messages?: Row[];
  },
  /**
   * The same clock the code under test is given.
   *
   * A row has to be stamped with the time of the send that wrote it, or the
   * pacing window — one minute — sees rows that are not in it.
   */
  clock: () => Date = () => DAYTIME,
) {
  const consents = seed.consents ?? [];
  const messages: Row[] = seed.messages ?? [];
  let n = 0;

  /**
   * One chainable thing, standing in for the query builder.
   *
   * Filters are applied as they are added and the result is read either by
   * awaiting it (as the opt-out and pacing checks do) or through
   * maybeSingle(). Both shapes appear in the code under test, so both work
   * here — a stub that only supported one would pass while the other path
   * went unexercised.
   */
  function builder(rows: Row[], head: boolean) {
    let current = [...rows];
    const api: Record<string, unknown> = {
      match(m: Record<string, unknown>) {
        current = current.filter((r) => Object.entries(m).every(([k, v]) => r[k] === v));
        return api;
      },
      ilike(field: string, pattern: string) {
        const rx = new RegExp(`^${pattern.replace(/%/g, '.*')}$`, 'i');
        current = current.filter((r) => rx.test(String(r[field] ?? '')));
        return api;
      },
      in(field: string, values: unknown[]) {
        current = current.filter((r) => values.includes(r[field]));
        return api;
      },
      gte(field: string, value: string) {
        current = current.filter((r) => String(r[field]) >= value);
        return api;
      },
      order(field: string, opts: { ascending: boolean }) {
        current.sort((a, b) =>
          opts.ascending
            ? String(a[field]).localeCompare(String(b[field]))
            : String(b[field]).localeCompare(String(a[field])),
        );
        return api;
      },
      limit(k: number) {
        current = current.slice(0, k);
        return api;
      },
      async maybeSingle() {
        return { data: current[0] ?? null, error: null };
      },
      then(resolve: (v: unknown) => unknown) {
        return Promise.resolve(
          head ? { count: current.length, error: null } : { data: current, error: null },
        ).then(resolve);
      },
    };
    return api;
  }

  const db = {
    orgId: 'org-1',
    async selectOne(table: string, match: Row = {}) {
      if (table === 'messages') {
        return messages.find((m) => Object.entries(match).every(([k, v]) => m[k] === v)) ?? null;
      }
      if (table === 'orgs') return seed.org ?? null;
      if (table === 'contacts') return seed.contact ?? null;
      if (table === 'notification_settings') return seed.settings ?? null;
      if (table === 'texting_suspensions') return seed.suspension ?? null;
      return null;
    },
    scoped(table: string, _cols: string, opts?: { head?: boolean }) {
      const rows = table === 'consents' ? consents : messages;
      return builder(rows, opts?.head === true);
    },
    async rpcForOrg(fn: string, args: Record<string, string>) {
      if (fn !== 'sms_segments_since') throw new Error(`unexpected rpc ${fn}`);
      // What the real function does: today's dispatched segments, summed.
      return messages
        .filter(
          (m) =>
            m.direction === 'out' &&
            m.channel === 'sms' &&
            ['sent', 'sending', 'simulated'].includes(String(m.status)) &&
            String(m.created_at) >= args.p_since!,
        )
        .reduce((total, m) => total + Number(m.segments ?? 0), 0);
    },
    async insert(table: string, row: Row) {
      if (table !== 'messages') return { id: `x${++n}` };
      // messages_segments_check, which the real table has.
      if (row.channel === 'sms' && !(Number(row.segments ?? 1) >= 1)) {
        throw new Error('violates check constraint "messages_segments_check"');
      }
      // The unique index on (org_id, idempotency_key), which is what makes a
      // redeploy mid-sequence safe. Without it here, the idempotency test
      // would pass against a database that has no such constraint.
      if (
        row.idempotency_key &&
        messages.some((m) => m.idempotency_key === row.idempotency_key)
      ) {
        throw new Error('duplicate key value violates unique constraint');
      }
      const saved = { id: `m${++n}`, created_at: clock().toISOString(), ...row };
      messages.push(saved);
      return saved;
    },
    async update(_table: string, id: string, patch: Row) {
      const row = messages.find((m) => m.id === id);
      if (row) Object.assign(row, patch);
    },
  } as unknown as OrgDb;

  return { db, messages };
}

const provider = (): MessageProvider & { sent: OutboundMessage[] } => {
  const sent: OutboundMessage[] = [];
  return {
    sent,
    name: 'fake',
    async send(msg: OutboundMessage) {
      sent.push(msg);
      return { providerId: `p${sent.length}`, simulated: true };
    },
    async campaignStatus() {
      return 'approved' as const;
    },
  } as MessageProvider & { sent: OutboundMessage[] };
};

const ORG = { id: 'org-1', brand_tier: 'sole_proprietor', campaign_status: 'approved' };
const CONTACT = { id: 'c1', phone: '+12145550101', timezone: 'America/Chicago' };
const CONSENT = (kind: string, granted: boolean, at: string) => ({
  contact_id: 'c1',
  channel: 'sms',
  kind,
  granted,
  created_at: at,
});

const MSG: OutboundMessage = {
  orgId: 'org-1',
  contactId: 'c1',
  to: '+12145550101',
  body: 'Following up on your enquiry.',
  kind: 'marketing',
  idempotencyKey: 'k1',
};

/** 2pm in Chicago — inside anybody's waking hours. */
const DAYTIME = new Date('2026-09-24T19:00:00Z');

const EARLIER_TODAY = new Date(DAYTIME.getTime() - 3600_000).toISOString();

describe('a text only leaves if every check passes', () => {
  it('sends when consent is on record and the hour is decent', async () => {
    const { db, messages } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
    });
    const p = provider();
    const result = await sendSms({ db, provider: p, now: () => DAYTIME }, MSG);

    expect(result.status).toBe('simulated');
    expect(p.sent).toHaveLength(1);
    expect(messages[0]!.status).toBe('simulated');
  });

  it('refuses everything from an agent Monabright AI has paused, and writes it down', async () => {
    const { db, messages } = fakeDb({
      org: ORG,
      contact: CONTACT,
      suspension: { id: 's1', active: true, reason: 'Texts sent without consent' },
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
    });
    const p = provider();
    const result = await sendSms({ db, provider: p, now: () => DAYTIME }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'texting_suspended' });
    expect(messages[0]!.refused_reason).toBe('texting_suspended');
    expect(p.sent).toHaveLength(0);
  });

  it('refuses with no consent on record, and writes the refusal down', async () => {
    const { db, messages } = fakeDb({ org: ORG, contact: CONTACT, consents: [] });
    const p = provider();
    const result = await sendSms({ db, provider: p, now: () => DAYTIME }, MSG);

    expect(result).toEqual({ status: 'refused', reason: 'no_consent' });
    // Never a silent drop. A message nobody can account for is a compliance
    // problem, not a bug.
    expect(messages).toHaveLength(1);
    expect(messages[0]!.refused_reason).toBe('no_consent');
    expect(p.sent).toHaveLength(0);
  });

  it('consent for one kind is not consent for the other', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('transactional', true, '2026-01-01T00:00:00Z')],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'no_consent' });
  });

  it('the latest consent row wins, so a withdrawal actually withdraws', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [
        CONSENT('marketing', true, '2026-01-01T00:00:00Z'),
        CONSENT('marketing', false, '2026-06-01T00:00:00Z'),
      ],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'no_consent' });
  });

  it('STOP blocks even a transactional message', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('transactional', true, '2026-01-01T00:00:00Z')],
      messages: [{ id: 'in1', contact_id: 'c1', direction: 'in', body: 'STOP', channel: 'sms' }],
    });
    const result = await sendSms(
      { db, provider: provider(), now: () => DAYTIME },
      { ...MSG, kind: 'transactional' },
    );
    expect(result).toEqual({ status: 'refused', reason: 'opted_out' });
  });

  it('and so does STOP with something after it', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
      messages: [
        { id: 'in1', contact_id: 'c1', direction: 'in', body: 'stop texting me', channel: 'sms' },
      ],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'opted_out' });
  });

  it('somebody else saying STOP does not block this contact', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
      messages: [{ id: 'in1', contact_id: 'c2', direction: 'in', body: 'STOP', channel: 'sms' }],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result.status).toBe('simulated');
  });

  it('holds a text back at 10pm where the contact is', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
    });
    // 03:00 UTC is 10pm in Chicago.
    const late = new Date('2026-09-25T03:00:00Z');
    const result = await sendSms({ db, provider: provider(), now: () => late }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'quiet_hours' });
  });

  it('in the CONTACT’s zone, not the server’s', async () => {
    // The same instant: 10pm in Chicago, 8pm in Los Angeles. An agent licensed
    // in four states has contacts in four zones, and this is the check that
    // would text somebody at 4am if it used one clock for everyone.
    const { db } = fakeDb({
      org: ORG,
      contact: { ...CONTACT, timezone: 'America/Los_Angeles' },
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
    });
    const result = await sendSms(
      { db, provider: provider(), now: () => new Date('2026-09-25T03:00:00Z') },
      MSG,
    );
    expect(result.status).toBe('simulated');
  });

  it('an unregistered campaign sends nothing at all', async () => {
    const { db } = fakeDb({
      org: { ...ORG, campaign_status: 'pending' },
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result).toEqual({ status: 'refused', reason: 'campaign_not_approved' });
  });

  it('counts the daily cap in segments, not messages', async () => {
    /**
     * The failure this is here for: a sole proprietor is capped at 3,000
     * SEGMENTS a day, and counting rows instead would let two-segment messages
     * go out at roughly twice their legal volume — silently.
     */
    const already = [
      {
        id: 'old',
        direction: 'out',
        channel: 'sms',
        status: 'sent',
        segments: 2_999,
        created_at: EARLIER_TODAY,
      },
    ];
    const twoSegments = 'x'.repeat(200);

    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
      messages: already,
    });
    const result = await sendSms(
      { db, provider: provider(), now: () => DAYTIME },
      { ...MSG, body: twoSegments },
    );
    expect(result).toEqual({ status: 'refused', reason: 'daily_cap_reached' });
  });

  it('and lets the last segment of the day through', async () => {
    const { db } = fakeDb({
      org: ORG,
      contact: CONTACT,
      consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
      messages: [
        {
          id: 'old',
          direction: 'out',
          channel: 'sms',
          status: 'sent',
          segments: 2_999,
          created_at: EARLIER_TODAY,
        },
      ],
    });
    const result = await sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    expect(result.status).toBe('simulated');
  });

  it('paces at fifteen a minute for a sole proprietor, which is the carrier’s rule', async () => {
    const after = async (already: number) => {
      const { db } = fakeDb({
        org: ORG,
        contact: CONTACT,
        consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
        messages: Array.from({ length: already }, (_, i) => ({
          id: `just_now_${i}`,
          direction: 'out',
          channel: 'sms',
          status: 'sent',
          segments: 1,
          created_at: new Date(DAYTIME.getTime() - 200 - i * 1000).toISOString(),
        })),
      });
      return sendSms({ db, provider: provider(), now: () => DAYTIME }, MSG);
    };
    expect(await after(14)).toMatchObject({ status: 'simulated' });
    expect(await after(15)).toEqual({ status: 'refused', reason: 'rate_limited' });
  });

  it('the same message twice reaches the carrier once', async () => {
    /**
     * The key is reserved BEFORE dispatch, so the attempt that loses the
     * insert never reaches the carrier. This is what makes a redeploy in the
     * middle of a sequence safe rather than a double text.
     *
     * A minute apart on purpose, so that nothing but the key can be what
     * stops the second one. Sent together, the pacing check once refused it
     * first and the case proved nothing about idempotency. The mutation audit
     * is what noticed.
     */
    let at = DAYTIME;
    const { db } = fakeDb(
      {
        org: ORG,
        contact: CONTACT,
        consents: [CONSENT('marketing', true, '2026-01-01T00:00:00Z')],
      },
      () => at,
    );
    const p = provider();
    const first = await sendSms({ db, provider: p, now: () => at }, MSG);

    at = new Date(DAYTIME.getTime() + 60_000);
    const second = await sendSms({ db, provider: p, now: () => at }, MSG);

    expect(first.status).toBe('simulated');
    // The first attempt's answer, so whoever asked moves on. It used to be
    // "rate limited", and the follow-up asked again every five minutes.
    expect(second).toEqual(first);
    expect(p.sent).toHaveLength(1);
  });

  it('a contact who is not on file is refused rather than texted', async () => {
    const { db } = fakeDb({ org: ORG, contact: null });
    const p = provider();
    const result = await sendSms({ db, provider: p, now: () => DAYTIME }, MSG);
    expect(result.status).toBe('refused');
    expect(p.sent).toHaveLength(0);
  });
});

const ALERT = {
  orgId: 'org-1',
  contactId: 'c1',
  body: 'Call Priya — no reply after two texts.',
  idempotencyKey: 'a1',
};

const SETTINGS = {
  org_id: 'org-1',
  phone: '+12145550199',
  enabled: true,
  timezone: 'America/Chicago',
  quiet_hours: true,
  opted_out_at: null,
  consent_at: '2026-12-01T00:00:00Z',
};

describe('the owner’s own alerts go through the same door', () => {
  it('not until the agent has agreed to text alerts in the app', async () => {
    const { db } = fakeDb({ org: ORG, settings: { ...SETTINGS, consent_at: null } });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'notifications_off' });
  });

  it('sends when the owner has switched them on', async () => {
    const { db, messages } = fakeDb({ org: ORG, settings: SETTINGS });
    const p = provider();
    const result = await notifyOwner({ db, provider: p, now: () => DAYTIME }, ALERT);

    expect(result.status).toBe('simulated');
    expect(p.sent[0]!.to).toBe('+12145550199');
    // Who it is ABOUT, so the owner can act on it.
    expect(messages[0]!.contact_id).toBe('c1');
    expect(messages[0]!.audience).toBe('owner');
  });

  it('stops with the agent’s texting when Monabright AI has paused it: same number', async () => {
    const { db } = fakeDb({ org: ORG, settings: SETTINGS, suspension: { id: 's1', active: true, reason: 'x' } });
    const p = provider();
    const result = await notifyOwner({ db, provider: p, now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'texting_suspended' });
    expect(p.sent).toHaveLength(0);
  });

  it('no settings row means no alerts — stricter than a default-on flag', async () => {
    const { db } = fakeDb({ org: ORG, settings: null });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'notifications_off' });
  });

  it('and switched off means off', async () => {
    const { db } = fakeDb({ org: ORG, settings: { ...SETTINGS, enabled: false } });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'notifications_off' });
  });

  it('an owner who replied STOP stays opted out even with alerts enabled', async () => {
    // opted_out_at is deliberately separate from enabled: a build may set the
    // switch, but a withdrawal is not ours to undo.
    const { db } = fakeDb({
      org: ORG,
      settings: { ...SETTINGS, opted_out_at: '2026-05-01T00:00:00Z' },
    });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'opted_out' });
  });

  it('an unregistered campaign cannot even alert its own owner', async () => {
    // Tempting to allow, and wrong: an alert is ordinary A2P traffic on the
    // same 10DLC number, so sending it unregistered gets that number filtered.
    const { db } = fakeDb({ org: { ...ORG, campaign_status: 'none' }, settings: SETTINGS });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'campaign_not_approved' });
  });

  it('quiet hours are the owner’s own call', async () => {
    const late = new Date('2026-09-25T03:00:00Z');

    const on = fakeDb({ org: ORG, settings: SETTINGS });
    expect(await notifyOwner({ db: on.db, provider: provider(), now: () => late }, ALERT)).toEqual({
      status: 'refused',
      reason: 'quiet_hours',
    });

    const off = fakeDb({ org: ORG, settings: { ...SETTINGS, quiet_hours: false } });
    const result = await notifyOwner({ db: off.db, provider: provider(), now: () => late }, ALERT);
    expect(result.status).toBe('simulated');
  });

  it('and an alert counts against the daily cap like any other message', async () => {
    const { db } = fakeDb({
      org: ORG,
      settings: SETTINGS,
      messages: [
        {
          id: 'old',
          direction: 'out',
          channel: 'sms',
          status: 'sent',
          segments: 3_000,
          created_at: EARLIER_TODAY,
        },
      ],
    });
    const result = await notifyOwner({ db, provider: provider(), now: () => DAYTIME }, ALERT);
    expect(result).toEqual({ status: 'refused', reason: 'daily_cap_reached' });
  });

  it('the same alert twice reaches the owner once', async () => {
    // A minute apart, for the reason in the message case above: sent together
    // the pacing check answers first and the duplicate key is never reached.
    let at = DAYTIME;
    const { db } = fakeDb({ org: ORG, settings: SETTINGS }, () => at);
    const p = provider();
    const first = await notifyOwner({ db, provider: p, now: () => at }, ALERT);

    at = new Date(DAYTIME.getTime() + 60_000);
    const again = await notifyOwner({ db, provider: p, now: () => at }, ALERT);

    expect(again).toEqual(first);
    expect(p.sent).toHaveLength(1);
  });
});
