import { describe, expect, it } from 'vitest';
import { TwilioError, TwilioProvider } from '../packages/messaging/src/providers/twilio.js';
import type { OutboundMessage } from '../packages/shared/src/index.js';

/**
 * The Twilio provider.
 *
 * No request in this file has ever reached Twilio, and nothing here pretends
 * otherwise. What it does prove is the half that does not need an account: the
 * URL, the auth header, the encoding, and what happens to each kind of failure.
 * Those are the things that are wrong silently — a sample list that sends one
 * sample, an error whose Twilio code is thrown away, a status nobody
 * recognised that reads as permission to send.
 *
 * The half it cannot prove is whether Twilio accepts these bodies. That needs
 * credentials and a real submission.
 */

const ACCOUNT = 'AC00000000000000000000000000000000';
const TOKEN = 'test-token';

interface Captured {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** A fetch that records the request and answers with what a test wants. */
function stubFetch(
  reply: { status?: number; body?: unknown; text?: string } = {},
): { calls: Captured[]; impl: typeof fetch } {
  const calls: Captured[] = [];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ''),
    });
    const text = reply.text ?? JSON.stringify(reply.body ?? {});
    return {
      ok: (reply.status ?? 200) < 400,
      status: reply.status ?? 200,
      async text() {
        return text;
      },
    } as Response;
  }) as unknown as typeof fetch;
  return { calls, impl };
}

const ids = {
  messagingServiceSid: 'MG00000000000000000000000000000000',
  customerProfileSid: 'BU00000000000000000000000000000000',
};

const provider = (fetchImpl: typeof fetch, resolve: unknown = ids) =>
  new TwilioProvider({
    accountSid: ACCOUNT,
    authToken: TOKEN,
    resolveOrg: async () => resolve as never,
    fetchImpl,
  });

const message: OutboundMessage = {
  orgId: '11111111-1111-4111-8111-111111111111',
  contactId: '22222222-2222-4222-8222-222222222222',
  to: '+15551234567',
  body: 'Hi Marcus, following up on your enquiry.',
  kind: 'marketing',
  idempotencyKey: 'e1:0',
};

describe('it refuses to exist half-configured', () => {
  it('will not construct without credentials', () => {
    // A provider that looks configured and refuses every message at 3am is
    // worse than one that refuses to be built.
    expect(
      () => new TwilioProvider({ accountSid: '', authToken: '', resolveOrg: async () => null }),
    ).toThrow(/TWILIO_ACCOUNT_SID/);
  });
});

describe('sending', () => {
  it('posts to the account messages endpoint with basic auth', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'SM123' } });
    const out = await provider(impl).send(message);

    expect(out).toEqual({ providerId: 'SM123', simulated: false });
    expect(calls[0]!.url).toBe(
      `https://api.twilio.com/2010-04-01/Accounts/${ACCOUNT}/Messages.json`,
    );
    expect(calls[0]!.method).toBe('POST');

    const expected = Buffer.from(`${ACCOUNT}:${TOKEN}`, 'utf8').toString('base64');
    expect(calls[0]!.headers.Authorization).toBe(`Basic ${expected}`);
    expect(calls[0]!.headers['content-type']).toBe('application/x-www-form-urlencoded');
  });

  it('sends through the Messaging Service, not a bare number', async () => {
    // The Messaging Service carries the campaign, and it is what lets numbers
    // be swapped later without touching the registration.
    const { calls, impl } = stubFetch({ body: { sid: 'SM123' } });
    await provider(impl).send(message);

    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get('MessagingServiceSid')).toBe(ids.messagingServiceSid);
    expect(body.get('From')).toBeNull();
    expect(body.get('To')).toBe('+15551234567');
    expect(body.get('Body')).toBe(message.body);
  });

  it('refuses when the org has no approved registration behind it', async () => {
    const { calls, impl } = stubFetch();
    await expect(provider(impl, null).send(message)).rejects.toThrow(/no Messaging Service/i);
    // Nothing was attempted. A send with no registration is not a request to make.
    expect(calls).toHaveLength(0);
  });
});

