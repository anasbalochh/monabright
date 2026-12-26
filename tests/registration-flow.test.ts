import { describe, expect, it } from 'vitest';
import {
  advanceRegistration,
  resendPhoneCode,
  subaccountName,
  type AccountRegistrar,
  type ProfileOutcome,
  type Registrar,
} from '../packages/messaging/src/registration.js';
import {
  acceptTerms,
  allDetails,
  detailFields,
  saveRegistrationDetails,
  TWILIO_CHECK_PREFIX,
} from '../packages/messaging/src/registration-details.js';
import {
  registrationFingerprint,
  reviewRegistration,
  sendForApproval,
} from '../packages/messaging/src/registration-review.js';
import { resumeTexting, suspendTexting } from '../packages/messaging/src/send.js';
import { AGENT_TERMS_TEXT, AGENT_TERMS_VERSION } from '../packages/shared/src/messaging.js';
import { LogProvider } from '../packages/messaging/src/providers/log.js';
import type { OrgDb } from '../packages/db/src/client.js';

/**
 * Carrier registration, one step at a time, the order Twilio enforces.
 *
 * Each agent is registered as their own business, the way GoHighLevel
 * sub-accounts sit under an agency: their own Twilio sub-account under ours,
 * and inside it their own profiles, Messaging Service, brand, campaign and
 * number.
 *
 * Two kinds of registration, by Twilio's rule: an agent with no EIN is a Sole
 * Proprietor (confirmed by a text to their cell, use case SOLE_PROPRIETOR);
 * anyone with an EIN is Low-Volume Standard (use case
 * LOW_VOLUME, secondary vetting skipped).
 *
 * Several steps cost money (brand, campaign vetting, a number every month), so
 * nothing that writes to Twilio runs unless submission is switched on.
 * Checking on a submission already made is free and always runs.
 */

const ORG = '11111111-1111-4111-8111-111111111111';

