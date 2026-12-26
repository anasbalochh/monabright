import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Approving a registration, pausing one agent's texting, and the Texting page
 * an agent sees in their CRM.
 *
 * Approving and pausing are Monabright AI's alone: an owner is the highest
 * role an agent has, and it must open none of this, or an agent could approve
 * themselves or lift their own suspension.
 */

const AGENT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const NOBODY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

type Row = Record<string, unknown>;
const tables: Record<string, Row[]> = {};

vi.mock('@monabright/db', async (importOriginal) => {
  const real = await importOriginal<Record<string, unknown>>();
  const handleFor = (orgId: string) => {
    const mine = (table: string, match: Row) =>
      (tables[table] ?? []).filter(
        (r) => (table === 'orgs' ? r.id : r.org_id) === orgId && Object.entries(match).every(([k, v]) => r[k] === v),
      );
    return {
      orgId,
      selectOne: async (table: string, match: Row) => mine(table, match)[0] ?? null,
      selectMany: async (table: string, match: Row) => mine(table, match),
      insert: async (table: string, row: Row) => {
        const id = `${table}-${(tables[table] ??= []).length + 1}`;
        const defaults = table === 'texting_suspensions' ? { active: true, suspended_at: '2026-12-18T10:00:00Z' } : {};
        tables[table].push({ ...defaults, ...row, id, org_id: orgId });
        return { id };
      },
      update: async (table: string, id: string, patch: Row) => {
        Object.assign((tables[table] ?? []).find((r) => r.id === id) ?? {}, patch);
      },
    };
  };
  return {
    ...real,
    withOrg: async (orgId: string, fn: (db: unknown) => unknown) => fn(handleFor(orgId)),
    orgsWaitingForApproval: async () =>
      (tables.a2p_registrations ?? []).filter((r) => r.status === 'draft' && r.ready_at).map((r) => r.org_id),
    registeredAgents: async () =>
      (tables.a2p_registrations ?? []).map((r) => {
        const s = (tables.texting_suspensions ?? []).find((x) => x.org_id === r.org_id && x.active);
        return { orgId: r.org_id, status: r.status, suspended: s ? { reason: s.reason, since: s.suspended_at } : null };
      }),
  };
});

vi.mock('../packages/web/server/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/web/server/auth.js')>();
  const who: Record<string, Row & { capabilities: string[] }> = {
    staff: { userId: 'staff-1', orgId: NOBODY, role: 'owner', capabilities: [], platformAdmin: true },
    agent: { userId: 'agent-1', orgId: AGENT, role: 'owner', capabilities: ['read', 'work_leads', 'edit_messaging'] },
    viewer: { userId: 'viewer-1', orgId: AGENT, role: 'viewer', capabilities: ['read'] },
  };
  return {
    ...real,
    identify: async (token: string) => who[token] ?? null,
    requires: async (headers: Record<string, unknown>, capability: string) => {
      const identity = who[real.bearer(headers)];
      if (!identity) return { ok: false, status: 401, error: 'Sign in to continue.' };
      if (!identity.capabilities.includes(capability)) return { ok: false, status: 403, error: 'not allowed' };
      return { ok: true, identity };
    },
  };
});

/** Websites that do not open, by address. No test here goes out to one. */
const dead: Record<string, { says: string; sure: boolean }> = {};
vi.mock('../packages/web/server/website.js', () => ({ websiteProblem: async (url: string) => dead[url] ?? null }));

/** What the assistant was asked, instead of a model call. */
const asked: { question: string; situation: string }[] = [];
vi.mock('@monabright/agents', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  answerTextingQuestion: async (q: { question: string; situation: string }) => {
    asked.push(q);
    return 'Because carriers check it.';
  },
}));

const { handle } = await import('../packages/web/server/routes.js');
const { createSession } = await import('../packages/web/server/sessions.js');
const { saveTextingDetails, textingStatusFor } = await import('../packages/web/server/texting.js');

const call = async (method: string, path: string, body?: unknown, token?: string) => {
  const reply = await handle(method, path, body ?? null, token ? { authorization: `Bearer ${token}` } : {});
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply as { status: number; body: any };
};