describe('errors keep the part that identifies them', () => {
  it('carries the Twilio code, not just the HTTP status', async () => {
    // 21610 is "recipient has opted out". The code is worth more than the
    // status, and reporting "request failed" is the difference between a
    // fixable problem and an afternoon.
    const { impl } = stubFetch({
      status: 400,
      body: { code: 21610, message: 'Attempt to send to unsubscribed recipient' },
    });

    await expect(provider(impl).send(message)).rejects.toThrow(TwilioError);
    await expect(provider(impl).send(message)).rejects.toMatchObject({
      step: 'send',
      status: 400,
      code: 21610,
    });
  });

  it('says which step failed, because registration is several', async () => {
    const { impl } = stubFetch({ status: 500, body: { message: 'upstream' } });
    await expect(
      provider(impl).submitRegistration({ brand: {}, campaign: {}, ids }),
    ).rejects.toMatchObject({ step: 'createBrand' });
  });

  it('reports a non-JSON body rather than crashing on it', async () => {
    // An HTML outage page or a proxy response. The body is the useful thing.
    const { impl } = stubFetch({ status: 502, text: '<html>Bad Gateway</html>' });
    await expect(provider(impl).send(message)).rejects.toThrow(/non-JSON response/);
  });
});

describe('registration', () => {
  it('will not build a brand without a verified profile', async () => {
    // Business identity verification is documents and an attested contact. A
    // brand built on an unverified profile is a rejection, and a rejection is
    // a carrier review cycle the client pays for.
    const { calls, impl } = stubFetch();
    await expect(
      provider(impl).submitRegistration({ brand: {}, campaign: {}, ids: {} }),
    ).rejects.toThrow(/no verified Twilio customer profile/i);
    expect(calls).toHaveLength(0);
  });

  it('registers a sole proprietor as a sole proprietor', async () => {
    /**
     * Both directions of getting this wrong cost something real. Registering a
     * sole proprietor as standard is a rejection; registering a standard brand
     * as sole proprietor caps it near 3,000 segments a day and stays that way.
     */
    const { calls, impl } = stubFetch({ body: { sid: 'BN1', campaign_status: 'IN_PROGRESS' } });
    await provider(impl).submitRegistration({
      brand: { entityType: 'sole_proprietor' },
      campaign: { description: 'd', optInDescription: 'o', sampleMessages: ['a', 'b'] },
      ids,
    });

    const brandBody = new URLSearchParams(calls[0]!.body);
    expect(brandBody.get('BrandType')).toBe('SOLE_PROPRIETOR');
  });

  it('does not mark an LLC as a sole proprietor', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'BN1' } });
    await provider(impl).submitRegistration({
      brand: { entityType: 'llc', ein: '88-1234567' },
      campaign: { description: 'd', optInDescription: 'o', sampleMessages: ['a', 'b'] },
      ids,
    });
    expect(new URLSearchParams(calls[0]!.body).get('BrandType')).toBeNull();
  });

  it('sends every sample, not just the first', async () => {
    // MessageSamples is a repeated parameter. Treating it as a single field
    // sends one sample and drops the rest, and a campaign reviewed on one
    // sample is reviewed on less than the programme.
    const { calls, impl } = stubFetch({ body: { sid: 'X' } });
    await provider(impl).submitRegistration({
      brand: { entityType: 'llc' },
      campaign: {
        description: 'd',
        optInDescription: 'o',
        sampleMessages: ['one', 'two', 'three'],
      },
      ids,
    });

    const campaignBody = new URLSearchParams(calls[1]!.body);
    expect(campaignBody.getAll('MessageSamples')).toEqual(['one', 'two', 'three']);
  });

  it('keeps the brand when there is no service to attach a campaign to', async () => {
    // A brand is reviewed once and is reusable. Telling the operator it exists
    // stops them creating a second one.
    const { impl } = stubFetch({ body: { sid: 'BN9' } });
    await expect(
      provider(impl).submitRegistration({
        brand: { entityType: 'llc' },
        campaign: {},
        ids: { customerProfileSid: ids.customerProfileSid },
      }),
    ).rejects.toThrow(/BN9 was created[\s\S]*does not need creating twice/i);
  });
});

describe('a status nobody recognised is not permission to send', () => {
  it('reads an unknown campaign status as pending', async () => {
    // The worst possible default would be treating a new Twilio state as
    // approved. This is the one that has to fail closed.
    const { impl } = stubFetch({ body: { campaign_status: 'SOMETHING_NEW' } });
    expect(await provider(impl).campaignStatus('org')).toBe('pending');
  });

  it('reads VERIFIED as approved and FAILED as rejected', async () => {
    const verified = stubFetch({ body: { campaign_status: 'VERIFIED' } });
    expect(await provider(verified.impl).campaignStatus('org')).toBe('approved');

    const failed = stubFetch({ body: { campaign_status: 'FAILED' } });
    expect(await provider(failed.impl).campaignStatus('org')).toBe('rejected');
  });

  it('reads no registration at all as none, without calling out', async () => {
    const { calls, impl } = stubFetch();
    expect(await provider(impl, null).campaignStatus('org')).toBe('none');
    expect(calls).toHaveLength(0);
  });
});