function fakeDb(registration: Record<string, unknown> | null, org: Record<string, unknown> = {}) {
  const tables: Record<string, Record<string, unknown>[]> = {
    orgs: [{ id: ORG, campaign_status: 'none', contact_phone: '+12145550101', state: 'TX', ...org }],
    a2p_registrations: registration ? [{ id: 'reg1', ...registration }] : [],
    texting_suspensions: [],
    terms_acceptances: [{ id: 'terms1', version: AGENT_TERMS_VERSION }],
    // Approved as it stands, which is where most of these start.
    registration_reviews: registration
      ? [
          {
            id: 'review1',
            registration_id: 'reg1',
            decision: 'approved',
            fingerprint: registrationFingerprint(registration as never),
            decided_at: '2026-12-23T09:00:00Z',
          },
        ]
      : [],
  };
  const db = {
    orgId: ORG,
    async selectOne(table: string, match: Record<string, unknown>) {
      return (
        (tables[table] ?? []).find((row) =>
          Object.entries(match).every(([k, v]) => row[k] === v),
        ) ?? null
      );
    },
    async selectMany(table: string, match: Record<string, unknown>) {
      return (tables[table] ?? []).filter((row) => Object.entries(match).every(([k, v]) => row[k] === v));
    },
    async update(table: string, id: string, patch: Record<string, unknown>) {
      const row = (tables[table] ?? []).find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    async insert(table: string, row: Record<string, unknown>) {
      const id = `${table}-${(tables[table] ??= []).length + 1}`;
      // The one column default these rows rely on.
      tables[table].push({ id, ...(table === 'texting_suspensions' ? { active: true } : {}), ...row });
      return { id };
    },
  } as unknown as OrgDb;
  return { db, tables, reg: () => tables.a2p_registrations![0]!, org: () => tables.orgs![0]! };
}

type Answers = {
  brand?: string;
  campaign?: string;
  reason?: string;
  phoneConfirmed?: boolean;
  starter?: ProfileOutcome;
  bundle?: ProfileOutcome;
  business?: ProfileOutcome;
  corrected?: ProfileOutcome;
  resubmit?: { problem: string };
};

/** A registrar that records each call, and which account it was made in. */
function fakeRegistrar(answers: Answers = {}, failAttachOnce = false) {
  const calls: string[] = [];
  const accounts: string[] = [];
  const seen: Record<string, unknown> = {};
  let attachFailures = failAttachOnce ? 1 : 0;
  const status = (s?: string) => (s ?? 'pending') as 'pending' | 'approved' | 'rejected';
  const account: AccountRegistrar = {
    async createStarterProfile(business) {
      calls.push('createStarterProfile');
      seen.starter = business;
      return answers.starter ?? { sid: 'BU_STARTER' };
    },
    async createSoleProprietorBundle(business, starter) {
      calls.push('createSoleProprietorBundle');
      seen.bundle = { business, starter };
      return answers.bundle ?? { sid: 'BU_SP' };
    },
    async createBusinessProfile(business) {
      calls.push('createBusinessProfile');
      seen.business = business;
      return answers.business ?? { sid: 'BU_BUSINESS' };
    },
    async createBusinessBundle(business, profile) {
      calls.push('createBusinessBundle');
      seen.businessBundle = { business, profile };
      return { sid: 'BU_A2P' };
    },
    async createMessagingService(name) {
      calls.push('createMessagingService');
      seen.serviceName = name;
      return 'MG1';
    },
    async createBrand(input) {
      calls.push('createBrand');
      seen.brand = input;
      return { brandId: 'BN1', status: status(answers.brand), reason: answers.reason };
    },
    async brandReview() {
      calls.push('brandReview');
      return { status: status(answers.brand), reason: answers.reason, phoneConfirmed: answers.phoneConfirmed };
    },
    async correctProfiles(business, profiles) {
      calls.push('correctProfiles');
      seen.corrected = { business, profiles };
      return answers.corrected ?? { sid: profiles.a2pProfileSid };
    },
    async resubmitBrand(brandId) {
      calls.push('resubmitBrand');
      seen.resubmitted = brandId;
      return answers.resubmit ?? null;
    },
    async deleteCampaign(serviceSid, campaignId) {
      calls.push('deleteCampaign');
      seen.deleted = { serviceSid, campaignId };
    },
    async resendPhoneCode(brandId) {
      calls.push('resendPhoneCode');
      seen.resent = brandId;
    },
    async createCampaign(serviceSid, brandId, kind, campaign) {
      calls.push('createCampaign');
      seen.campaign = { serviceSid, brandId, kind, campaign };
      return { campaignId: 'QE1', status: status(answers.campaign) };
    },
    async campaignReview() {
      calls.push('campaignReview');
      return { status: status(answers.campaign), reason: answers.reason };
    },
    async buyNumber(near) {
      calls.push('buyNumber');
      seen.near = near;
      return { sid: 'PN1', phoneNumber: '+12145559999' };
    },
    async attachNumber(serviceSid, numberSid) {
      calls.push('attachNumber');
      if (attachFailures-- > 0) throw new Error('attach failed');
      seen.attach = { serviceSid, numberSid };
    },
  };
  const registrar: Registrar = {
    async openAccount(name) {
      calls.push('openAccount');
      seen.accountName = name;
      return 'AC_AGENT';
    },
    inAccount(sid) {
      accounts.push(sid);
      return account;
    },
  };
  return { registrar, calls, seen, accounts };
}

const PROFILES = { customer_profile_sid: 'BU_CUSTOMER', a2p_profile_sid: 'BU_A2P' };

const CAMPAIGN = {
  useCase: 'mixed',
  description: 'Follow-up texts to people who asked about life insurance.',
  optInDescription: 'Leads tick an optional box on the contact form.',
  sampleMessages: ['Hi Sara, following up on your question.', 'Still happy to help.'],
  privacyUrl: 'https://app.example.com/f/abcd/privacy',
  termsUrl: 'https://app.example.com/f/abcd/terms',
};

/** An LLC with an EIN: Low-Volume Standard. */
const PAYLOAD = { brand: { entityType: 'llc', ein: '88-1234567', legalName: 'Rivera Insurance LLC' }, campaign: CAMPAIGN };

/** No EIN: Sole Proprietor. */
const SOLE = {
  brand: {
    entityType: 'sole_proprietor',
    ein: null,
    legalName: 'Sara Rivera',
    contactName: 'Sara Rivera',
    email: 'sara@example.com',
    phone: '(214) 555-0101',
    addressLine1: '1 Main St',
    city: 'Dallas',
    state: 'TX',
    postalCode: '75201',
    website: 'https://sararivera.example.com',
  },
  campaign: CAMPAIGN,
};

/** An LLC with everything the carriers ask for. */
const EIN = {
  brand: {
    ...SOLE.brand,
    entityType: 'llc',
    ein: '881234567',
    legalName: 'Rivera Insurance LLC',
    contactName: 'Sara De La Rivera',
    website: 'https://riverainsurance.com',
    businessTitle: 'Owner',
    jobPosition: 'CEO',
  },
  campaign: CAMPAIGN,
};

const draft = (extra: Record<string, unknown> = {}) => ({
  status: 'draft',
  brand_id: null,
  campaign_id: null,
  messaging_service_sid: null,
  phone_number_sid: null,
  number_attached_at: null,
  subaccount_sid: null,
  mobile_phone: null,
  phone_code_sent_at: null,
  phone_confirmed_at: null,
  payload: PAYLOAD,
  ...PROFILES,
  ...extra,
});

const soleDraft = (extra: Record<string, unknown> = {}) =>
  draft({ payload: SOLE, customer_profile_sid: null, a2p_profile_sid: null, mobile_phone: '+12145550199', ...extra });

const einDraft = (extra: Record<string, unknown> = {}) =>
  draft({ payload: EIN, customer_profile_sid: null, a2p_profile_sid: null, ...extra });

describe('before anything is sent to a carrier', () => {
  it('spends nothing while submission is switched off', async () => {
    const { db, reg } = fakeDb(draft());
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: false });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/switched off/i);
    expect(reg().status).toBe('draft');
  });

  it('has nothing to do when there is no registration', async () => {
    const { db } = fakeDb(null);
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.ok).toBe(false);
  });

  it('never submits a blocked registration', async () => {
    const { db } = fakeDb(draft({ status: 'blocked' }));
    const { registrar, calls } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
  });

  it('waits for a Sole Proprietor’s cell before touching Twilio at all', async () => {
    const { db } = fakeDb(soleDraft({ mobile_phone: null }));
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/mobile/);
  });
});