beforeEach(() => {
  for (const key of Object.keys(tables)) delete tables[key];
  for (const key of Object.keys(dead)) delete dead[key];
  asked.length = 0;
  tables.orgs = [{ id: AGENT, campaign_status: 'none', contact_phone: '(214) 555-0101' }];
  tables.a2p_registrations = [
    {
      id: 'reg1',
      org_id: AGENT,
      status: 'draft',
      created_at: '2026-12-18T09:00:00Z',
      mobile_phone: null,
      payload: {
        brand: {
          entityType: 'sole_proprietor',
          legalName: 'Sara Rivera',
          contactName: 'Sara Rivera',
          email: 'sara@example.com',
          phone: '(214) 555-0101',
          website: 'https://sararivera.example.com',
          addressLine1: '1 Main St',
          city: 'Dallas',
          state: 'TX',
          postalCode: '75201',
        },
        campaign: {
          privacyUrl: 'https://app.example.com/f/abcd/privacy',
          termsUrl: 'https://app.example.com/f/abcd/terms',
          sampleMessages: ['Hi [first name], following up.', 'Still happy to help you.'],
        },
      },
    },
  ];
});

describe('pausing an agent is for Monabright AI’s staff', () => {
  it('nobody else gets in, an owner included', async () => {
    expect((await call('GET', '/api/admin/agents')).status).toBe(401);
    expect((await call('GET', '/api/admin/agents', null, 'agent')).status).toBe(403);
    const lift = await call('POST', `/api/admin/agents/${AGENT}/resume`, {}, 'agent');
    expect(lift.status).toBe(403);
    expect((await call('POST', `/api/admin/agents/${AGENT}/suspend`, { reason: 'x' }, 'agent')).status).toBe(403);
    expect(tables.texting_suspensions).toBeUndefined();
  });

  it('pauses with a reason the agent sees, and resumes, keeping the record', async () => {
    const paused = await call('POST', `/api/admin/agents/${AGENT}/suspend`, { reason: 'Texts sent without consent' }, 'staff');
    expect(paused.status).toBe(200);
    expect(paused.body.agents[0].suspended.reason).toBe('Texts sent without consent');
    expect(await textingStatusFor(AGENT, true)).toMatchObject({
      state: 'suspended',
      detail: 'Texts sent without consent',
    });

    const resumed = await call('POST', `/api/admin/agents/${AGENT}/resume`, {}, 'staff');
    expect(resumed.body.agents[0].suspended).toBeNull();
    expect(tables.texting_suspensions![0]).toMatchObject({ active: false, suspended_by: 'staff-1', lifted_by: 'staff-1' });
    expect((await textingStatusFor(AGENT, true)).state).not.toBe('suspended');
  });

  it('pausing twice is one pause', async () => {
    await call('POST', `/api/admin/agents/${AGENT}/suspend`, { reason: 'first' }, 'staff');
    await call('POST', `/api/admin/agents/${AGENT}/suspend`, { reason: 'second' }, 'staff');
    expect(tables.texting_suspensions).toHaveLength(1);
  });

  it('needs a reason, and an agent who exists', async () => {
    expect((await call('POST', `/api/admin/agents/${AGENT}/suspend`, { reason: ' ' }, 'staff')).status).toBe(400);
    expect((await call('POST', `/api/admin/agents/${NOBODY}/suspend`, { reason: 'x' }, 'staff')).status).toBe(404);
  });
});

