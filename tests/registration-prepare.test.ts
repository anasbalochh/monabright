import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { prepareRegistration } from '../packages/blocks/src/registration.js';
import { compliantConsent } from '../packages/shared/src/index.js';

/**
 * Preparing a registration outside a build: from the Texting page, and again
 * after the carriers refused one.
 */

const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
type Row = Record<string, any>;
let tables: Record<string, Row[]>;

const db = {
  selectOne: async (table: string, match: Row) =>
    (tables[table] ?? []).find((r) => Object.entries(match).every(([k, v]) => r[k] === v)) ?? null,
  selectMany: async (table: string, match: Row) =>
    (tables[table] ?? []).filter((r) => Object.entries(match).every(([k, v]) => r[k] === v)),
  insert: async (table: string, row: Row) => {
    const id = `${table}-new`;
    (tables[table] ??= []).push({ ...row, id, created_at: '2026-12-23T12:00:00Z' });
    return { id };
  },
  update: async (table: string, id: string, patch: Row) => {
    Object.assign(tables[table]!.find((r) => r.id === id)!, patch);
  },
} as never;

const prepare = () => prepareRegistration(db, ORG);
const attempts = () => tables.a2p_registrations!;
const latest = () => attempts()[attempts().length - 1]!;

const before = process.env.PUBLIC_BASE_URL;
beforeAll(() => {
  process.env.PUBLIC_BASE_URL = 'https://app.example.com';
});
afterAll(() => {
  if (before === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = before;
});

beforeEach(() => {
  tables = {
    orgs: [
      {
        id: ORG,
        legal_name: 'Rivera Insurance LLC',
        entity_type: 'llc',
        ein: '88-1234567',
        address_line1: '1 Main St',
        city: 'Dallas',
        state: 'TX',
        postal_code: '75201',
        website: 'https://riverainsurance.com',
        contact_name: 'Sara Rivera',
        contact_email: 'sara@riverainsurance.com',
        contact_phone: '+12145550101',
      },
    ],
    forms: [
      { slug: 'consent', public_key: null, consent_text: compliantConsent('Rivera Insurance LLC').marketingText },
      { slug: 'lead-capture', public_key: 'k7x2m9qa' },
    ],
    sequences: [
      { id: 'now', active: true },
      { id: 'old', active: false },
    ],
    sequence_steps: [
      { sequence_id: 'now', audience: 'contact', channel: 'sms', position: 0, body: 'Hi {{first_name}}, Sara from Rivera Insurance here.' },
      { sequence_id: 'now', audience: 'contact', channel: 'sms', position: 1, body: 'Still happy to help when you are ready.' },
      { sequence_id: 'now', audience: 'contact', channel: 'email', position: 2, body: 'This one is an email and never a text.' },
      { sequence_id: 'old', audience: 'contact', channel: 'sms', position: 0, body: 'From a follow-up that was replaced.' },
    ],
    a2p_registrations: [],
  };
});

describe('starting one', () => {
  it('is made from what the account has, with nothing asked of a model', async () => {
    expect(await prepare()).toBe('a2p_registrations-new');
    expect(latest()).toMatchObject({ status: 'draft', blocked_on: null, use_case: 'mixed' });
    expect(latest().payload.brand).toMatchObject({ legalName: 'Rivera Insurance LLC', ein: '88-1234567' });
    expect(latest().description).toMatch(/^Rivera Insurance LLC runs a life insurance business/);
    expect(latest().opt_in_description).toContain('https://app.example.com/f/k7x2m9qa');
  });

  it('shows the carriers the texts that go out, not the emails or a replaced follow-up', async () => {
    await prepare();
    expect(latest().payload.campaign.sampleMessages).toEqual([
      'Hi [first name], Sara from Rivera Insurance here.',
      'Still happy to help when you are ready.',
    ]);
  });

  it('waits, and says what for, when the CRM has no texts yet', async () => {
    tables.sequence_steps = [];
    await prepare();
    expect(latest()).toMatchObject({ status: 'blocked', blocked_on: expect.stringMatching(/two real messages/) });
    // The texts built since, looked at again: the same registration, ready.
    tables.sequence_steps = [0, 1].map((position) => ({
      sequence_id: 'now', audience: 'contact', channel: 'sms', position, body: `A follow-up text, number ${position}.`,
    }));
    expect(await prepare()).toBeNull();
    expect(attempts()).toHaveLength(1);
    expect(latest()).toMatchObject({ status: 'draft', blocked_on: null });
  });
});

describe('looked at again', () => {
  it('puts the business name in once it is known', async () => {
    tables.orgs![0]!.legal_name = null;
    await prepare();
    expect(latest().description).toMatch(/^This business runs/);
    tables.orgs![0]!.legal_name = 'Rivera Insurance LLC';
    await prepare();
    expect(latest().description).toMatch(/^Rivera Insurance LLC runs/);
    expect(latest().payload.campaign.description).toBe(latest().description);
  });

  it('keeps what the build wrote about the texts', async () => {
    const program = { useCase: 'customer_care' as const, description: 'As Sage wrote it.', optInDescription: 'On the form.' };
    await prepareRegistration(db, ORG, program);
    await prepare();
    expect(attempts()).toHaveLength(1);
    expect(latest()).toMatchObject({ use_case: 'customer_care', description: 'As Sage wrote it.' });
  });

  it('but not after the carriers refused it', async () => {
    const program = { useCase: 'mixed' as const, description: 'As Sage wrote it.', optInDescription: 'On the form.' };
    await prepareRegistration(db, ORG, program);
    latest().status = 'rejected';
    await prepare();
    expect(latest().description).toMatch(/^Rivera Insurance LLC runs/);
  });
});

describe('one that is already on its way', () => {
  it.each([
    ['sent for approval', { status: 'draft', ready_at: '2026-12-23T09:00:00Z' }],
    ['partly with Twilio', { status: 'draft', a2p_profile_sid: 'BU1' }],
    ['in review', { status: 'submitted' }],
    ['approved', { status: 'approved' }],
  ])('%s: a later build leaves it alone', async (_name, row) => {
    tables.a2p_registrations = [{ id: 'reg1', payload: { brand: { legalName: 'As sent' } }, ...row }];
    expect(await prepare()).toBeNull();
    expect(attempts()).toHaveLength(1);
    expect(latest().payload.brand.legalName).toBe('As sent');
  });
});

describe('trying again after the carriers refused one', () => {
  const refused = (extra: Row = {}): Row => ({
    id: 'reg1',
    status: 'rejected',
    created_at: '2026-12-20T09:00:00Z',
    subaccount_sid: 'AC1',
    messaging_service_sid: 'MG1',
    customer_profile_sid: 'BU_C',
    a2p_profile_sid: 'BU_A',
    brand_id: 'BN1',
    payload: { brand: { legalName: 'Rivera Insurance', entityType: 'llc', ein: '88-1234567', businessTitle: 'Owner', jobPosition: 'CEO' } },
    ...extra,
  });

  it('a refused business: a new attempt on the same brand, to be corrected', async () => {
    tables.a2p_registrations = [refused()];
    await prepare();
    expect(attempts()).toHaveLength(2);
    expect(attempts()[0]!.status).toBe('rejected');
    expect(latest()).toMatchObject({
      status: 'draft', correcting: 'brand', brand_id: 'BN1', customer_profile_sid: 'BU_C', a2p_profile_sid: 'BU_A', subaccount_sid: 'AC1',
    });
    // The current details, and what only the Texting page had asked for.
    expect(latest().payload.brand).toMatchObject({ legalName: 'Rivera Insurance LLC', businessTitle: 'Owner' });
  });

  it('refused messages: the approved business stays word for word', async () => {
    tables.a2p_registrations = [refused({ campaign_id: 'QE1' })];
    await prepare();
    expect(latest()).toMatchObject({ correcting: 'campaign', brand_id: 'BN1', campaign_id: 'QE1', messaging_service_sid: 'MG1' });
    expect(latest().payload.brand.legalName).toBe('Rivera Insurance');
  });

  it('registered as the wrong kind: a new brand, in the same account', async () => {
    tables.a2p_registrations = [refused({ payload: { brand: { entityType: 'sole_proprietor', ein: null } } })];
    await prepare();
    expect(latest()).toMatchObject({ subaccount_sid: 'AC1', messaging_service_sid: 'MG1' });
    expect(latest().brand_id).toBeUndefined();
    expect(latest().correcting).toBeUndefined();
  });

  it('corrects the last refusal, not the first', async () => {
    tables.a2p_registrations = [refused({ id: 'reg2', created_at: '2026-12-22T09:00:00Z', campaign_id: 'QE2' }), refused()];
    await prepare();
    expect(latest()).toMatchObject({ correcting: 'campaign', campaign_id: 'QE2' });
  });
});
