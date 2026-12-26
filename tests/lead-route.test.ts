import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ORG_ID, database, type Row } from './support/database.js';

/**
 * Who may change a lead, and whose follow-up a build may start.
 *
 * The rules are in lead.ts and older-leads.ts. What is pinned here is the
 * way in: a viewer reads and changes nothing, and a build writes to nobody
 * from before it unless the agent saw the number and left the box ticked.
 */

const world = vi.hoisted(() => ({ now: null as unknown }));

vi.mock('@monabright/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withOrg: async (_orgId: string, fn: (db: unknown) => unknown) => fn((world.now as { db: unknown }).db),
}));

/** The build itself is proved elsewhere: here it only has to have worked. */
vi.mock('../packages/web/server/coach-live.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  liveApply: async () => ({ ok: true, effects: [] }),
}));

vi.mock('../packages/web/server/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/web/server/auth.js')>();
  const org = '11111111-1111-4111-8111-111111111111';
  const who: Record<string, { userId: string; orgId: string; role: string; capabilities: string[] }> = {
    owner: { userId: 'owner-1', orgId: org, role: 'owner', capabilities: ['read', 'work_leads', 'build'] },
    member: { userId: 'member-1', orgId: org, role: 'member', capabilities: ['read', 'work_leads'] },
    viewer: { userId: 'viewer-1', orgId: org, role: 'viewer', capabilities: ['read'] },
  };
  return {
    ...real,
    authReady: () => ({ ok: true, missing: [] }),
    identify: async (token: string) => who[token] ?? null,
    requires: async (headers: Record<string, unknown>, capability: string) => {
      const identity = who[real.bearer(headers)];
      if (!identity) return { ok: false, status: 401, error: 'Sign in to continue.' };
      if (!identity.capabilities.includes(capability)) return { ok: false, status: 403, error: 'not allowed' };
      return { ok: true, identity };
    },
  };
});

const { handle } = await import('../packages/web/server/routes.js');
const { createSession } = await import('../packages/web/server/sessions.js');
const { olderLeads } = await import('../packages/web/server/older-leads.js');

const as = async (token: string, path: string, body: unknown) =>
  (await handle('POST', path, body, { authorization: `Bearer ${token}` })) as { status: number; body: any };

const session = (mode: 'live' | 'demo' = 'live', owner = 'owner-1') =>
  Object.assign(createSession(mode, 'text'), { orgId: ORG_ID, owner });

const rows = (table: string) => (world.now as { rows: (t: string) => Row[] }).rows(table);

const person = (id: string, granted = true): Record<string, Row> => ({
  contact: { id, first_name: id, phone: null, email: `${id}@example.com`, timezone: 'America/Chicago', custom: {}, created_at: '2026-12-01' },
  place: { id: `o-${id}`, contact_id: id, pipeline_id: 'p1', stage_id: 's0', created_at: '2026-12-01' },
  consent: { id: `k-${id}`, contact_id: id, channel: 'email', kind: 'marketing', granted, created_at: '2026-12-01' },
});

function people(...list: Record<string, Row>[]) {
  world.now = database(
    {
      orgs: [{ id: ORG_ID, campaign_status: 'none' }],
      contacts: list.map((p) => p.contact!),
      opportunities: list.map((p) => p.place!),
      consents: list.map((p) => p.consent!),
      pipelines: [{ id: 'p1', name: 'Clients', created_at: '2026-12-01' }],
      stages: [{ id: 's0', pipeline_id: 'p1', name: 'New Lead', position: 0 }],
      sequences: [{ id: 'q1', name: 'Welcome', active: true }],
      sequence_steps: [{ sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'email', audience: 'contact', body: 'Hi' }],
      triggers: [], activities: [], appointments: [], custom_fields: [], texting_suspensions: [],
    },
    () => new Date(),
  );
}

beforeEach(() => people(person('ann'), person('bob'), person('cid', false)));

describe('opening and changing a lead', () => {
  it('a member changes it, and gets back the person as they now are', async () => {
    const s = session('live', 'member-1');
    const reply = await as('member', `/api/sessions/${s.id}/lead`, { leadId: 'o-ann', do: 'note', body: 'Call Friday' });
    expect(reply.status).toBe(200);
    expect(reply.body).toMatchObject({ name: 'ann', history: [{ kind: 'note', body: 'Call Friday' }] });
  });

  it('a viewer reads it and changes nothing', async () => {
    const s = session('live', 'viewer-1');
    const path = `/api/sessions/${s.id}/lead`;
    expect((await as('viewer', path, { leadId: 'o-ann' })).status).toBe(200);
    for (const change of [{ do: 'note', body: 'x' }, { do: 'consent', channel: 'sms', granted: true }, { do: 'start', sequenceId: 'q1' }]) {
      expect((await as('viewer', path, { leadId: 'o-ann', ...change })).status).toBe(403);
    }
    expect([rows('activities'), rows('enrollments')]).toEqual([[], []]);
    expect(rows('consents')).toHaveLength(3);
  });

  it('says so when the lead is gone, or the mode has none', async () => {
    expect((await as('owner', `/api/sessions/${session().id}/lead`, { leadId: 'o-nobody' })).status).toBe(404);
    expect((await as('owner', `/api/sessions/${session('demo').id}/lead`, { leadId: 'o-ann' })).status).toBe(409);
  });
});

