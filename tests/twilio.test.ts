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

/** The request that made something. Before it comes a look at what is there already. */
const bought = (calls: Captured[]): Captured => calls.find((c) => c.method === 'POST')!;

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
      provider(impl).inAccount(ACCOUNT).createBrand({ customerProfileSid: 'BU1', a2pProfileSid: 'BU2', kind: 'low_volume' }),
    ).rejects.toMatchObject({ step: 'findBrand' });
  });

  it('reports a non-JSON body rather than crashing on it', async () => {
    // An HTML outage page or a proxy response. The body is the useful thing.
    const { impl } = stubFetch({ status: 502, text: '<html>Bad Gateway</html>' });
    await expect(provider(impl).send(message)).rejects.toThrow(/non-JSON response/);
  });
});

const SUB = 'AC11111111111111111111111111111111';
const SUB_TOKEN = 'sub-token';
const basic = (sid: string, token: string) => `Basic ${Buffer.from(`${sid}:${token}`, 'utf8').toString('base64')}`;

/**
 * A fetch that answers by URL, first match wins, and records every request.
 * Reading a sub-account answers with its token, owned by our main account.
 */
function routedFetch(routes: [RegExp, unknown, number?][]) {
  const calls: Captured[] = [];
  const all: [RegExp, unknown, number?][] = [
    ...routes,
    [new RegExp(`/Accounts/${SUB}\\.json$`), { sid: SUB, auth_token: SUB_TOKEN, owner_account_sid: ACCOUNT }],
  ];
  const impl = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: String(init?.body ?? ''),
    });
    const hit = all.find(([re]) => re.test(String(url)));
    const status = hit?.[2] ?? 200;
    const text = JSON.stringify(hit ? hit[1] : {});
    return { ok: status < 400, status, text: async () => text } as Response;
  }) as unknown as typeof fetch;
  return { calls, impl };
}

describe('each agent in their own sub-account', () => {
  it('finds the sub-account an earlier run made, by its name, instead of making another', async () => {
    const { calls, impl } = routedFetch([
      [/Accounts\.json\?/, { accounts: [{ sid: 'AC_CLOSED', status: 'closed' }, { sid: SUB, status: 'active' }] }],
    ]);
    expect(await provider(impl).openAccount('Sage agent org-1')).toBe(SUB);
    expect(new URL(calls[0]!.url).searchParams.get('FriendlyName')).toBe('Sage agent org-1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers.Authorization).toBe(basic(ACCOUNT, TOKEN));
  });

  it('makes one when there is none, never reusing a closed one', async () => {
    const { calls, impl } = routedFetch([
      [/Accounts\.json\?/, { accounts: [{ sid: 'AC_CLOSED', status: 'closed' }] }],
      [/Accounts\.json$/, { sid: SUB, auth_token: SUB_TOKEN }],
    ]);
    expect(await provider(impl).openAccount('Sage agent org-1')).toBe(SUB);
    expect(calls[1]!.method).toBe('POST');
    expect(calls[1]!.url).toBe('https://api.twilio.com/2010-04-01/Accounts.json');
    expect(new URLSearchParams(calls[1]!.body).get('FriendlyName')).toBe('Sage agent org-1');
  });

  it('works in the sub-account with its own credentials, read once from Twilio', async () => {
    // Twilio: resources on messaging. and trusthub. answer only to the
    // sub-account's own credentials, not to the main account's.
    const { calls, impl } = routedFetch([[/BrandRegistrations\/BN1$/, { status: 'PENDING' }]]);
    const account = provider(impl).inAccount(SUB);
    await account.brandReview('BN1');
    await account.brandReview('BN1');

    expect(calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SUB}.json`);
    expect(calls[0]!.headers.Authorization).toBe(basic(ACCOUNT, TOKEN));
    expect(calls[1]!.headers.Authorization).toBe(basic(SUB, SUB_TOKEN));
    // Read once, then held: three calls, not four.
    expect(calls).toHaveLength(3);
  });

  it('will not borrow the token of an account that is not ours', async () => {
    const { impl } = routedFetch([
      [new RegExp(`/Accounts/${SUB}\\.json$`), { sid: SUB, auth_token: 'x', owner_account_sid: 'AC_SOMEONE_ELSE' }],
    ]);
    await expect(provider(impl).inAccount(SUB).brandReview('BN1')).rejects.toThrow(/not a sub-account of ours/);
  });

  it('sends from the agent’s sub-account, with our main credentials, as Twilio allows for messages', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'SM1' } });
    await provider(impl, { ...ids, accountSid: SUB }).send(message);
    expect(calls[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SUB}/Messages.json`);
    expect(calls[0]!.headers.Authorization).toBe(basic(ACCOUNT, TOKEN));
  });

  it('gives a webhook the token of the account it names, only for our own accounts', async () => {
    const { impl } = routedFetch([]);
    const p = provider(impl);
    expect(await p.authTokenFor(ACCOUNT, async () => false)).toBe(TOKEN);
    expect(await p.authTokenFor(SUB, async () => true)).toBe(SUB_TOKEN);
    expect(await provider(impl).authTokenFor(SUB, async () => false)).toBeNull();
    expect(await p.authTokenFor('not-an-account', async () => true)).toBeNull();
  });
});