describe('the agent’s own sub-account', () => {
  it('opens it under a name tied to the org, so a rerun finds the same one', async () => {
    const { db, reg } = fakeDb(draft());
    const { registrar, seen, accounts } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(seen.accountName).toBe(subaccountName(ORG));
    expect(reg().subaccount_sid).toBe('AC_AGENT');
    expect(accounts).toEqual(['AC_AGENT']);
  });

  it('keeps a sub-account and a service it already has', async () => {
    const { db } = fakeDb(draft({ subaccount_sid: 'AC_KNOWN', messaging_service_sid: 'MG_EXISTING' }));
    const { registrar, calls, accounts } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['createBrand']);
    expect(accounts).toEqual(['AC_KNOWN']);
  });

  it('does every later step in that same sub-account', async () => {
    const { db } = fakeDb(draft({ status: 'pending', subaccount_sid: 'AC_KNOWN', brand_id: 'BN1', campaign_id: 'QE1', messaging_service_sid: 'MG1' }));
    const { registrar, accounts } = fakeRegistrar({ campaign: 'pending' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(accounts).toEqual(['AC_KNOWN']);
  });
});

describe('with an EIN: Low-Volume Standard', () => {
  it('makes the business profile first, one step per run, and buys nothing', async () => {
    const { db, reg } = fakeDb(einDraft());
    const { registrar, calls, seen } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['openAccount', 'createMessagingService', 'createBusinessProfile']);
    expect(reg().customer_profile_sid).toBe('BU_BUSINESS');
    expect(reg().status).toBe('draft');
    expect(out.step).toBe('profile');
    expect(seen.business).toEqual({
      legalName: 'Rivera Insurance LLC',
      entityType: 'llc',
      ein: '88-1234567',
      website: 'https://riverainsurance.com',
      firstName: 'Sara',
      lastName: 'De La Rivera',
      email: 'sara@example.com',
      phone: '+12145550101',
      businessTitle: 'Owner',
      jobPosition: 'CEO',
      street: '1 Main St',
      street2: null,
      city: 'Dallas',
      state: 'TX',
      postalCode: '75201',
    });
  });

  it('then the A2P bundle, tied to that profile, because Twilio asks for two different ones', async () => {
    const { db, reg } = fakeDb(einDraft({ subaccount_sid: 'AC1', messaging_service_sid: 'MG1', customer_profile_sid: 'BU_BUSINESS' }));
    const { registrar, calls, seen } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['createBusinessBundle']);
    expect(seen.businessBundle).toMatchObject({ profile: 'BU_BUSINESS' });
    expect(reg().a2p_profile_sid).toBe('BU_A2P');
  });

  it('holds with Twilio’s own words when it will not accept a business detail', async () => {
    const { db, reg } = fakeDb(einDraft());
    const { registrar, calls } = fakeRegistrar({ business: { problem: 'The website URL is not valid.' } });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).not.toContain('createBrand');
    expect(reg().status).toBe('blocked');
    expect(reg().blocked_on).toBe(`${TWILIO_CHECK_PREFIX}The website URL is not valid.`);
  });

  it('creates the sub-account, the service and the brand, and stops there', async () => {
    const { db, reg, org } = fakeDb(draft());
    const { registrar, calls, seen } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });

    expect(calls).toEqual(['openAccount', 'createMessagingService', 'createBrand']);
    expect(reg().messaging_service_sid).toBe('MG1');
    expect(reg().brand_id).toBe('BN1');
    expect(reg().status).toBe('submitted');
    expect(org().campaign_status).toBe('pending');
    expect(out.ok).toBe(true);
    expect(seen.brand).toEqual({ customerProfileSid: 'BU_CUSTOMER', a2pProfileSid: 'BU_A2P', kind: 'low_volume' });
  });

  it('registers a sole proprietor who has an EIN as Low-Volume Standard, as Twilio requires', async () => {
    const { db } = fakeDb(draft({ payload: { ...PAYLOAD, brand: { entityType: 'sole_proprietor', ein: '88-1234567' } } }));
    const { registrar, seen } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(seen.brand).toMatchObject({ kind: 'low_volume' });
  });

  it('records a brand that failed straight away', async () => {
    const { db, reg, org } = fakeDb(draft());
    const { registrar } = fakeRegistrar({ brand: 'rejected', reason: 'EIN does not match' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(reg().status).toBe('rejected');
    expect(reg().rejection_reason).toMatch(/EIN/);
    expect(org().campaign_status).toBe('rejected');
  });

  it('asks for the LOW_VOLUME campaign once the brand is approved', async () => {
    const { db } = fakeDb(draft({ status: 'submitted', subaccount_sid: 'AC1', brand_id: 'BN1', messaging_service_sid: 'MG1' }));
    const { registrar, seen } = fakeRegistrar({ brand: 'approved' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(seen.campaign).toMatchObject({ kind: 'low_volume' });
  });
});

describe('without an EIN: Sole Proprietor', () => {
  it('makes the Starter Profile first, one step per run', async () => {
    const { db, reg } = fakeDb(soleDraft());
    const { registrar, calls, seen } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['openAccount', 'createMessagingService', 'createStarterProfile']);
    expect(reg().customer_profile_sid).toBe('BU_STARTER');
    expect(out.step).toBe('profile');
    expect(seen.starter).toMatchObject({
      brandName: 'Sara Rivera',
      firstName: 'Sara',
      lastName: 'Rivera',
      email: 'sara@example.com',
      phone: '+12145550101',
      mobile: '+12145550199',
      city: 'Dallas',
    });
  });

  it('then the Sole Proprietor bundle, tied to that profile', async () => {
    const { db, reg } = fakeDb(soleDraft({ subaccount_sid: 'AC1', messaging_service_sid: 'MG1', customer_profile_sid: 'BU_STARTER' }));
    const { registrar, calls, seen } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['createSoleProprietorBundle']);
    expect((seen.bundle as { starter: string }).starter).toBe('BU_STARTER');
    expect(reg().a2p_profile_sid).toBe('BU_SP');
  });

  it('then the brand, as a Sole Proprietor', async () => {
    const { db, reg } = fakeDb(
      soleDraft({ subaccount_sid: 'AC1', messaging_service_sid: 'MG1', customer_profile_sid: 'BU_STARTER', a2p_profile_sid: 'BU_SP' }),
    );
    const { registrar, seen } = fakeRegistrar();
    await advanceRegistration({ db, registrar, submit: true });
    expect(seen.brand).toEqual({ customerProfileSid: 'BU_STARTER', a2pProfileSid: 'BU_SP', kind: 'sole_proprietor' });
    expect(reg().status).toBe('submitted');
  });

  it('holds with Twilio’s own words when it will not accept a detail, before paying for anything', async () => {
    const { db, reg } = fakeDb(soleDraft());
    const { registrar, calls } = fakeRegistrar({ starter: { problem: 'The provided address is not a valid US or Canada address' } });
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).not.toContain('createBrand');
    expect(reg().status).toBe('blocked');
    expect(reg().blocked_on).toBe(`${TWILIO_CHECK_PREFIX}The provided address is not a valid US or Canada address`);
    expect(out.status).toBe('blocked');
  });

  it('waits for a full name, which Twilio needs split in two', async () => {
    const { db, reg } = fakeDb(soleDraft({ payload: { ...SOLE, brand: { ...SOLE.brand, contactName: 'Sara' } } }));
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/contactName/);
    expect(reg().status).toBe('draft');
  });

  describe('once the brand is approved', () => {
    const submitted = (extra: Record<string, unknown> = {}) =>
      soleDraft({
        status: 'submitted',
        subaccount_sid: 'AC1',
        messaging_service_sid: 'MG1',
        customer_profile_sid: 'BU_STARTER',
        a2p_profile_sid: 'BU_SP',
        brand_id: 'BN1',
        ...extra,
      });

    it('waits for the agent to reply YES, and notes when the text went', async () => {
      const at = new Date('2026-12-20T10:00:00Z');
      const { db, reg } = fakeDb(submitted());
      const { registrar, calls } = fakeRegistrar({ brand: 'approved', phoneConfirmed: false });
      const out = await advanceRegistration({ db, registrar, submit: true, now: () => at });
      expect(calls).toEqual(['brandReview']);
      expect(reg().phone_code_sent_at).toBe(at.toISOString());
      expect(reg().status).toBe('submitted');
      expect(out.skipped).toMatch(/reply YES/);
    });

    it('creates the SOLE_PROPRIETOR campaign once they have', async () => {
      const { db, reg } = fakeDb(submitted({ phone_code_sent_at: '2026-12-20T10:00:00Z' }));
      const { registrar, calls, seen } = fakeRegistrar({ brand: 'approved', phoneConfirmed: true });
      await advanceRegistration({ db, registrar, submit: true });
      expect(calls).toEqual(['brandReview', 'createCampaign']);
      expect(seen.campaign).toMatchObject({ kind: 'sole_proprietor', serviceSid: 'MG1', brandId: 'BN1' });
      expect(reg().phone_confirmed_at).toBeTruthy();
      expect(reg().status).toBe('pending');
    });

    it('ends as the Sole Proprietor tier once the number is on', async () => {
      const { db, reg, org } = fakeDb(submitted({ status: 'pending', campaign_id: 'QE1', phone_confirmed_at: '2026-12-20T11:00:00Z' }));
      const { registrar } = fakeRegistrar({ campaign: 'approved' });
      await advanceRegistration({ db, registrar, submit: true });
      expect(reg().assigned_tier).toBe('sole_proprietor');
      expect(org().brand_tier).toBe('sole_proprietor');
    });
  });
});

