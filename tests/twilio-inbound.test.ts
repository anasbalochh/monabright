import { afterEach, describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { classifyInbound, recordInbound } from '../packages/messaging/src/inbound.js';
import { toE164, typedForms } from '../packages/messaging/src/phone.js';
import { signedByTwilio, twilioSignature, verifiedOrg } from '../packages/web/server/twilio-webhook.js';
import type { OwnerAlert, SendResult } from '../packages/shared/src/index.js';

/**
 * A lead texting back.
 *
 * STOP must stop everything, a reply must stop the automatic follow-up so the
 * agent can answer by hand (the client's "Stop on Response"), and the agent
 * must hear about the reply (the client's Reply alert, "always"). Nothing is
 * believed unless Twilio signed it.
 */

describe("Twilio's signature", () => {
  it("matches Twilio's own documented example", () => {
    const params = {
      CallSid: 'CA1234567890ABCDE',
      Caller: '+12349013030',
      Digits: '1234',
      From: '+12349013030',
      To: '+18005551212',
    };
    expect(twilioSignature('12345', 'https://mycompany.com/myapp.php?foo=1&bar=2', params)).toBe(
      '0/KCTR6DLpKmkAf8muzZqo1nDgQ=',
    );
  });

  const token = process.env.TWILIO_AUTH_TOKEN;
  afterEach(() => {
    if (token === undefined) delete process.env.TWILIO_AUTH_TOKEN;
    else process.env.TWILIO_AUTH_TOKEN = token;
  });

  it('a request signed with our token is believed; a changed one, or an unsigned one, is not', () => {
    process.env.TWILIO_AUTH_TOKEN = 'test-token';
    const params = { From: '+19135550125', Body: 'STOP', MessageSid: 'SM1' };
    const headers = {
      host: 'sage-coach.vercel.app',
      'x-twilio-signature': twilioSignature('test-token', 'https://sage-coach.vercel.app/api/twilio/sms', params),
    };
    expect(signedByTwilio('/api/twilio/sms', params, headers)).toBe(true);
    expect(signedByTwilio('/api/twilio/sms', { ...params, Body: 'Hello' }, headers)).toBe(false);
    expect(signedByTwilio('/api/twilio/sms', params, { host: 'sage-coach.vercel.app' })).toBe(false);
  });
});

describe('a text from an agent’s own sub-account', () => {
  // Twilio signs with the token of the account the number is in: an agent's
  // sub-account, not ours. The token is looked up by the AccountSid the
  // request names, and only for accounts on our registrations.
  const MAIN = 'AC00000000000000000000000000000000';
  const SUB = 'AC11111111111111111111111111111111';
  const main = process.env.TWILIO_ACCOUNT_SID;
  afterEach(() => {
    if (main === undefined) delete process.env.TWILIO_ACCOUNT_SID;
    else process.env.TWILIO_ACCOUNT_SID = main;
  });

  const signed = (token: string, params: Record<string, string>) => ({
    host: 'sage-coach.vercel.app',
    'x-twilio-signature': twilioSignature(token, 'https://sage-coach.vercel.app/api/twilio/sms', params),
  });
  const deps = {
    tokenFor: async (sid: string | undefined) => (sid === SUB ? 'sub-token' : sid === MAIN ? 'main-token' : null),
    orgForService: async (sid: string) => (sid === 'MG_A' ? 'org-a' : sid === 'MG_B' ? 'org-b' : null),
    orgForAccount: async (sid: string) => (sid === SUB ? 'org-a' : null),
  };

  it('is believed when signed with that sub-account’s token, and finds its org', async () => {
    process.env.TWILIO_ACCOUNT_SID = MAIN;
    const params = { AccountSid: SUB, MessagingServiceSid: 'MG_A', From: '+19135550125', Body: 'Yes' };
    expect(await verifiedOrg('/api/twilio/sms', params, signed('sub-token', params), deps)).toEqual({ ok: true, orgId: 'org-a' });
  });

  it('is refused when signed with any other token', async () => {
    process.env.TWILIO_ACCOUNT_SID = MAIN;
    const params = { AccountSid: SUB, MessagingServiceSid: 'MG_A', Body: 'Yes' };
    expect(await verifiedOrg('/api/twilio/sms', params, signed('main-token', params), deps)).toEqual({ ok: false });
  });

  it('is refused when it names an account that is not ours', async () => {
    process.env.TWILIO_ACCOUNT_SID = MAIN;
    const params = { AccountSid: 'AC99999999999999999999999999999999', MessagingServiceSid: 'MG_A', Body: 'Yes' };
    expect(await verifiedOrg('/api/twilio/sms', params, signed('anything', params), deps)).toEqual({ ok: false });
  });

  it('cannot speak for another agent’s Messaging Service', async () => {
    process.env.TWILIO_ACCOUNT_SID = MAIN;
    const params = { AccountSid: SUB, MessagingServiceSid: 'MG_B', Body: 'STOP' };
    expect(await verifiedOrg('/api/twilio/sms', params, signed('sub-token', params), deps)).toEqual({ ok: true, orgId: null });
  });

  it('still takes our own account, for registrations made before sub-accounts', async () => {
    process.env.TWILIO_ACCOUNT_SID = MAIN;
    const params = { AccountSid: MAIN, MessagingServiceSid: 'MG_B', Body: 'Yes' };
    expect(await verifiedOrg('/api/twilio/sms', params, signed('main-token', params), deps)).toEqual({ ok: true, orgId: 'org-b' });
  });
});

describe('phone numbers', () => {
  it('are put in the form Twilio takes, however they were typed', () => {
    expect(toE164('(913) 555-0125')).toBe('+19135550125');
    expect(toE164('9135550125')).toBe('+19135550125');
    expect(toE164('1-913-555-0125')).toBe('+19135550125');
    expect(toE164('+19135550125')).toBe('+19135550125');
    expect(toE164('555-0125')).toBeNull();
  });

  it('a reply finds a contact whose number was typed with punctuation', () => {
    expect(typedForms('+19135550125')).toContain('(913) 555-0125');
    expect(typedForms('+19135550125')).toContain('9135550125');
  });
});

describe('what a text means', () => {
  it('every carrier opt-out keyword is a STOP', () => {
    for (const word of ['STOP', 'stop', 'Unsubscribe', 'CANCEL', 'end', 'QUIT', 'STOPALL', 'REVOKE', 'OPTOUT', 'Stop.']) {
      expect(classifyInbound(word)).toBe('stop');
    }
  });

  it("Twilio's own reading wins when it gives one", () => {
    expect(classifyInbound('arrêt', 'STOP')).toBe('stop');
  });

  it('HELP is help, and anything else is a reply', () => {
    expect(classifyInbound('help')).toBe('help');
    expect(classifyInbound('Tuesday at 3 works')).toBe('reply');
    expect(classifyInbound('Please stop by Tuesday')).toBe('reply');
  });
});

/** Enough of OrgDb for recordInbound, recording what it was asked to do. */
function fakeDb(contact: { id: string; first_name: string | null; phone: string } | null) {
  const inserted: Record<string, unknown>[] = [];
  const updated: { id: string; patch: Record<string, unknown> }[] = [];
  const chain = (rows: unknown[]) => {
    const c: Record<string, unknown> = {};
    for (const m of ['in', 'not', 'order', 'limit', 'eq']) c[m] = () => c;
    c.then = (resolve: (v: unknown) => void) => resolve({ data: rows, error: null });
    return c;
  };
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    async selectOne() {
      return null; // not seen before
    },
    scoped: () => chain(contact ? [contact] : []),
    async insert(_table: string, row: Record<string, unknown>) {
      inserted.push(row);
      return { id: 'm1' };
    },
    async selectMany() {
      return [{ id: 'enrol-1' }];
    },
    async update(_table: string, id: string, patch: Record<string, unknown>) {
      updated.push({ id, patch });
    },
  } as unknown as OrgDb;
  return { db, inserted, updated };
}

