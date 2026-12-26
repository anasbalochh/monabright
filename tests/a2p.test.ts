import { describe, expect, it } from 'vitest';
import {
  campaignSamples,
  canRegister,
  claimedTier,
  expectedTier,
  hasEin,
  messageFlow,
  registrationGaps,
  registrationKind,
} from '../packages/shared/src/a2p.js';
import { catalog } from '../packages/blocks/src/executor.js';

/**
 * A2P 10DLC registration.
 *
 * The step that decides whether any of the rest of this product can actually
 * deliver a message. Until it existed, `orgs.campaign_status` was 'none' on
 * every row and nothing in the product could change it — sequences were
 * provisioned, alerts were wired, triggers fired, and every message would have
 * been refused at the gate.
 *
 * What is pinned here is mostly about cost. Carrier review takes one to three
 * weeks, so a submission that goes out incomplete comes back three weeks later
 * and the client has lost three weeks to something knowable on day one.
 */

const COMPLETE = {
  legalName: 'Hill Financial Services LLC',
  entityType: 'llc',
  ein: '88-1234567',
  addressLine1: '412 Oak Street',
  city: 'Dallas',
  state: 'TX',
  postalCode: '75201',
  website: 'https://hillfinancial.example.com',
  contactName: 'Marcus Hill',
  email: 'marcus@hillfinancial.example.com',
  phone: '+12145550101',
  consentText:
    'By ticking this box you agree to receive text messages. Message frequency varies. ' +
    'Message and data rates may apply. Reply STOP to opt out or HELP for help. ' +
    'Your information will never be shared or sold.',
  privacyUrl: 'https://app.example.com/f/abcd/privacy',
  termsUrl: 'https://app.example.com/f/abcd/terms',
  sampleMessages: ['Hi Marcus, following up on your enquiry.', 'Still happy to help when you are ready.'],
};

describe('a submission is checked before it costs three weeks', () => {
  it('passes a complete one', () => {
    expect(registrationGaps(COMPLETE)).toEqual([]);
    expect(canRegister(COMPLETE)).toBe(true);
  });

  it('reports every problem at once, not the first', () => {
    // An owner who fixes one thing, resubmits, and is told about the next one
    // is an owner losing weeks one at a time.
    const gaps = registrationGaps({ ...COMPLETE, website: null, city: null, contactName: null });
    expect(gaps).toHaveLength(3);
    expect(gaps.map((g) => g.field).sort()).toEqual(['city', 'contactName', 'website']);
  });

  it('separates what the owner must supply from what has to be built', () => {
    const gaps = registrationGaps({ ...COMPLETE, website: null, privacyUrl: null });
    expect(gaps.find((g) => g.field === 'website')?.blocks).toBe('owner');
    expect(gaps.find((g) => g.field === 'privacyUrl')?.blocks).toBe('build');
  });

  it('says why a website is needed, because that is the surprising one', () => {
    const [gap] = registrationGaps({ ...COMPLETE, website: null });
    expect(gap!.says).toMatch(/carrier opens it/i);
    expect(gap!.says).toMatch(/not a substitute/i);
  });
});

describe('the sole proprietor exception', () => {
  it('does not demand an EIN from one', () => {
    // Most WFG agents are sole proprietors. Requiring an EIN would block the
    // people this product is for — and the Sole Proprietor brand is exactly
    // why the whole thing is designed around a 3,000 segment ceiling.
    const gaps = registrationGaps({ ...COMPLETE, entityType: 'sole_proprietor', ein: undefined });
    expect(gaps).toEqual([]);
  });

  it('does demand one from an LLC', () => {
    const gaps = registrationGaps({ ...COMPLETE, entityType: 'llc', ein: undefined });
    expect(gaps.map((g) => g.field)).toEqual(['ein']);
  });

  it('expects the tier that entity type actually gets', () => {
    expect(expectedTier('sole_proprietor', false)).toBe('sole_proprietor');
    // Twilio: anyone with an EIN registers as (Low-Volume) Standard, a sole
    // proprietor who has one included.
    expect(expectedTier('sole_proprietor', true)).toBe('low_volume_standard');
    expect(expectedTier('llc', true)).toBe('low_volume_standard');
    // An LLC with no EIN is not a standard brand, it is a stuck registration.
    expect(expectedTier('llc', false)).toBe('unregistered');
  });

  it('decides the registration kind by the EIN, as Twilio does', () => {
    expect(registrationKind('sole_proprietor', null)).toBe('sole_proprietor');
    expect(registrationKind('sole_proprietor', '')).toBe('sole_proprietor');
    expect(registrationKind('sole_proprietor', '88-1234567')).toBe('low_volume');
    expect(registrationKind('llc', '881234567')).toBe('low_volume');
    // Never "unregistered" for sizing: that tier allows nothing.
    expect(claimedTier('llc', null)).toBe('low_volume_standard');
    expect(claimedTier('sole_proprietor', undefined)).toBe('sole_proprietor');
    expect(hasEin('12-345')).toBe(false);
  });
});