describe('the details the agent gives in their CRM', () => {
  const asked = (row: Record<string, unknown>) => detailFields(row as never).map((f) => f.key);

  it('asks an agent with an EIN for their title and position, which Sage does not collect', () => {
    const row = einDraft({ payload: { ...EIN, brand: { ...EIN.brand, businessTitle: null, jobPosition: null } } });
    expect(asked(row)).toEqual(['businessTitle', 'jobPosition']);
  });

  it('asks an agent with no EIN for their cell, and offers the phone on file', () => {
    const fields = detailFields(soleDraft({ mobile_phone: null }) as never, '+12145550101');
    expect(fields).toHaveLength(1);
    expect(fields[0]).toMatchObject({ key: 'mobile', value: '+12145550101' });
  });

  it('asks for nothing when nothing is missing, or when Twilio already has it all', () => {
    expect(asked(soleDraft())).toEqual([]);
    expect(asked(einDraft())).toEqual([]);
    expect(asked(draft())).toEqual([]);
  });

  it('saves a cell in E.164', async () => {
    const { db, reg } = fakeDb(soleDraft({ mobile_phone: null }));
    expect(await saveRegistrationDetails(db, { mobile: '(214) 555-0123' })).toEqual({ ok: true });
    expect(reg().mobile_phone).toBe('+12145550123');
    expect(reg().status).toBe('draft');
  });

  it('refuses what a carrier would, in words the agent can act on', async () => {
    const bad: [Record<string, string>, RegExp][] = [
      [{ mobile: '12' }, /mobile number/],
      [{ website: 'localhost:3000' }, /website/],
      [{ website: 'not a site' }, /website/],
      [{ contactName: 'Sara' }, /first and last/],
      [{ postalCode: 'abc' }, /ZIP/],
      [{ state: 'Texas' }, /two-letter/],
    ];
    for (const [typed, says] of bad) {
      const { db } = fakeDb(soleDraft());
      const out = await saveRegistrationDetails(db, typed);
      expect(out).toMatchObject({ ok: false, error: expect.stringMatching(says) });
    }
  });

  it('does not take a page of this product as the agent’s website', async () => {
    const before = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    const { db } = fakeDb(soleDraft());
    expect((await saveRegistrationDetails(db, { website: 'https://app.example.com/f/abcd' })).ok).toBe(false);
    if (before === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = before;
  });

  it('puts a registration that was waiting for a website back in the queue, and the website on the org', async () => {
    const { db, reg, org } = fakeDb(
      soleDraft({
        status: 'blocked',
        blocked_on: 'A live website for the business.',
        payload: { ...SOLE, brand: { ...SOLE.brand, website: null } },
      }),
    );
    expect(asked(reg())).toEqual(['website']);
    await saveRegistrationDetails(db, { website: 'sararivera.com' });
    expect(reg().status).toBe('draft');
    expect(reg().blocked_on).toBeNull();
    expect((reg().payload as typeof SOLE).brand.website).toBe('https://sararivera.com');
    expect(org().website).toBe('https://sararivera.com');
  });

  it('stays on hold while something only a build can supply is missing', async () => {
    const { db, reg } = fakeDb(
      soleDraft({
        status: 'blocked',
        blocked_on: 'A live website for the business.',
        payload: { brand: { ...SOLE.brand, website: null }, campaign: { ...CAMPAIGN, privacyUrl: '' } },
      }),
    );
    await saveRegistrationDetails(db, { website: 'sararivera.com' });
    expect(reg().status).toBe('blocked');
    expect(reg().blocked_on).toMatch(/Privacy Policy/);
  });

  describe('when Twilio refused something', () => {
    const refused = (extra: Record<string, unknown> = {}) =>
      soleDraft({ status: 'blocked', blocked_on: `${TWILIO_CHECK_PREFIX}bad address`, customer_profile_sid: 'BU_OLD', ...extra });

    it('offers every detail on file, because its words do not say which one it means', () => {
      const fields = allDetails(refused() as never);
      expect(fields.map((f) => f.key)).toContain('addressLine1');
      expect(fields.find((f) => f.key === 'city')!.value).toBe('Dallas');
      expect(fields.find((f) => f.key === 'entityType')!.value).toBe('Sole proprietor');
    });

    it('tries again with the corrected detail, in a profile made again', async () => {
      const { db, reg } = fakeDb(refused());
      await saveRegistrationDetails(db, { addressLine1: '2 Main St' });
      expect(reg().status).toBe('draft');
      expect(reg().blocked_on).toBeNull();
      expect(reg().customer_profile_sid).toBeNull();
    });

    it('keeps the first profile when only the cell changed, which is not in it', async () => {
      const { db, reg } = fakeDb(refused());
      await saveRegistrationDetails(db, { mobile: '(214) 555-0123' });
      expect(reg().status).toBe('draft');
      expect(reg().customer_profile_sid).toBe('BU_OLD');
    });

    it('does not go round again with the same details', async () => {
      const { db, reg } = fakeDb(refused());
      const out = await saveRegistrationDetails(db, { addressLine1: '1 Main St', phone: '214-555-0101', addressLine2: '' });
      expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/Nothing was changed/) });
      expect(reg().status).toBe('blocked');
    });
  });

  it('cannot be changed once it has gone to Twilio', async () => {
    const { db } = fakeDb(soleDraft({ a2p_profile_sid: 'BU_SP' }));
    const out = await saveRegistrationDetails(db, { mobile: '(214) 555-0123' });
    expect(out).toMatchObject({ ok: false, error: expect.stringMatching(/already been sent/) });
  });

  it('never lets the form change anything but the details', async () => {
    const { db, reg } = fakeDb(soleDraft());
    await saveRegistrationDetails(db, { city: 'Austin', status: 'approved', brand_id: 'BN9' });
    expect((reg().payload as typeof SOLE).brand.city).toBe('Austin');
    expect(reg().status).toBe('draft');
    expect(reg().brand_id).toBeNull();
  });

  it('lets an agent who got an EIN after all correct that, and asks for what the other kind needs', async () => {
    const { db, reg, org } = fakeDb(soleDraft());
    expect(asked(reg())).not.toContain('ein');
    expect(await saveRegistrationDetails(db, { ein: '88 1234567' })).toEqual({ ok: true });
    expect(asked(reg())).toEqual(['businessTitle', 'jobPosition']);
    expect(org().brand_tier).toBe('low_volume_standard');
    // And an LLC cannot go without one.
    expect(await saveRegistrationDetails(db, { entityType: 'LLC', ein: '' })).toMatchObject({ ok: false });
  });

  it('takes the details in any order, so one they do not have yet holds up none of the others', async () => {
    const brand = { ...SOLE.brand, entityType: 'llc', legalName: 'Rivera Insurance LLC', ein: null, website: null, city: null };
    const { db, reg } = fakeDb(soleDraft({ status: 'blocked', payload: { ...SOLE, brand } }));
    expect(await saveRegistrationDetails(db, { city: 'Austin', businessTitle: 'Owner' })).toEqual({ ok: true });
    expect(asked(reg())).toEqual(['ein', 'jobPosition', 'website']);
  });

  it('lets an agent with no company and no EIN register under their own name, in the campaign too', async () => {
    const { db, reg, org } = fakeDb(
      soleDraft({
        status: 'blocked',
        mobile_phone: null,
        payload: {
          ...SOLE,
          brand: { ...SOLE.brand, entityType: 'llc', legalName: 'Rivera Insurance LLC', ein: null },
          program: { useCase: 'mixed', description: 'Rivera Insurance LLC follows up its own leads.', optInDescription: 'On the form of Rivera Insurance LLC.' },
        },
      }),
    );
    expect(asked(reg())).toContain('ein');
    expect(await saveRegistrationDetails(db, { entityType: 'Sole proprietor', ein: '', legalName: 'Sara Rivera' })).toEqual({ ok: true });
    expect(asked(reg())).toEqual(['mobile']);
    expect(org()).toMatchObject({ entity_type: 'sole_proprietor', legal_name: 'Sara Rivera', brand_tier: 'sole_proprietor' });
    expect((reg().payload as { program: unknown }).program).toEqual({
      useCase: 'mixed', description: 'Sara Rivera follows up its own leads.', optInDescription: 'On the form of Sara Rivera.',
    });
  });

  it('is looked at again when anything changes after it was sent for approval', async () => {
    const { db, reg } = fakeDb(soleDraft({ ready_at: '2026-12-23T09:00:00Z' }));
    await saveRegistrationDetails(db, { city: 'Austin' });
    expect(reg().ready_at).toBeNull();
  });
});

