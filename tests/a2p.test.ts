import { describe, expect, it } from 'vitest';
import { canRegister, expectedTier, registrationGaps } from '../packages/shared/src/a2p.js';
import { catalog } from '../packages/blocks/src/executor.js';
import { LogProvider } from '../packages/messaging/src/providers/log.js';
import { submitRegistration } from '../packages/messaging/src/registration.js';
import type { OrgDb } from '../packages/db/src/client.js';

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
    expect(expectedTier('llc', true)).toBe('standard');
    // An LLC with no EIN is not a standard brand, it is a stuck registration.
    expect(expectedTier('llc', false)).toBe('unregistered');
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

describe('the build action', () => {
  const action = catalog.get('a2p.register')!;

  const input = action.input.parse({
    useCase: 'mixed',
    description: 'Follow-up texts to people who asked a licensed insurance agent about coverage.',
    optInDescription: 'They tick a consent box on the agent contact form, or ask to be texted on a call.',
  });

  const ctx = (org: Record<string, unknown> | null, steps: unknown[] = [{ body: 'Hi, following up.', position: 0 }, { body: 'Still here when you are.', position: 1 }]) =>
    ({
      orgId: '11111111-1111-4111-8111-111111111111',
      db: {
        async selectOne(table: string) {
          if (table === 'orgs') return org;
          if (table === 'forms') return { slug: 'abcd', consent_text: COMPLETE.consentText };
          return null;
        },
        async selectMany(table: string) {
          // The action reads two tables: the steps it takes samples from, and
          // the forms it works the policy URL out of.
          if (table === 'forms') {
            return [
              { slug: 'consent', name: 'Consent' },
              { slug: 'abcd', name: 'Lead capture' },
            ];
          }
          return steps;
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
    // with no website got no CRM at all. Seen in production.
    process.env.PUBLIC_BASE_URL = 'https://app.example.com';
    inserted = [];
    await action.apply(ctx({ ...ORG, website: null }), input);
    expect(inserted[0]!.status).toBe('blocked');
    expect(String(inserted[0]!.blocked_on)).toMatch(/live website/i);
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

describe('a decision lands where sending reads it', () => {
  function stubDb(registration: Record<string, unknown> | null) {
    const updates: { table: string; patch: Record<string, unknown> }[] = [];
    const db = {
      orgId: '11111111-1111-4111-8111-111111111111',
      async selectOne(_t: string, match: Record<string, unknown>) {
        return match.status === 'draft' ? registration : null;
      },
      async update(table: string, _id: string, patch: Record<string, unknown>) {
        updates.push({ table, patch });
      },
    } as unknown as OrgDb;
    return { db, updates };
  }

  const draft = {
    id: 'reg1',
    status: 'draft',
    brand_id: null,
    campaign_id: null,
    payload: { brand: { entityType: 'sole_proprietor' } },
  };

  it('writes an approval to the org, not only to the registration', async () => {
    /**
     * The failure this prevents: a client registered at the carrier, approved,
     * and still unable to text — every message refused, and a registration
     * record saying everything is fine.
     */
    const { db, updates } = stubDb(draft);
    const out = await submitRegistration({ db, provider: new LogProvider('approved') });

    expect(out.ok).toBe(true);
    expect(out.status).toBe('approved');
    const org = updates.find((u) => u.table === 'orgs');
    expect(org?.patch.campaign_status).toBe('approved');
  });

  it('replaces the claimed tier with the granted one', async () => {
    // Until this moment every sequence was sized against what the owner said
    // their entity type was. This is where a guess becomes a fact.
    const { db, updates } = stubDb(draft);
    await submitRegistration({ db, provider: new LogProvider('approved') });
    expect(updates.find((u) => u.table === 'orgs')?.patch.brand_tier).toBe('sole_proprietor');
  });

  it('does not grant permission while a decision is pending', async () => {
    const { db, updates } = stubDb(draft);
    const out = await submitRegistration({ db, provider: new LogProvider('pending') });
    expect(out.status).toBe('pending');
    expect(updates.find((u) => u.table === 'orgs')?.patch.campaign_status).toBe('pending');
  });

  it('takes permission away on a rejection', async () => {
    const { db, updates } = stubDb(draft);
    await submitRegistration({ db, provider: new LogProvider('rejected') });
    expect(updates.find((u) => u.table === 'orgs')?.patch.campaign_status).toBe('rejected');
    expect(updates.find((u) => u.table === 'a2p_registrations')?.patch.rejection_reason).toBeTruthy();
  });

  it('will not submit twice', async () => {
    // A duplicate brand at a registrar is untangled by a human, not by a
    // retry. There is no draft here, so there is nothing to send.
    const { db, updates } = stubDb(null);
    const out = await submitRegistration({ db, provider: new LogProvider('approved') });
    expect(out.ok).toBe(false);
    expect(out.skipped).toMatch(/no draft registration/i);
    expect(updates).toHaveLength(0);
  });
});