describe('the clause check is the same one everywhere', () => {
  it('catches consent wording a carrier would refuse', () => {
    // The single most common rejection, and entirely avoidable: the opt-in
    // box, the Privacy Policy and the Terms have to carry the same clauses,
    // and the same list gates all three.
    const gaps = registrationGaps({
      ...COMPLETE,
      consentText: 'By ticking this box you agree to receive text messages.',
    });
    expect(gaps.length).toBeGreaterThan(0);
    expect(gaps.every((g) => g.field === 'consentText')).toBe(true);
    expect(gaps.map((g) => g.says).join(' ')).toMatch(/STOP/);
  });
});

describe('what a campaign is reviewed on', () => {
  const facts = {
    formUrl: 'https://app.example.com/f/abcd',
    marketingText: COMPLETE.consentText,
    transactionalText: 'Texts about your appointments.',
    privacyUrl: COMPLETE.privacyUrl,
    termsUrl: COMPLETE.termsUrl,
  };

  it('cuts the Builder’s sentences, never a fact, to stay inside Twilio’s limit', () => {
    const flow = messageFlow({ ...facts, description: 'They ask for help on our site. '.repeat(120) });
    expect(flow.length).toBeLessThanOrEqual(2048);
    expect(flow).toContain(facts.marketingText);
    expect(flow.endsWith(facts.termsUrl)).toBe(true);
  });

  it('shows merge fields in square brackets, as Twilio asks, and leaves out what it would refuse', () => {
    expect(
      campaignSamples([
        'Hi {first_name}, this is Sara. Reply STOP to opt out.',
        'Hello {{ first_name }}, a reminder about tomorrow.',
        'Too short',
        'x'.repeat(1025),
      ]),
    ).toEqual(['Hi [first name], this is Sara. Reply STOP to opt out.', 'Hello [first name], a reminder about tomorrow.']);
  });
});