describe('the account terms', () => {
  it('nothing is sent to Twilio until the agent has agreed', async () => {
    const { db, tables } = fakeDb(soleDraft());
    tables.terms_acceptances = [];
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/terms/);

    await acceptTerms(db, { userId: 'u1', ip: '203.0.113.7', userAgent: 'test' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toContain('createStarterProfile');
  });

  it('keeps the exact words, who and from where, once per version', async () => {
    const { db, tables } = fakeDb(null);
    tables.terms_acceptances = [];
    await acceptTerms(db, { userId: 'u1', ip: '203.0.113.7', userAgent: 'test' });
    await acceptTerms(db, { userId: 'u1' });
    expect(tables.terms_acceptances).toHaveLength(1);
    expect(tables.terms_acceptances[0]).toMatchObject({
      version: AGENT_TERMS_VERSION,
      wording: AGENT_TERMS_TEXT,
      user_id: 'u1',
      ip: '203.0.113.7',
    });
    expect(AGENT_TERMS_TEXT).toMatch(/I am responsible/);
  });
});

describe('an agent Monabright AI has paused', () => {
  it('is not moved on, so nothing more is bought for them, until it is lifted', async () => {
    const { db } = fakeDb(draft({ status: 'pending', subaccount_sid: 'AC1', campaign_id: 'QE1', messaging_service_sid: 'MG1' }));
    const { registrar, calls } = fakeRegistrar({ campaign: 'approved' });
    await suspendTexting(db, 'Texts sent without consent', 'admin-1');
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/suspended/);

    await resumeTexting(db, 'admin-1');
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toContain('buyNumber');
  });
});