describe('the Texting page', () => {
  it('is filled in by someone who may change what carriers see, not by everyone who can read', async () => {
    // Saving it changes the registration and agrees to the terms for the business.
    const session = createSession('live', 'text');
    session.orgId = AGENT;
    const path = `/api/sessions/${session.id}/texting`;
    const body = { details: { mobile: '(214) 555-0199' }, acceptTerms: true };
    expect((await call('POST', path, body)).status).toBe(401);
    expect((await call('POST', path, body, 'viewer')).status).toBe(403);
    expect(tables.terms_acceptances).toBeUndefined();

    const saved = await call('POST', path, body, 'agent');
    expect(saved.status).toBe(200);
    expect(saved.body.state).toBe('ready');
    expect(tables.terms_acceptances![0]).toMatchObject({ user_id: 'agent-1' });
  });

  it('asks for what is missing, then has the agent check it all', async () => {
    const { campaign } = tables.a2p_registrations![0]!.payload as { campaign: Record<string, unknown> };
    campaign.description = 'Sara Rivera answers people who asked about life insurance.';
    const before = await textingStatusFor(AGENT, true);
    expect(before.state).toBe('needs_details');
    expect(before.fields.map((f) => f.key)).toEqual(['mobile']);
    expect(before.terms?.text).toMatch(/I am responsible/);

    const saved = await saveTextingDetails(
      AGENT,
      { details: { mobile: '(214) 555-0199' }, acceptTerms: true },
      { userId: 'agent-1' },
    );
    expect(saved).toEqual({ ok: true });
    expect(tables.terms_acceptances).toHaveLength(1);

    const after = await textingStatusFor(AGENT, true);
    expect(after).toMatchObject({ state: 'ready', fields: [], terms: null, editable: true, mobile: '+12145550199' });
    expect(after.details.find((d) => d.key === 'legalName')?.value).toBe('Sara Rivera');
    // And the campaign they are about to send, in the words the carriers get.
    expect(after.campaign).toMatchObject({ description: campaign.description, messages: campaign.sampleMessages });
  });

  it('still asks for the terms when every detail is there', async () => {
    tables.a2p_registrations![0]!.mobile_phone = '+12145550199';
    expect(await textingStatusFor(AGENT, true)).toMatchObject({ state: 'ready', fields: [], terms: { text: expect.any(String) } });
  });

  it('is on hold, with nothing to fill in, when only a build can fix it', async () => {
    tables.terms_acceptances = [{ id: 't', org_id: AGENT, version: '2026-12-18' }];
    Object.assign(tables.a2p_registrations![0]!, {
      mobile_phone: '+12145550199',
      status: 'blocked',
      blocked_on: 'Carriers want at least two sample messages, and one sequence step only gives one.',
    });
    expect(await textingStatusFor(AGENT, true)).toMatchObject({ state: 'on_hold', detail: expect.stringMatching(/two sample/) });
  });
});