describe('the build action', () => {
  const action = catalog.get('a2p.register')!;

  const input = action.input.parse({
    useCase: 'mixed',
    description: 'Follow-up texts to people who asked a licensed insurance agent about coverage.',
    optInDescription: 'They tick a consent box on the agent contact form, or ask to be texted on a call.',
  });

  const PUBLISHED = [
    { slug: 'consent', name: 'Consent', public_key: null },
    { slug: 'lead-capture', name: 'Lead capture', public_key: 'k7x2m9qa' },
  ];

  const ctx = (
    org: Record<string, unknown> | null,
    steps: unknown[] = [
      { body: 'Hi {first_name}, Marcus from Hill Financial, following up. Reply STOP to opt out.', position: 0 },
      { body: 'Still here when you are ready.', position: 1 },
    ],
    forms: unknown[] = PUBLISHED,
  ) =>
    ({
      orgId: '11111111-1111-4111-8111-111111111111',
      db: {
        async selectOne(table: string) {
          if (table === 'orgs') return org;
          if (table === 'forms') return { slug: 'abcd', consent_text: COMPLETE.consentText };
          return null;
        },
        async selectMany(table: string) {
          // The steps it takes samples from, and the forms it works the
          // policy URL out of. No earlier attempt.
          if (table === 'forms') return forms;
          return table === 'sequence_steps' ? steps : [];
        },
        async insert(_t: string, row: Record<string, unknown>) {
          inserted.push(row);
          return { id: 'reg1' };
        },
        async update() {},
      },
    }) as never;
  let inserted: Record<string, unknown>[] = [];

  const ORG = {
    legal_name: COMPLETE.legalName,
    entity_type: COMPLETE.entityType,
    ein: COMPLETE.ein,
    address_line1: COMPLETE.addressLine1,
    city: COMPLETE.city,
    state: COMPLETE.state,
    postal_code: COMPLETE.postalCode,
    website: COMPLETE.website,
    contact_name: COMPLETE.contactName,
    contact_email: COMPLETE.email,
    contact_phone: COMPLETE.phone,
  };

  it('takes no legal details as arguments', () => {
    // The whole reason: a registrar matches a legal name against tax records
    // character for character, so the model is kept out of that path. Anything
    // it could retype is something it could tidy.
    const fields = Object.keys((action.input as never as { shape: object }).shape);
    expect(fields.sort()).toEqual(['description', 'optInDescription', 'useCase']);
  });

  it('never submits something doomed: it waits, and says what for', async () => {
    // It used to throw, and the whole build was rolled back with it — an owner
    // with no website got no CRM at all. Seen in production. The website is
    // the agent's own to bring; they add it in their CRM when they have one.
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    await action.apply(ctx({ ...ORG, website: null }), input);
    expect(inserted[0]!.status).toBe('blocked');
    expect(String(inserted[0]!.blocked_on)).toMatch(/live website/i);
  });

  it('tells the carriers where the form is and what each box says, whatever the Builder wrote', async () => {
    // Our first campaign was refused for a missing opt-in path (Twilio 30909).
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    await action.apply(ctx(ORG), input);
    const flow = String(inserted[0]!.opt_in_description);
    expect(flow.startsWith(input.optInDescription)).toBe(true);
    expect(flow).toContain('https://app.example.com/f/k7x2m9qa.');
    expect(flow).toMatch(/optional and unticked/);
    expect(flow).toContain(COMPLETE.consentText);
    expect(flow).toContain('https://app.example.com/f/k7x2m9qa/privacy');
    const payload = inserted[0]!.payload as { campaign: { optInDescription: string } };
    expect(payload.campaign.optInDescription).toBe(flow);
  });

  it('keeps the agent’s own website when they have one', async () => {
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    await action.apply(ctx(ORG), input);
    const payload = inserted[0]!.payload as { brand: { website: string } };
    expect(payload.brand.website).toBe(COMPLETE.website);
  });

  it('links the policies at the address they are actually served on', async () => {
    // The pages are found by the form's public key. Built from the slug, both
    // links were dead ("lead-capture" is not a key), and a carrier opens both.
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    await action.apply(ctx(ORG), input);
    expect(inserted[0]!.privacy_url).toBe('https://app.example.com/f/k7x2m9qa/privacy');
    expect(inserted[0]!.terms_url).toBe('https://app.example.com/f/k7x2m9qa/terms');
  });

  it('builds the submission when everything is there', async () => {
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    const effects = await action.apply(ctx(ORG), input);
    expect(effects).toEqual([{ entity: 'a2p_registrations', entityId: 'reg1' }]);
    // Only a draft is ever submitted.
    expect(inserted[0]!.status).toBe('draft');
  });

  it('refuses a policy URL a carrier could not open', async () => {
    /**
     * The failure this catches is one the obvious implementation walks into.
     * A build assembles a policy URL out of a base and a slug; in development
     * that base is localhost; the submission goes out carrying a link that
     * resolves to nothing, and comes back refused three weeks later for a
     * reason nobody saw coming. A reviewer opens every link.
     */
    process.env.PUBLIC_BASE_URL = 'http://localhost:5173';
    inserted = [];
    await action.apply(ctx(ORG), input);
    expect(inserted[0]!.status).toBe('blocked');
    expect(String(inserted[0]!.blocked_on)).toMatch(/not somewhere a carrier can reach/i);
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
  });

  it('tells the owner it is not instant', () => {
    // The expectation that causes the most disappointment if it is not set.
    expect(action.preview(input)).toMatch(/one to three weeks/i);
    expect(action.preview(input)).toMatch(/nothing can send until it clears/i);
  });
});