describe('sending the confirmation text again', () => {
  const waiting = (sentAt: string) =>
    soleDraft({ status: 'submitted', subaccount_sid: 'AC1', brand_id: 'BN1', phone_code_sent_at: sentAt });

  it('asks Twilio for a new one, in the agent’s account', async () => {
    const now = new Date('2026-12-21T10:00:00Z');
    const { db, reg } = fakeDb(waiting('2026-12-20T10:00:00Z'));
    const { registrar, seen, accounts } = fakeRegistrar();
    const out = await resendPhoneCode({ db, registrar, now: () => now });
    expect(out).toEqual({ ok: true });
    expect(seen.resent).toBe('BN1');
    expect(accounts).toEqual(['AC1']);
    expect(reg().phone_code_sent_at).toBe(now.toISOString());
  });

  it('not twice in ten minutes', async () => {
    const { db } = fakeDb(waiting('2026-12-21T09:55:00Z'));
    const { registrar, calls } = fakeRegistrar();
    const out = await resendPhoneCode({ db, registrar, now: () => new Date('2026-12-21T10:00:00Z') });
    expect(out.ok).toBe(false);
    expect(calls).toEqual([]);
  });

  it('not before Twilio has sent the first one', async () => {
    const { db } = fakeDb(soleDraft({ status: 'submitted', brand_id: 'BN1' }));
    const { registrar, calls } = fakeRegistrar();
    expect((await resendPhoneCode({ db, registrar })).ok).toBe(false);
    expect(calls).toEqual([]);
  });
});