const alerts: OwnerAlert[] = [];
const notify = async (_d: unknown, alert: OwnerAlert): Promise<SendResult> => {
  alerts.push(alert);
  return { status: 'simulated', providerId: 'x' };
};
const deps = { provider: {} as never, notify };
const lead = { id: '22222222-2222-4222-8222-222222222222', first_name: 'Sarah', phone: '(913) 555-0125' };

describe('recording it', () => {
  it('STOP is recorded so the send gate reads it, and the follow-up ends', async () => {
    const { db, inserted, updated } = fakeDb(lead);
    const out = await recordInbound(db, deps, { from: '+19135550125', body: 'STOP', messageSid: 'SM1' });
    expect(out).toMatchObject({ recorded: true, optedOut: true, stopped: 1 });
    expect(inserted[0]).toMatchObject({ direction: 'in', body: 'STOP', provider_id: 'SM1' });
    expect(updated[0]).toEqual({ id: 'enrol-1', patch: { status: 'stopped' } });
  });

  it('an opt-out word the gate would not recognise is recorded as STOP, with what they wrote', async () => {
    const { db, inserted } = fakeDb(lead);
    await recordInbound(db, deps, { from: '+19135550125', body: 'Unsubscribe', messageSid: 'SM2' });
    expect(String(inserted[0]!.body)).toBe('STOP (replied "Unsubscribe")');
  });

  it('a reply ends the follow-up and tells the agent who said what', async () => {
    alerts.length = 0;
    const { db, updated } = fakeDb(lead);
    const out = await recordInbound(db, deps, { from: '+19135550125', body: 'Tuesday at 3 works', messageSid: 'SM3' });
    expect(out).toMatchObject({ recorded: true, stopped: 1, alert: 'simulated' });
    expect(updated).toHaveLength(1);
    expect(alerts[0]!.body).toContain('Sarah replied: "Tuesday at 3 works"');
    expect(alerts[0]!.idempotencyKey).toBe('reply:SM3');
    expect(alerts[0]!.body.length).toBeLessThanOrEqual(320);
  });

  it('HELP is recorded and changes nothing', async () => {
    alerts.length = 0;
    const { db, updated } = fakeDb(lead);
    await recordInbound(db, deps, { from: '+19135550125', body: 'HELP', messageSid: 'SM4' });
    expect(updated).toHaveLength(0);
    expect(alerts).toHaveLength(0);
  });

  it('a number no contact has is left alone', async () => {
    const { db, inserted } = fakeDb(null);
    const out = await recordInbound(db, deps, { from: '+15550000000', body: 'hi', messageSid: 'SM5' });
    expect(out).toMatchObject({ recorded: false });
    expect(inserted).toHaveLength(0);
  });
});

describe('the agent texting STOP to their alerts', () => {
  it('ends their own text alerts', async () => {
    const updated: Record<string, unknown>[] = [];
    const empty = () => {
      const c: Record<string, unknown> = {};
      for (const m of ['in', 'not', 'order', 'limit', 'eq']) c[m] = () => c;
      c.then = (resolve: (v: unknown) => void) => resolve({ data: [], error: null });
      return c;
    };
    const db = {
      orgId: '11111111-1111-4111-8111-111111111111',
      async selectOne(table: string) {
        return table === 'notification_settings' ? { id: 'ns1', phone: '(913) 555-0125' } : null;
      },
      scoped: () => empty(),
      async update(_t: string, _id: string, patch: Record<string, unknown>) {
        updated.push(patch);
      },
    } as unknown as OrgDb;
    const out = await recordInbound(db, deps, { from: '+19135550125', body: 'STOP', messageSid: 'SM9' });
    expect(out).toMatchObject({ recorded: true, optedOut: true });
    expect(updated[0]!.opted_out_at).toBeTruthy();
  });
});