describe('registration, step by step', () => {
  const brand = { customerProfileSid: 'BU_CUSTOMER', a2pProfileSid: 'BU_A2P', kind: 'low_volume' as const };
  const main = (impl: typeof fetch) => provider(impl).inAccount(ACCOUNT);

  it('will not build a brand without both verified profiles', async () => {
    // A brand built on an unverified business is a rejection, and a rejection
    // is a carrier review cycle the client pays for.
    const { calls, impl } = stubFetch();
    await expect(main(impl).createBrand({ ...brand, a2pProfileSid: '' })).rejects.toThrow(
      /no verified Customer Profile and A2P profile/i,
    );
    expect(calls).toHaveLength(0);
  });

  it('sends the two profiles as two different bundles, and skips secondary vetting for Low-Volume Standard', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'BN1', status: 'PENDING' } });
    const out = await main(impl).createBrand(brand);
    expect(bought(calls).url).toBe('https://messaging.twilio.com/v1/a2p/BrandRegistrations');
    const body = new URLSearchParams(bought(calls).body);
    expect(body.get('CustomerProfileBundleSid')).toBe('BU_CUSTOMER');
    expect(body.get('A2PProfileBundleSid')).toBe('BU_A2P');
    expect(body.get('BrandType')).toBe('STANDARD');
    expect(body.get('SkipAutomaticSecVet')).toBe('true');
    expect(out).toMatchObject({ brandId: 'BN1', status: 'pending' });
  });

  it('registers a Sole Proprietor as one, with no vetting flag', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'BN1' } });
    await main(impl).createBrand({ ...brand, kind: 'sole_proprietor' });
    const body = new URLSearchParams(bought(calls).body);
    expect(body.get('BrandType')).toBe('SOLE_PROPRIETOR');
    expect(body.get('SkipAutomaticSecVet')).toBeNull();
  });

  it('reads a brand as approved only when Twilio says APPROVED', async () => {
    const review = async (status: string) => {
      const { impl } = stubFetch({ body: { status, failure_reason: 'why' } });
      return main(impl).brandReview('BN1');
    };
    expect((await review('APPROVED')).status).toBe('approved');
    expect(await review('FAILED')).toEqual({ status: 'rejected', reason: 'why' });
    expect((await review('IN_REVIEW')).status).toBe('pending');
    expect((await review('SOMETHING_NEW')).status).toBe('pending');
  });

  it('reads the reply YES from identity_status', async () => {
    const review = async (identity_status: string) => {
      const { impl } = stubFetch({ body: { status: 'APPROVED', identity_status } });
      return (await main(impl).brandReview('BN1')).phoneConfirmed;
    };
    expect(await review('UNVERIFIED')).toBe(false);
    expect(await review('VERIFIED')).toBe(true);
    expect(await review('VETTED_VERIFIED')).toBe(true);
  });

  it('asks for the confirmation text again at Twilio’s own endpoint', async () => {
    const { calls, impl } = stubFetch({ body: { brand_registration_sid: 'BN1' } });
    await main(impl).resendPhoneCode('BN1');
    expect(calls[0]!.url).toBe('https://messaging.twilio.com/v1/a2p/BrandRegistrations/BN1/SmsOtp');
    expect(calls[0]!.method).toBe('POST');
  });

  const campaign = {
    useCase: 'mixed',
    description: 'd',
    optInDescription: 'o',
    sampleMessages: ['one', 'two', 'three'],
    privacyUrl: 'https://app.example.com/f/k/privacy',
    termsUrl: 'https://app.example.com/f/k/terms',
  };

  it('creates the campaign on the agent’s own service, with every sample and both policies', async () => {
    // MessageSamples is a repeated parameter. Treating it as a single field
    // sends one sample and drops the rest.
    const { calls, impl } = stubFetch({ body: { sid: 'QE1', campaign_status: 'PENDING' } });
    const out = await main(impl).createCampaign('MG1', 'BN1', 'low_volume', campaign);
    expect(bought(calls).url).toBe('https://messaging.twilio.com/v1/Services/MG1/Compliance/Usa2p');
    const body = new URLSearchParams(bought(calls).body);
    expect(body.get('BrandRegistrationSid')).toBe('BN1');
    expect(body.getAll('MessageSamples')).toEqual(['one', 'two', 'three']);
    expect(body.get('PrivacyPolicyUrl')).toBe('https://app.example.com/f/k/privacy');
    expect(body.get('TermsAndConditionsUrl')).toBe('https://app.example.com/f/k/terms');
    expect(body.get('UsAppToPersonUsecase')).toBe('LOW_VOLUME');
    expect(out).toEqual({ campaignId: 'QE1', status: 'pending' });
  });

  it('uses the one use case a Sole Proprietor brand is allowed', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'QE1' } });
    await main(impl).createCampaign('MG1', 'BN1', 'sole_proprietor', campaign);
    expect(new URLSearchParams(bought(calls).body).get('UsAppToPersonUsecase')).toBe('SOLE_PROPRIETOR');
  });

  it('reads a campaign as approved only when VERIFIED', async () => {
    const review = async (campaign_status: string) => {
      const { calls, impl } = stubFetch({ body: { campaign_status } });
      const out = await main(impl).campaignReview('MG1', 'QE1');
      expect(calls[0]!.url).toBe('https://messaging.twilio.com/v1/Services/MG1/Compliance/Usa2p/QE1');
      return out.status;
    };
    expect(await review('VERIFIED')).toBe('approved');
    expect(await review('FAILED')).toBe('rejected');
    expect(await review('IN_PROGRESS')).toBe('pending');
    expect(await review('PENDING')).toBe('pending');
  });

  it('gives the agent’s Messaging Service our inbound and status webhooks', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'MG9' } });
    const p = new TwilioProvider({
      accountSid: ACCOUNT,
      authToken: TOKEN,
      resolveOrg: async () => null,
      fetchImpl: impl,
      inboundUrl: 'https://app.example.com/api/twilio/sms',
      statusCallbackUrl: 'https://app.example.com/api/twilio/status',
    });
    expect(await p.inAccount(ACCOUNT).createMessagingService('Hill Financial LLC')).toBe('MG9');
    expect(calls[0]!.url).toBe('https://messaging.twilio.com/v1/Services');
    const body = new URLSearchParams(calls[0]!.body);
    expect(body.get('FriendlyName')).toBe('Hill Financial LLC');
    expect(body.get('InboundRequestUrl')).toBe('https://app.example.com/api/twilio/sms');
    expect(body.get('StatusCallback')).toBe('https://app.example.com/api/twilio/status');
  });

  it('buys a number in the agent’s area code, with SMS, in their own account', async () => {
    const { calls, impl } = routedFetch([
      [/AvailablePhoneNumbers/, { available_phone_numbers: [{ phone_number: '+12145559999' }] }],
      [/IncomingPhoneNumbers/, { sid: 'PN1', phone_number: '+12145559999' }],
    ]);
    const out = await provider(impl).inAccount(SUB).buyNumber({ areaCode: '214', state: 'TX' });
    expect(out).toEqual({ sid: 'PN1', phoneNumber: '+12145559999' });
    const search = new URL(calls.find((c) => c.url.includes('AvailablePhoneNumbers'))!.url);
    expect(search.pathname).toBe(`/2010-04-01/Accounts/${SUB}/AvailablePhoneNumbers/US/Local.json`);
    expect(search.searchParams.get('AreaCode')).toBe('214');
    expect(search.searchParams.get('SmsEnabled')).toBe('true');
    expect(bought(calls).url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SUB}/IncomingPhoneNumbers.json`);
    expect(new URLSearchParams(bought(calls).body).get('PhoneNumber')).toBe('+12145559999');
  });

  it('tries the agent’s state when their area code has nothing, and buys nothing if nothing is found', async () => {
    const calls: string[] = [];
    const impl = (async (url: string) => {
      calls.push(String(url));
      return { ok: true, status: 200, text: async () => '{"available_phone_numbers":[]}' } as Response;
    }) as unknown as typeof fetch;
    await expect(main(impl).buyNumber({ areaCode: '214', state: 'TX' })).rejects.toThrow(/No US local number/);
    expect(new URL(calls[1]!).searchParams.get('InRegion')).toBe('TX');
    expect(calls.every((u) => !u.includes('IncomingPhoneNumbers'))).toBe(true);
  });

  /**
   * The answer to a purchase can be lost: the line drops, or our own save
   * after it fails. The next run used to buy the same thing again.
   */
  describe('looks before it buys, so a lost answer is not a second bill', () => {
    const posts = (calls: Captured[]) => calls.filter((c) => c.method === 'POST');

    it('uses the brand already made from these two profiles', async () => {
      const mine = { sid: 'BN_OLD', status: 'PENDING', customer_profile_bundle_sid: 'BU1', a2p_profile_bundle_sid: 'BU2' };
      const { calls, impl } = routedFetch([
        [/BrandRegistrations\?/, { meta: { key: 'data' }, data: [{ ...mine, sid: 'BN_OTHER', a2p_profile_bundle_sid: 'BU9' }, mine] }],
      ]);
      const out = await provider(impl).inAccount(SUB).createBrand({ customerProfileSid: 'BU1', a2pProfileSid: 'BU2', kind: 'low_volume' });
      expect(out).toMatchObject({ brandId: 'BN_OLD', status: 'pending' });
      expect(posts(calls)).toEqual([]);
    });

    it('uses the campaign already on the service, but not a refused one', async () => {
      const found = (campaign_status: string) =>
        routedFetch([
          [/Usa2p\?/, { meta: { key: 'compliance' }, compliance: [{ sid: 'QE_OLD', brand_registration_sid: 'BN1', campaign_status }] }],
          [/Usa2p$/, { sid: 'QE_NEW', campaign_status: 'PENDING' }],
        ]);
      const waiting = found('IN_PROGRESS');
      expect((await provider(waiting.impl).inAccount(SUB).createCampaign('MG1', 'BN1', 'low_volume', {})).campaignId).toBe('QE_OLD');
      expect(posts(waiting.calls)).toEqual([]);
      const refused = found('FAILED');
      expect((await provider(refused.impl).inAccount(SUB).createCampaign('MG1', 'BN1', 'low_volume', {})).campaignId).toBe('QE_NEW');
    });

    it('uses the number already in the agent’s own account', async () => {
      const { calls, impl } = routedFetch([
        [/IncomingPhoneNumbers\.json\?/, { incoming_phone_numbers: [{ sid: 'PN_OLD', phone_number: '+12145550000' }] }],
      ]);
      expect(await provider(impl).inAccount(SUB).buyNumber({ areaCode: '214', state: 'TX' })).toEqual({ sid: 'PN_OLD', phoneNumber: '+12145550000' });
      expect(posts(calls)).toEqual([]);
    });

    it('never takes a number of ours for an agent whose registration is in our own account', async () => {
      const { impl } = routedFetch([
        [/IncomingPhoneNumbers\.json\?/, { incoming_phone_numbers: [{ sid: 'PN_OURS', phone_number: '+18165550000' }] }],
        [/AvailablePhoneNumbers/, { available_phone_numbers: [{ phone_number: '+12145559999' }] }],
        [/IncomingPhoneNumbers\.json$/, { sid: 'PN_NEW', phone_number: '+12145559999' }],
      ]);
      expect((await main(impl).buyNumber({ areaCode: '214', state: 'TX' })).sid).toBe('PN_NEW');
    });
  });

  it('a number that is on the service already is there, not an error', async () => {
    const taken: [RegExp, unknown, number?] = [/PhoneNumbers$/, { code: 21710, message: 'already in the service' }, 409];
    const there = routedFetch([[/PhoneNumbers\/PN1$/, { sid: 'PN1' }], taken]);
    await expect(provider(there.impl).inAccount(SUB).attachNumber('MG1', 'PN1')).resolves.toBeUndefined();
    const elsewhere = routedFetch([[/PhoneNumbers\/PN1$/, { code: 20404, message: 'not found' }, 404], taken]);
    await expect(provider(elsewhere.impl).inAccount(SUB).attachNumber('MG1', 'PN1')).rejects.toThrow(/already in the service/);
  });

  it('gives up on a request that gets no answer', async () => {
    const signals: unknown[] = [];
    const impl = (async (_url: string, init?: RequestInit) => {
      signals.push(init?.signal);
      return { ok: true, status: 200, text: async () => '{}' } as Response;
    }) as unknown as typeof fetch;
    await main(impl).brandReview('BN1');
    expect(signals[0]).toBeInstanceOf(AbortSignal);
  });

  it('puts the number on the agent’s service', async () => {
    const { calls, impl } = stubFetch({ body: { sid: 'PN1' } });
    await main(impl).attachNumber('MG1', 'PN1');
    expect(calls[0]!.url).toBe('https://messaging.twilio.com/v1/Services/MG1/PhoneNumbers');
    expect(new URLSearchParams(calls[0]!.body).get('PhoneNumberSid')).toBe('PN1');
  });
});

describe('a Sole Proprietor’s profiles, as Twilio’s walkthrough lays them out', () => {
  const PRIMARY = 'BU_PRIMARY_OURS';
  const business = {
    brandName: 'Sara Rivera',
    firstName: 'Sara',
    lastName: 'Rivera',
    email: 'sara@example.com',
    phone: '+12145550101',
    mobile: '+12145550199',
    street: '1 Main St',
    street2: null,
    city: 'Dallas',
    state: 'TX',
    postalCode: '75201',
  };
  const withPrimary = (impl: typeof fetch) =>
    new TwilioProvider({ accountSid: ACCOUNT, authToken: TOKEN, primaryProfileSid: PRIMARY, resolveOrg: async () => null, fetchImpl: impl });

  const starterRoutes = (evaluation: unknown): [RegExp, unknown, number?][] => [
    [/CustomerProfiles$/, { sid: 'BU_STARTER' }],
    [/EndUsers$/, { sid: 'IT_PERSON' }],
    [/Addresses\.json$/, { sid: 'AD_HOME' }],
    [/SupportingDocuments$/, { sid: 'RD_ADDRESS' }],
    [/EntityAssignments$/, { sid: 'BV1' }],
    [/Evaluations$/, evaluation],
    [/CustomerProfiles\/BU_STARTER$/, { sid: 'BU_STARTER', status: 'in-review' }],
  ];

  it('makes the Starter Profile in the agent’s account, ties it to ours, checks it, and submits it', async () => {
    const { calls, impl } = routedFetch(starterRoutes({ status: 'compliant', results: [] }));
    const out = await withPrimary(impl).inAccount(SUB).createStarterProfile(business);
    expect(out).toEqual({ sid: 'BU_STARTER' });

    const posts = calls.filter((c) => c.method === 'POST');
    const at = (re: RegExp) => posts.filter((c) => re.test(c.url));

    const profile = new URLSearchParams(at(/CustomerProfiles$/)[0]!.body);
    expect(profile.get('PolicySid')).toBe('RN806dd6cd175f314e1f96a9727ee271f4');
    expect(profile.get('Email')).toBe('sara@example.com');

    const person = new URLSearchParams(at(/EndUsers$/)[0]!.body);
    expect(person.get('Type')).toBe('starter_customer_profile_information');
    expect(JSON.parse(person.get('Attributes')!)).toEqual({
      first_name: 'Sara',
      last_name: 'Rivera',
      email: 'sara@example.com',
      phone_number: '+12145550101',
    });

    expect(at(/Addresses\.json$/)[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SUB}/Addresses.json`);
    const address = new URLSearchParams(at(/Addresses\.json$/)[0]!.body);
    expect(address.get('IsoCountry')).toBe('US');
    expect(address.get('Region')).toBe('TX');

    const doc = new URLSearchParams(at(/SupportingDocuments$/)[0]!.body);
    expect(doc.get('Type')).toBe('customer_profile_address');
    expect(JSON.parse(doc.get('Attributes')!)).toEqual({ address_sids: 'AD_HOME' });

    expect(at(/EntityAssignments$/).map((c) => new URLSearchParams(c.body).get('ObjectSid'))).toEqual([
      'IT_PERSON',
      'RD_ADDRESS',
      PRIMARY,
    ]);
    expect(new URLSearchParams(at(/CustomerProfiles\/BU_STARTER$/)[0]!.body).get('Status')).toBe('pending-review');
    // Everything on trusthub. went with the agent's own credentials.
    expect(posts.filter((c) => c.url.includes('trusthub')).every((c) => c.headers.Authorization === basic(SUB, SUB_TOKEN))).toBe(true);
  });

  it('does not submit a profile Twilio’s check calls noncompliant, and says why', async () => {
    const { calls, impl } = routedFetch(
      starterRoutes({
        status: 'noncompliant',
        results: [{ passed: false, invalid: [{ failure_reason: 'The Last Name is missing.' }] }],
      }),
    );
    const out = await withPrimary(impl).inAccount(SUB).createStarterProfile(business);
    expect(out).toEqual({ problem: 'The Last Name is missing.' });
    expect(calls.some((c) => /CustomerProfiles\/BU_STARTER$/.test(c.url))).toBe(false);
  });

  describe('and those of a business with an EIN', () => {
    const company = {
      legalName: 'Rivera Insurance LLC',
      entityType: 'llc',
      ein: '88-1234567',
      website: 'https://riverainsurance.com',
      firstName: 'Sara',
      lastName: 'Rivera',
      email: 'sara@riverainsurance.com',
      phone: '+12145550101',
      businessTitle: 'Owner',
      jobPosition: 'CEO',
      street: '1 Main St',
      street2: 'Suite 4',
      city: 'Dallas',
      state: 'TX',
      postalCode: '75201',
    };
    const businessRoutes: [RegExp, unknown, number?][] = [
      [new RegExp(`/CustomerProfiles/${PRIMARY}$`), { sid: PRIMARY, email: 'office@monabright.example.com' }],
      [/CustomerProfiles$/, { sid: 'BU_BUSINESS' }],
      [/TrustProducts$/, { sid: 'BU_A2P' }],
      [/EndUsers$/, { sid: 'IT1' }],
      [/Addresses\.json$/, { sid: 'AD1' }],
      [/SupportingDocuments$/, { sid: 'RD1' }],
      [/EntityAssignments$/, { sid: 'BV1' }],
      [/Evaluations$/, { status: 'compliant' }],
    ];
    const form = (c: Captured) => new URLSearchParams(c.body);

    it('sends the business, the person and the address, under our email and not theirs', async () => {
      const { calls, impl } = routedFetch(businessRoutes);
      const out = await withPrimary(impl).inAccount(SUB).createBusinessProfile(company);
      expect(out).toEqual({ sid: 'BU_BUSINESS' });

      const posts = calls.filter((c) => c.method === 'POST');
      const profile = form(posts.find((c) => /CustomerProfiles$/.test(c.url))!);
      expect(profile.get('PolicySid')).toBe('RNdfbf3fae0e1107f8aded0e7cead80bf5');
      expect(profile.get('Email')).toBe('office@monabright.example.com');

      const users = posts.filter((c) => /EndUsers$/.test(c.url)).map(form);
      expect(users.map((u) => u.get('Type'))).toEqual([
        'customer_profile_business_information',
        'authorized_representative_1',
      ]);
      expect(JSON.parse(users[0]!.get('Attributes')!)).toEqual({
        business_name: 'Rivera Insurance LLC',
        website_url: 'https://riverainsurance.com',
        business_regions_of_operation: 'USA_AND_CANADA',
        business_type: 'Limited Liability Corporation',
        business_registration_identifier: 'EIN',
        business_registration_number: '88-1234567',
        business_identity: 'direct_customer',
        business_industry: 'INSURANCE',
      });
      expect(JSON.parse(users[1]!.get('Attributes')!)).toEqual({
        first_name: 'Sara',
        last_name: 'Rivera',
        email: 'sara@riverainsurance.com',
        phone_number: '+12145550101',
        business_title: 'Owner',
        job_position: 'CEO',
      });
      expect(form(posts.find((c) => /Addresses\.json$/.test(c.url))!).get('StreetSecondary')).toBe('Suite 4');
      expect(posts.filter((c) => /EntityAssignments$/.test(c.url)).map((c) => form(c).get('ObjectSid'))).toEqual([
        'IT1',
        'IT1',
        'RD1',
        PRIMARY,
      ]);
      // Our own profile is read with our credentials, theirs made with theirs.
      expect(calls.find((c) => c.url.endsWith(`/CustomerProfiles/${PRIMARY}`))!.headers.Authorization).toBe(basic(ACCOUNT, TOKEN));
      expect(posts.filter((c) => c.url.includes('trusthub')).every((c) => c.headers.Authorization === basic(SUB, SUB_TOKEN))).toBe(true);
      expect(form(posts.find((c) => /CustomerProfiles\/BU_BUSINESS$/.test(c.url))!).get('Status')).toBe('pending-review');
    });

    it('calls a sole proprietor who has an EIN what Twilio calls them', async () => {
      const { calls, impl } = routedFetch(businessRoutes);
      await withPrimary(impl).inAccount(SUB).createBusinessProfile({ ...company, entityType: 'sole_proprietor' });
      const info = form(calls.find((c) => /EndUsers$/.test(c.url))!);
      expect(JSON.parse(info.get('Attributes')!).business_type).toBe('Sole Proprietorship');
    });

    it('ties the A2P bundle to that profile', async () => {
      const { calls, impl } = routedFetch(businessRoutes);
      const out = await withPrimary(impl).inAccount(SUB).createBusinessBundle(company, 'BU_BUSINESS');
      expect(out).toEqual({ sid: 'BU_A2P' });
      const posts = calls.filter((c) => c.method === 'POST');
      expect(form(posts.find((c) => /TrustProducts$/.test(c.url))!).get('PolicySid')).toBe('RNb0d4771c2c98518d916a3d4cd70a8f8b');
      const info = form(posts.find((c) => /EndUsers$/.test(c.url))!);
      expect(info.get('Type')).toBe('us_a2p_messaging_profile_information');
      expect(JSON.parse(info.get('Attributes')!)).toEqual({ company_type: 'private' });
      expect(posts.filter((c) => /EntityAssignments$/.test(c.url)).map((c) => form(c).get('ObjectSid'))).toEqual(['IT1', 'BU_BUSINESS']);
      expect(form(posts.find((c) => /TrustProducts\/BU_A2P$/.test(c.url))!).get('Status')).toBe('pending-review');
    });
  });

  it('turns a detail Twilio refused into a hold, not a crash', async () => {
    const { impl } = routedFetch([
      [/CustomerProfiles$/, { sid: 'BU_STARTER' }],
      [/EndUsers$/, { sid: 'IT_PERSON' }],
      [/Addresses\.json$/, { code: 21615, message: 'The provided address is not a valid US or Canada address' }, 400],
    ]);
    const out = await withPrimary(impl).inAccount(SUB).createStarterProfile(business);
    expect(out).toEqual({ problem: 'The provided address is not a valid US or Canada address (Twilio 21615)' });
  });

  it('needs our own Primary profile to be configured', async () => {
    const { calls, impl } = routedFetch([]);
    await expect(provider(impl).inAccount(SUB).createStarterProfile(business)).rejects.toThrow(/TWILIO_PRIMARY_PROFILE_SID/);
    expect(calls).toHaveLength(0);
  });

  it('makes the Sole Proprietor bundle with the cell Twilio will text, tied to the Starter Profile', async () => {
    const { calls, impl } = routedFetch([
      [/TrustProducts$/, { sid: 'BU_SP' }],
      [/EndUsers$/, { sid: 'IT_SP' }],
      [/EntityAssignments$/, { sid: 'BV1' }],
      [/Evaluations$/, { status: 'compliant' }],
      [/TrustProducts\/BU_SP$/, { sid: 'BU_SP', status: 'in-review' }],
    ]);
    const out = await withPrimary(impl).inAccount(SUB).createSoleProprietorBundle(business, 'BU_STARTER');
    expect(out).toEqual({ sid: 'BU_SP' });

    const posts = calls.filter((c) => c.method === 'POST');
    expect(new URLSearchParams(posts.find((c) => /TrustProducts$/.test(c.url))!.body).get('PolicySid')).toBe(
      'RN670d5d2e282a6130ae063b234b6019c8',
    );
    const info = new URLSearchParams(posts.find((c) => /EndUsers$/.test(c.url))!.body);
    expect(info.get('Type')).toBe('sole_proprietor_information');
    expect(JSON.parse(info.get('Attributes')!)).toEqual({
      brand_name: 'Sara Rivera',
      vertical: 'INSURANCE',
      mobile_phone_number: '+12145550199',
    });
    expect(
      posts.filter((c) => /EntityAssignments$/.test(c.url)).map((c) => new URLSearchParams(c.body).get('ObjectSid')),
    ).toEqual(['IT_SP', 'BU_STARTER']);
    expect(new URLSearchParams(posts.find((c) => /TrustProducts\/BU_SP$/.test(c.url))!.body).get('Status')).toBe(
      'pending-review',
    );
  });
});