describe('the number, once the campaign is approved', () => {
  const pending = (extra: Record<string, unknown> = {}) =>
    draft({ status: 'pending', subaccount_sid: 'AC1', brand_id: 'BN1', campaign_id: 'QE1', messaging_service_sid: 'MG1', ...extra });

  it('only checks while the brand is still in review, even with submission off', async () => {
    const { db, reg } = fakeDb(draft({ status: 'submitted', subaccount_sid: 'AC1', brand_id: 'BN1', messaging_service_sid: 'MG1' }));
    const { registrar, calls } = fakeRegistrar({ brand: 'pending' });
    await advanceRegistration({ db, registrar, submit: false });
    expect(calls).toEqual(['brandReview']);
    expect(reg().status).toBe('submitted');
  });

  it('waits while the campaign is in review', async () => {
    const { db, org } = fakeDb(pending(), { campaign_status: 'pending' });
    const { registrar, calls } = fakeRegistrar({ campaign: 'pending' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['campaignReview']);
    expect(org().campaign_status).toBe('pending');
  });

  it('buys a number near the agent, puts it on their service, and only then allows sending', async () => {
    const { db, reg, org } = fakeDb(pending());
    const { registrar, calls, seen } = fakeRegistrar({ campaign: 'approved' });
    const out = await advanceRegistration({ db, registrar, submit: true });

    expect(calls).toEqual(['campaignReview', 'buyNumber', 'attachNumber']);
    expect(seen.near).toEqual({ areaCode: '214', state: 'TX' });
    expect(seen.attach).toEqual({ serviceSid: 'MG1', numberSid: 'PN1' });
    expect(reg().phone_number).toBe('+12145559999');
    expect(reg().status).toBe('approved');
    expect(reg().assigned_tier).toBe('low_volume_standard');
    expect(org().campaign_status).toBe('approved');
    expect(org().brand_tier).toBe('low_volume_standard');
    expect(out.status).toBe('approved');
  });

  it('never buys a second number when putting the first one on the service failed', async () => {
    const { db, reg, org } = fakeDb(pending());
    const { registrar, calls } = fakeRegistrar({ campaign: 'approved' }, true);

    await expect(advanceRegistration({ db, registrar, submit: true })).rejects.toThrow(/attach failed/);
    expect(reg().phone_number_sid).toBe('PN1');
    expect(org().campaign_status).not.toBe('approved');

    await advanceRegistration({ db, registrar, submit: true });
    expect(calls.filter((c) => c === 'buyNumber')).toHaveLength(1);
    expect(org().campaign_status).toBe('approved');
  });

  it('notes a step that failed on our side, for staff to see, until one goes through', async () => {
    const { db, reg } = fakeDb(pending());
    const { registrar } = fakeRegistrar({ campaign: 'approved' }, true);
    await expect(advanceRegistration({ db, registrar, submit: true })).rejects.toThrow();
    expect(reg()).toMatchObject({ status: 'pending', blocked_on: 'attach failed' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(reg()).toMatchObject({ status: 'approved', blocked_on: null });
  });

  it('does not buy a number while submission is off', async () => {
    const { db, org } = fakeDb(pending());
    const { registrar, calls } = fakeRegistrar({ campaign: 'approved' });
    await advanceRegistration({ db, registrar, submit: false });
    expect(calls).toEqual(['campaignReview']);
    expect(org().campaign_status).not.toBe('approved');
  });

  it('records a rejected campaign and takes permission away', async () => {
    const { db, reg, org } = fakeDb(pending(), { campaign_status: 'pending' });
    const { registrar } = fakeRegistrar({ campaign: 'rejected', reason: 'Opt-in not shown' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(reg().status).toBe('rejected');
    expect(org().campaign_status).toBe('rejected');
  });

  it('leaves an approved registration alone', async () => {
    const { db } = fakeDb(pending({ status: 'approved', number_attached_at: '2026-12-15T00:00:00Z' }));
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/already/i);
  });
});

describe('in development, with no carrier', () => {
  it('goes from draft to approved through the same steps, without the wait', async () => {
    const { db, org } = fakeDb(draft());
    const registrar = new LogProvider('approved');
    for (let i = 0; i < 3; i++) await advanceRegistration({ db, registrar, submit: true });
    expect(org().campaign_status).toBe('approved');
  });

  it('takes a Sole Proprietor through the profiles and the confirmation as well', async () => {
    const { db, org } = fakeDb(soleDraft());
    const registrar = new LogProvider('approved');
    for (let i = 0; i < 5; i++) await advanceRegistration({ db, registrar, submit: true });
    expect(org().campaign_status).toBe('approved');
    expect(org().brand_tier).toBe('sole_proprietor');
  });

  it('can be told to reject', async () => {
    const { db, org } = fakeDb(draft());
    await advanceRegistration({ db, registrar: new LogProvider('rejected'), submit: true });
    expect(org().campaign_status).toBe('rejected');
  });
});

describe('Monabright AI approves each registration first', () => {
  const step = async (db: OrgDb) => {
    const { registrar, calls } = fakeRegistrar();
    const out = await advanceRegistration({ db, registrar, submit: true });
    return { out, calls };
  };
  const waiting = () => {
    const made = fakeDb(soleDraft());
    made.tables.registration_reviews = [];
    return made;
  };

  it('nothing reaches Twilio without it, complete or not', async () => {
    const { db } = waiting();
    const { out, calls } = await step(db);
    expect(calls).toEqual([]);
    expect(out.skipped).toMatch(/approve/);
  });

  it('goes to staff when the agent sends it, and on to Twilio once approved', async () => {
    const { db, reg } = waiting();
    const fingerprint = registrationFingerprint(reg() as never);
    expect(await reviewRegistration(db, { approve: true, fingerprint }, 'staff')).toMatchObject({ ok: false });

    expect(await sendForApproval(db)).toEqual({ ok: true });
    expect((await step(db)).calls).toEqual([]);

    expect(await reviewRegistration(db, { approve: true, fingerprint }, 'staff')).toEqual({ ok: true });
    expect((await step(db)).calls).toContain('createStarterProfile');
  });

  it('is only for the details that were on the screen', async () => {
    const { db, reg } = waiting();
    await sendForApproval(db);
    const seen = registrationFingerprint(reg() as never);
    await reviewRegistration(db, { approve: true, fingerprint: seen }, 'staff');
    // Changed straight in the table, which an org may do to its own row.
    Object.assign(reg(), { payload: { ...SOLE, brand: { ...SOLE.brand, legalName: 'Somebody Else' } } });
    expect((await step(db)).calls).toEqual([]);
    expect(await reviewRegistration(db, { approve: true, fingerprint: seen }, 'staff')).toMatchObject({
      error: expect.stringMatching(/changed something/),
    });
  });

  it('comes back to the agent when staff return it', async () => {
    const { db, reg } = waiting();
    await sendForApproval(db);
    const fingerprint = registrationFingerprint(reg() as never);
    await reviewRegistration(db, { approve: false, note: 'The website is empty.', fingerprint }, 'staff');
    expect(reg().ready_at).toBeNull();
    expect((await step(db)).calls).toEqual([]);
    // The page fixed, nothing on file has to change for it to go again.
    expect(await sendForApproval(db)).toEqual({ ok: true });
  });

  it('cannot be sent half finished, or before the terms are agreed to', async () => {
    const half = fakeDb(soleDraft({ mobile_phone: null }));
    expect(await sendForApproval(half.db)).toMatchObject({ error: expect.stringMatching(/missing/) });
    const unsigned = fakeDb(soleDraft());
    unsigned.tables.terms_acceptances = [];
    expect(await sendForApproval(unsigned.db)).toMatchObject({ error: expect.stringMatching(/terms/) });
    const refused = fakeDb(soleDraft({ status: 'blocked', blocked_on: `${TWILIO_CHECK_PREFIX}bad address` }));
    expect(await sendForApproval(refused.db)).toMatchObject({ error: expect.stringMatching(/Correct/) });
  });
});

describe('after the carriers refused it', () => {
  const TWILIO = {
    brand_id: 'BN1',
    subaccount_sid: 'AC_AGENT',
    messaging_service_sid: 'MG1',
    customer_profile_sid: 'BU_CUSTOMER',
    a2p_profile_sid: 'BU_A2P',
  };
  const badBrand = (extra: Record<string, unknown> = {}) => einDraft({ ...TWILIO, correcting: 'brand', ...extra });

  it('a refused business is corrected inside the same brand, which costs nothing', async () => {
    const { db, reg, org } = fakeDb(badBrand());
    const { registrar, calls, seen } = fakeRegistrar({ brand: 'rejected' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['brandReview', 'correctProfiles', 'resubmitBrand']);
    expect(seen.corrected).toMatchObject({
      business: { registered: { legalName: 'Rivera Insurance LLC' } },
      profiles: { customerProfileSid: 'BU_CUSTOMER', a2pProfileSid: 'BU_A2P' },
    });
    expect(reg()).toMatchObject({ status: 'submitted', brand_id: 'BN1', correcting: null });
    expect(org().campaign_status).toBe('pending');
  });

  it('is not sent a second time when an earlier run already sent it', async () => {
    const { db, reg } = fakeDb(badBrand());
    const { registrar, calls } = fakeRegistrar({ brand: 'pending' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['brandReview']);
    expect(reg().status).toBe('submitted');
  });

  it('holds with Twilio’s words when it takes no more tries', async () => {
    const { db, reg } = fakeDb(badBrand());
    const { registrar } = fakeRegistrar({ brand: 'rejected', resubmit: { problem: 'Too many attempts.' } });
    await advanceRegistration({ db, registrar, submit: true });
    expect(reg()).toMatchObject({ status: 'blocked', blocked_on: `${TWILIO_CHECK_PREFIX}Too many attempts.` });
  });

  it('its details can be changed again, and keep the brand', async () => {
    const { db, reg } = fakeDb(badBrand());
    expect(await saveRegistrationDetails(db, { legalName: 'Rivera Insurance Group LLC' })).toEqual({ ok: true });
    expect(reg()).toMatchObject({ ...TWILIO, correcting: 'brand' });
  });

  it('starts a new brand when it had been registered as the wrong kind', async () => {
    const { db, reg } = fakeDb(badBrand({ mobile_phone: '+12145550199' }));
    await saveRegistrationDetails(db, { entityType: 'Sole proprietor', ein: '' });
    expect(reg()).toMatchObject({ brand_id: null, a2p_profile_sid: null, correcting: null, subaccount_sid: 'AC_AGENT' });
  });

  it('a refused campaign is taken off first, and made again on the approved brand', async () => {
    const { db, reg } = fakeDb(einDraft({ ...TWILIO, campaign_id: 'QE_OLD', correcting: 'campaign' }));
    const { registrar, calls, seen } = fakeRegistrar({ brand: 'approved' });
    await advanceRegistration({ db, registrar, submit: true });
    expect(seen.deleted).toEqual({ serviceSid: 'MG1', campaignId: 'QE_OLD' });
    expect(reg()).toMatchObject({ status: 'submitted', campaign_id: null });
    await advanceRegistration({ db, registrar, submit: true });
    expect(calls).toEqual(['deleteCampaign', 'brandReview', 'createCampaign']);
    expect(reg()).toMatchObject({ status: 'pending', campaign_id: 'QE1' });
  });
});