describe('from the agent to the carriers', () => {
  const registration = () => tables.a2p_registrations![0]!;
  const page = (body: Row, token = 'agent') => {
    const session = createSession('live', 'text');
    session.orgId = AGENT;
    return call('POST', `/api/sessions/${session.id}/texting`, body, token);
  };
  const admin = (act: string, body: Row, token = 'staff') =>
    call('POST', `/api/admin/agents/${AGENT}/${act}`, body, token);
  const waiting = async () => (await call('GET', '/api/admin/agents', null, 'staff')).body.waiting;
  beforeEach(() => {
    registration().mobile_phone = '+12145550199';
  });

  it('sends it, staff approve what they see, and the page follows', async () => {
    expect(await waiting()).toEqual([]);
    expect((await page({ send: true })).body.error).toMatch(/terms/);
    expect((await page({ send: true, acceptTerms: true })).body.state).toBe('in_approval');

    const listed = async () => (await call('GET', '/api/admin/agents', null, 'staff')).body.agents[0].status;
    expect(await listed()).toBe('waiting');

    const [w] = await waiting();
    expect(w).toMatchObject({
      name: 'Sara Rivera',
      website: 'https://sararivera.example.com',
      messages: ['Hi [first name], following up.', 'Still happy to help you.'],
      lastRejection: null,
    });
    const done = await admin('approve', { fingerprint: w.fingerprint });
    expect(done.body.waiting).toEqual([]);
    expect((await textingStatusFor(AGENT, true)).state).toBe('queued');
    // The list under it said "Preparing" straight after Approve was pressed.
    expect(await listed()).toBe('queued');
    expect(tables.registration_reviews![0]).toMatchObject({ decision: 'approved', decided_by: 'staff-1' });
  });

  it('nobody but staff can approve it, the agent included', async () => {
    await page({ send: true, acceptTerms: true });
    const [w] = await waiting();
    for (const act of ['approve', 'return']) {
      expect((await admin(act, { fingerprint: w.fingerprint, reason: 'x' }, 'agent')).status).toBe(403);
    }
    expect(tables.registration_reviews).toBeUndefined();
  });

  it('tells the carriers the name the agent gave', async () => {
    tables.sequences = [];
    await page({ details: { legalName: 'Rivera Insurance LLC' } });
    expect(registration().description).toMatch(/^Rivera Insurance LLC runs a life insurance business/);
  });

  it('will not approve details that changed while staff were reading', async () => {
    await page({ send: true, acceptTerms: true });
    const [w] = await waiting();
    await page({ details: { city: 'Austin' } });
    await page({ send: true });
    const late = await admin('approve', { fingerprint: w.fingerprint });
    expect(late).toMatchObject({ status: 409, body: { error: expect.stringMatching(/changed something/) } });
    expect((await textingStatusFor(AGENT, true)).state).toBe('in_approval');
  });

  it('comes back with the reason, and goes again', async () => {
    await page({ send: true, acceptTerms: true });
    const [w] = await waiting();
    expect((await admin('return', { fingerprint: w.fingerprint, reason: ' ' })).status).toBe(400);
    await admin('return', { fingerprint: w.fingerprint, reason: 'The website shows another name.' });
    expect(await textingStatusFor(AGENT, true)).toMatchObject({ state: 'ready', detail: 'The website shows another name.' });
    expect((await page({ send: true })).body).toMatchObject({ state: 'in_approval', detail: null });
  });

  it('does not take a website that does not open, when typed or when sent', async () => {
    dead['https://gone.example.com'] = { says: 'There is no website there.', sure: true };
    expect((await page({ details: { website: 'gone.example.com' } })).body.error).toBe('There is no website there.');
    expect((registration().payload as any).brand.website).toBe('https://sararivera.example.com');
    dead['https://sararivera.example.com'] = { says: 'It went down.', sure: true };
    expect((await page({ send: true, acceptTerms: true })).body.error).toBe('It went down.');
    expect(registration().ready_at).toBeUndefined();
  });

  it('lets one through that may only be refusing us, and tells staff', async () => {
    dead['https://sararivera.example.com'] = { says: 'It did not answer our check.', sure: false };
    expect((await page({ send: true, acceptTerms: true })).body.state).toBe('in_approval');
    expect((await waiting())[0].websiteProblem).toBe('It did not answer our check.');
  });

  it('shows what the carriers said, and opens a new attempt', async () => {
    Object.assign(registration(), { status: 'rejected', rejection_reason: 'The address does not match.', brand_id: 'BN1' });
    Object.assign(tables.orgs![0]!, { campaign_status: 'rejected', legal_name: 'Sara Rivera', entity_type: 'sole_proprietor' });
    expect(await textingStatusFor(AGENT, true)).toMatchObject({ state: 'rejected', detail: 'The address does not match.' });
    await page({ start: true });
    expect(tables.a2p_registrations).toHaveLength(2);
    expect(tables.a2p_registrations![1]).toMatchObject({ correcting: 'brand', brand_id: 'BN1' });
    // Still in front of them while they correct it.
    expect((await textingStatusFor(AGENT, true)).refused).toBe('The address does not match.');
  });

  it('answers a question with where they stand, and never the EIN', async () => {
    (registration().payload as any).brand.ein = '88-1234567';
    const session = createSession('live', 'text');
    session.orgId = AGENT;
    const path = `/api/sessions/${session.id}/texting-help`;
    expect((await call('POST', path, { question: 'Why?' }, 'viewer')).status).toBe(403);
    expect((await call('POST', path, { question: ' ' }, 'agent')).status).toBe(400);
    expect((await call('POST', path, { question: 'Why my address?' }, 'agent')).body.answer).toMatch(/carriers/);
    expect(asked).toHaveLength(1);
    expect(asked[0]!.situation).toMatch(/with an EIN/);
    expect(JSON.stringify([asked[0]!.question, asked[0]!.situation])).not.toContain('1234567');
  });
});