describe('putting right what was refused', () => {
  const SOLE = {
    brandName: 'Sara Rivera', firstName: 'Sara', lastName: 'Rivera', email: 'sara@example.com', phone: '+12145550101',
    mobile: '+12145550199', street: '2 Oak Ave', city: 'Austin', state: 'TX', postalCode: '78701',
  };
  const profiles = { customerProfileSid: 'BU_STARTER', a2pProfileSid: 'BU_SP' };
  const inPlace: [RegExp, unknown, number?][] = [
    [/BU_STARTER\/EntityAssignments/, { results: [{ object_sid: 'IT_PERSON' }, { object_sid: 'RD_ADDRESS' }, { object_sid: 'BU_PRIMARY' }] }],
    [/BU_SP\/EntityAssignments/, { results: [{ object_sid: 'IT_SP' }, { object_sid: 'BU_STARTER' }] }],
    [/EndUsers\/IT_PERSON$/, { type: 'starter_customer_profile_information' }],
    [/EndUsers\/IT_SP$/, { type: 'sole_proprietor_information' }],
    [/SupportingDocuments\/RD_ADDRESS$/, { attributes: { address_sids: 'AD_HOME' } }],
    [/Evaluations$/, { status: 'compliant', results: [] }],
  ];

  it('updates the person, the business and the address where they are, and submits both bundles again', async () => {
    const { calls, impl } = routedFetch(inPlace);
    const out = await provider(impl).inAccount(SUB).correctProfiles({ sole: SOLE as never }, profiles);
    expect(out).toEqual({ sid: 'BU_SP' });
    const posts = calls.filter((c) => c.method === 'POST');
    const sent = (re: RegExp) => new URLSearchParams(posts.find((c) => re.test(c.url))!.body);
    expect(JSON.parse(sent(/EndUsers\/IT_PERSON$/).get('Attributes')!)).toMatchObject({ first_name: 'Sara' });
    expect(JSON.parse(sent(/EndUsers\/IT_SP$/).get('Attributes')!)).toMatchObject({ mobile_phone_number: '+12145550199' });
    const address = sent(/Addresses\/AD_HOME\.json$/);
    expect(address.get('Street')).toBe('2 Oak Ave');
    // An address keeps its country; Twilio does not take one on an update.
    expect(address.get('IsoCountry')).toBeNull();
    expect(sent(/CustomerProfiles\/BU_STARTER$/).get('Status')).toBe('pending-review');
    expect(sent(/TrustProducts\/BU_SP$/).get('Status')).toBe('pending-review');
    // Nothing new is made: a new bundle would be a new brand, paid for again.
    expect(posts.some((c) => /(CustomerProfiles|TrustProducts|EndUsers|Addresses\.json|SupportingDocuments)$/.test(c.url))).toBe(false);
  });

  it('asks for the same brand to be reviewed again, and gives Twilio’s words when it will not', async () => {
    const taken = stubFetch({ body: { sid: 'BN1', status: 'PENDING' } });
    expect(await provider(taken.impl).inAccount(ACCOUNT).resubmitBrand('BN1')).toBeNull();
    expect(taken.calls[0]).toMatchObject({ method: 'POST', url: 'https://messaging.twilio.com/v1/a2p/BrandRegistrations/BN1' });
    const refused = stubFetch({ status: 400, body: { code: 21724, message: 'Too many updates' } });
    expect(await provider(refused.impl).inAccount(ACCOUNT).resubmitBrand('BN1')).toMatchObject({
      problem: expect.stringMatching(/Too many updates/),
    });
  });

  it('removes a refused campaign, and does not mind one already gone', async () => {
    const { calls, impl } = stubFetch({ status: 204, text: '' });
    await provider(impl).inAccount(ACCOUNT).deleteCampaign('MG1', 'QE1');
    expect(calls[0]).toMatchObject({
      method: 'DELETE',
      url: 'https://messaging.twilio.com/v1/Services/MG1/Compliance/Usa2p/QE1',
    });
    const gone = stubFetch({ status: 404, body: { code: 20404, message: 'not found' } });
    await provider(gone.impl).inAccount(ACCOUNT).deleteCampaign('MG1', 'QE1');
    const down = stubFetch({ status: 500, body: { message: 'oops' } });
    await expect(provider(down.impl).inAccount(ACCOUNT).deleteCampaign('MG1', 'QE1')).rejects.toThrow();
  });

  it('gives the reasons for a refusal in words, not as data', async () => {
    const { impl } = stubFetch({
      body: {
        campaign_status: 'FAILED',
        errors: [
          { error_code: 30886, description: 'The call to action is unclear.', fields: ['MESSAGE_FLOW'], url: 'x' },
          { error_code: 30886, description: 'The call to action is unclear.', fields: ['OPT_IN'], url: 'x' },
        ],
      },
    });
    expect(await provider(impl).inAccount(ACCOUNT).campaignReview('MG1', 'QE1')).toEqual({
      status: 'rejected',
      reason: 'The call to action is unclear. (Twilio 30886)',
    });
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
