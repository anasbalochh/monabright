import { afterEach, describe, expect, it } from 'vitest';
import {
  ResendEmail,
  localPart,
  readUnsubscribeToken,
  resendConfigured,
  unsubscribeToken,
} from '../packages/messaging/src/providers/resend.js';

/**
 * Email that actually leaves.
 *
 * The owner asked for everything except the text carrier to be real. These
 * pin what each email carries — who it is from, where replies go, the
 * business's address and a working unsubscribe — without sending anything.
 */

const ORG = '11111111-1111-4111-8111-111111111111';
const CONTACT = '22222222-2222-4222-8222-222222222222';
const SECRET = 'test-secret';

const sender = async () => ({
  displayName: 'Sara Mitchell',
  replyTo: 'sara@mitchelllife.com',
  businessName: 'Mitchell Life Group LLC',
  postalAddress: '200 Biscayne Blvd, Miami, FL, 33131',
});

function capture() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ id: 'email_123' }), { status: 200 });
  }) as unknown as typeof fetch;
  return { calls, fetchImpl };
}

const msg = {
  orgId: ORG,
  contactId: CONTACT,
  to: 'olivia@example.com',
  body: 'Hi Olivia,\n\nFollowing up on your enquiry.',
  subject: 'Your coverage question',
  kind: 'marketing' as const,
  idempotencyKey: 'enr1:0',
};

describe('what an email carries', () => {
  it("comes from the owner's name on the platform domain, and replies go to the owner", async () => {
    const { calls, fetchImpl } = capture();
    const email = new ResendEmail({ apiKey: 'k', domain: 'mail.monabright.com', publicBaseUrl: 'https://app.example.com', secret: SECRET, sender, fetchImpl });
    const out = await email.sendEmail(msg);

    expect(out).toEqual({ providerId: 'email_123', simulated: false });
    const sent = JSON.parse(String(calls[0]!.init.body));
    expect(sent.from).toBe('Sara Mitchell <sara-mitchell@mail.monabright.com>');
    expect(sent.reply_to).toBe('sara@mitchelllife.com');
    expect(sent.to).toEqual(['olivia@example.com']);
    expect(sent.subject).toBe('Your coverage question');
  });

  it('carries the business address and an unsubscribe link — CAN-SPAM requires both', async () => {
    const { calls, fetchImpl } = capture();
    await new ResendEmail({ apiKey: 'k', domain: 'mail.monabright.com', publicBaseUrl: 'https://app.example.com/', secret: SECRET, sender, fetchImpl }).sendEmail(msg);
    const sent = JSON.parse(String(calls[0]!.init.body));
    expect(sent.text).toMatch(/Mitchell Life Group LLC/);
    expect(sent.text).toMatch(/200 Biscayne Blvd/);
    expect(sent.text).toMatch(/Unsubscribe: https:\/\/app\.example\.com\/u\//);
    expect(sent.headers['List-Unsubscribe']).toMatch(/^<https:\/\/app\.example\.com\/u\/.+>$/);
  });

  it('a refusal from Resend is an error, never a silent "sent"', async () => {
    const fetchImpl = (async () => new Response('domain not verified', { status: 403 })) as unknown as typeof fetch;
    const email = new ResendEmail({ apiKey: 'k', domain: 'd', publicBaseUrl: 'https://a', secret: SECRET, sender, fetchImpl });
    await expect(email.sendEmail(msg)).rejects.toThrow(/403/);
  });
});

describe('the unsubscribe link', () => {
  it('names the person it was sent to', () => {
    const token = unsubscribeToken(ORG, CONTACT, SECRET);
    expect(readUnsubscribeToken(token, SECRET)).toEqual({ orgId: ORG, contactId: CONTACT });
  });

  it('cannot be made up to unsubscribe somebody else', () => {
    const token = unsubscribeToken(ORG, CONTACT, SECRET);
    const other = '33333333-3333-4333-8333-333333333333';
    const forged = token.replace(CONTACT, other);
    expect(readUnsubscribeToken(forged, SECRET)).toBeNull();
    expect(readUnsubscribeToken(token, 'another-secret')).toBeNull();
  });
});

describe('switching it on', () => {
  const ORIGINAL = { ...process.env };
  afterEach(() => {
    process.env = { ...ORIGINAL };
  });

  it('needs the key, the verified domain, a public URL and a signing secret — all of them', () => {
    const env = { RESEND_API_KEY: 'k', EMAIL_DOMAIN: 'mail.x.com', PUBLIC_BASE_URL: 'https://x.com', INTERNAL_SECRET: 's' };
    expect(resendConfigured(env as never)).toBe(true);
    for (const k of Object.keys(env)) {
      expect(resendConfigured({ ...env, [k]: '' } as never), k).toBe(false);
    }
  });

  it('turns a name into a mailbox', () => {
    expect(localPart('Sara Mitchell')).toBe('sara-mitchell');
    expect(localPart('  José  Núñez ')).toBe('jose-nunez');
    expect(localPart('!!!')).toBe('hello');
  });
});