describe('adding a lead', () => {
  const add = async (more: Record<string, unknown>, token = 'member') =>
    as(token, `/api/sessions/${session('live', `${token}-1`).id}/leads`, {
      name: 'Eve Ross', phone: '(214) 555-0177', email: 'eve@example.com', agreed: { email: true }, ...more,
    });
  const theirs = () => rows('enrollments').map((e) => [e.step_index, e.next_run_at]);

  it('sends the first message at once when asked, and says how it went', async () => {
    const reply = await add({ first: 'now' });
    expect(reply.status).toBe(200);
    const lead = reply.body.leads.find((l: { name: string }) => l.name === 'Eve Ross');
    // No email service in a test, so it is recorded and not called sent.
    expect(reply.body.did).toEqual({ leadId: lead.id, first: { sent: null, problem: 'Test mode: nothing was really sent.' } });
    expect(rows('messages')).toMatchObject([{ channel: 'email', status: 'simulated' }]);
  });

  it('keeps their own clock, and changes it with their number', async () => {
    const reply = await add({ first: 'none', phone: '(415) 555-0177' });
    const eve = () => rows('contacts').find((c) => c.first_name === 'Eve')!;
    expect(eve().timezone).toBe('America/Los_Angeles');
    const { leadId } = reply.body.did;
    const path = `/api/sessions/${session('live', 'member-1').id}/lead`;
    expect((await as('member', path, { leadId, do: 'edit', phone: '(312) 555-0177' })).status).toBe(200);
    expect(eve().timezone).toBe('America/Chicago');
    // Another name is not another place.
    eve().timezone = 'America/Denver';
    await as('member', path, { leadId, do: 'edit', lastName: 'Rossi' });
    expect(eve()).toMatchObject({ last_name: 'Rossi', timezone: 'America/Denver' });
  });

  it('waits for the time they picked, or until they start it', async () => {
    const at = new Date(Date.now() + 86_400_000).toISOString();
    expect((await add({ first: at })).body.did.first).toBeNull();
    expect(theirs()).toEqual([[0, at]]);
    people();
    expect((await add({ first: 'none' })).status).toBe(200);
    expect([theirs(), rows('messages')]).toEqual([[], []]);
  });

  it('saves nothing when the time, the number or the email is wrong', async () => {
    for (const wrong of [{ first: '2020-01-01T00:00:00Z' }, { phone: 'aaa' }, { email: 'eve@' }]) {
      const reply = await add(wrong);
      expect([reply.status, typeof reply.body.error]).toEqual([400, 'string']);
    }
    expect(rows('contacts')).toHaveLength(3);
  });

  it('is not for somebody who may only look, and nor is moving one', async () => {
    expect((await add({ first: 'now' }, 'viewer')).status).toBe(403);
    const s = session('live', 'viewer-1');
    expect((await as('viewer', `/api/sessions/${s.id}/move`, { leadId: 'o-ann', stage: 'New Lead' })).status).toBe(403);
    expect(rows('contacts')).toHaveLength(3);
  });

  it('says which follow-up a move started', async () => {
    rows('stages').push({ id: 's1', pipeline_id: 'p1', name: 'No-Show', position: 1 });
    rows('sequences').push({ id: 'q2', name: 'We missed you', active: true });
    rows('triggers').push({ id: 't1', name: 'On no-show', sequence_id: 'q2', kind: 'stage_change', on_stage: 'No-Show', active: true });
    const reply = await as('member', `/api/sessions/${session('live', 'member-1').id}/move`, { leadId: 'o-ann', stage: 'No-Show' });
    expect(reply.body.did).toEqual({ leadId: 'o-ann', started: ['We missed you'] });
  });
});

describe('a build and the people from before it', () => {
  const plan = { actions: [{ actionId: 'sequence.create', input: { name: 'Welcome', channel: 'email' } }] };
  const build = async (body: unknown, show = true) => {
    const s = session();
    const older = show ? await olderLeads(ORG_ID, plan as never) : undefined;
    Object.assign(s, { approved: { business: {}, requested: {} }, plan: { plan, lines: [], older } });
    return { older, reply: await as('owner', `/api/sessions/${s.id}/build`, body) };
  };

  it('starts the ones who agreed, once the agent says yes', async () => {
    const { older, reply } = await build({ startOlder: true });
    expect(older).toEqual({ carried: 0, waiting: 2 });
    expect(reply.body.built).toMatchObject({ ok: true, older: { started: 2 } });
    expect(rows('enrollments').map((e) => e.contact_id).sort()).toEqual(['ann', 'bob']);
  });

  it('starts nobody when the box is not ticked, or was never shown', async () => {
    expect((await build({})).reply.body.built.older.started).toBe(0);
    expect((await build({ startOlder: false })).reply.body.built.older.started).toBe(0);
    expect((await build({ startOlder: true }, false)).reply.body.built.older.started).toBe(0);
    expect(rows('enrollments')).toEqual([]);
  });
});
