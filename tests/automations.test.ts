import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DAYTIME, ORG_ID, database, type Row } from './support/database.js';
import { setupSteps } from '../packages/web/src/screens/setup.js';
import type { Board, TextingStatus } from '../packages/web/src/api.js';

/**
 * What runs on its own, and what the overview says about it.
 *
 * The Automations screen was counts: nobody could read a follow-up, see who
 * was in it, or stop it. The overview was dashes until somebody typed numbers
 * in, and said nothing about what to set up next.
 */

const world = vi.hoisted(() => ({ now: null as unknown }));

vi.mock('@monabright/db', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  withOrg: async (_orgId: string, fn: (db: unknown) => unknown) => fn((world.now as { db: unknown }).db),
}));

vi.mock('../packages/web/server/auth.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/web/server/auth.js')>();
  const org = '11111111-1111-4111-8111-111111111111';
  const who: Record<string, { userId: string; orgId: string; role: string; capabilities: string[] }> = {
    owner: { userId: 'owner-1', orgId: org, role: 'owner', capabilities: ['read', 'work_leads', 'edit_messaging'] },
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
const { boardFor, scheduleFor } = await import('../packages/web/server/crm.js');
const { overviewFor, overviewWith } = await import('../packages/web/server/automations.js');
const { leadDetail } = await import('../packages/web/server/lead.js');

const rows = (table: string) => (world.now as { rows: (t: string) => Row[] }).rows(table);

const DAY = 24 * 60 * 60 * 1000;
const day = (n: number) => new Date(DAYTIME.getTime() + n * DAY).toISOString();
const contact = (id: string): Row => ({
  id, first_name: id, last_name: 'Doe', phone: null, email: `${id}@example.com`, timezone: 'America/Chicago', custom: {}, created_at: day(-9),
});
const place = (id: string, stage = 's0', when = day(-9)): Row => ({
  id: `o-${id}-${when}`, contact_id: id, pipeline_id: 'p1', stage_id: stage, created_at: when,
});
const agreed = (id: string): Row => ({ id: `k-${id}`, contact_id: id, channel: 'email', kind: 'marketing', granted: true, created_at: day(-9) });
const inOne = (sequence: string, id: string, next: number, status = 'active'): Row => ({
  id: `e-${sequence}-${id}`, sequence_id: sequence, contact_id: id, step_index: 1, status, next_run_at: day(next), run: 1,
});

function crm(over: Record<string, Row[]> = {}) {
  const names = ['ann', 'bob', 'cid', 'dee'];
  world.now = database(
    {
      orgs: [{ id: ORG_ID, campaign_status: 'none' }],
      contacts: names.map(contact),
      opportunities: names.map((n) => place(n)),
      consents: names.map(agreed),
      pipelines: [{ id: 'p1', name: 'Clients', created_at: day(-9) }],
      stages: [{ id: 's0', pipeline_id: 'p1', name: 'New Lead', position: 0 }, { id: 's1', pipeline_id: 'p1', name: 'Contacted', position: 1 }],
      sequences: [{ id: 'q1', name: 'Welcome', active: true, created_at: day(-5) }],
      sequence_steps: [
        { id: 'st2', sequence_id: 'q1', position: 1, wait_hours: 48, channel: 'email', audience: 'contact', subject: 'A question', body: 'Still there?' },
        { id: 'st1', sequence_id: 'q1', position: 0, wait_hours: 0, channel: 'email', audience: 'contact', subject: 'Hello', body: 'Hi {first_name}' },
        { id: 'st3', sequence_id: 'q1', position: 2, wait_hours: 24, channel: 'sms', audience: 'owner', body: 'Call them' },
      ],
      triggers: [], segments: [], custom_fields: [], build_plans: [], build_effects: [], activities: [], appointments: [], texting_suspensions: [],
      ...over,
    },
    () => DAYTIME,
  );
}
beforeEach(() => crm());

const followUps = async () => (await scheduleFor(ORG_ID, DAYTIME)).followUps;

describe('reading a follow-up', () => {
  it('shows what it says, in the order it goes out', async () => {
    const [f] = await followUps();
    expect(f!.steps).toEqual([
      { waitHours: 0, channel: 'email', to: 'them', subject: 'Hello', body: 'Hi {first_name}' },
      { waitHours: 48, channel: 'email', to: 'them', subject: 'A question', body: 'Still there?' },
      { waitHours: 24, channel: 'sms', to: 'you', subject: null, body: 'Call them' },
    ]);
  });

  it('says so when what starts it is a stage the board no longer has', async () => {
    const on = (stage: string): Row => ({ id: 't1', sequence_id: 'q1', kind: 'stage_change', on_stage: stage, active: true });
    crm({ triggers: [on('No-Show')] });
    expect((await followUps())[0]).toMatchObject({ startsWhen: 'Starts nobody now: “No-Show” is not a stage on your current pipeline', itself: false });
    crm({ triggers: [on('Contacted')] });
    expect((await followUps())[0]).toMatchObject({ startsWhen: 'When you move someone to “Contacted”', itself: true });
  });

  it('names who is in it now, whoever is next first, and opens the place they have now', async () => {
    crm({
      enrollments: [inOne('q1', 'ann', 3), inOne('q1', 'bob', -1), inOne('q1', 'cid', 1, 'stopped'), inOne('q1', 'dee', 1, 'done')],
      opportunities: [place('ann'), place('ann', 's1', day(-2))],
    });
    const [f] = await followUps();
    expect(f!.people).toEqual([
      { leadId: 'contact:bob', name: 'bob Doe', nextAt: day(-1) },
      { leadId: `o-ann-${day(-2)}`, name: 'ann Doe', nextAt: day(3) },
    ]);
    expect(f).toMatchObject({ running: 2, finished: 1, stopped: 1, due: 1, paused: false, retired: false });
  });

  it('names twenty-five people and still counts everybody', async () => {
    const many = Array.from({ length: 30 }, (_, i) => `n${String(i).padStart(2, '0')}`);
    crm({ contacts: many.map(contact), opportunities: [], enrollments: many.map((n, i) => inOne('q1', n, i + 1)) });
    const [f] = await followUps();
    expect([f!.running, f!.people.length, f!.people[0]!.name]).toEqual([30, 25, 'n00 Doe']);
  });

  it('keeps one a newer build replaced on the list only while somebody is in it', async () => {
    const sequences = [
      { id: 'old', name: 'Welcome', active: false, created_at: day(-8) },
      { id: 'empty', name: 'Older still', active: false, created_at: day(-9) },
      { id: 'q1', name: 'Welcome', active: true, created_at: day(-5) },
    ];
    crm({ sequences, enrollments: [inOne('old', 'ann', 1), inOne('empty', 'bob', 1, 'done')] });
    const list = await followUps();
    expect(list.map((f) => [f.id, f.retired])).toEqual([['q1', false], ['old', true]]);
    expect(list[1]!.startsWhen).toMatch(/newer one/);
  });
});

const as = async (token: string, method: string, action: string, body?: unknown, mode: 'live' | 'demo' = 'live') => {
  const s = Object.assign(createSession(mode, 'text'), { orgId: ORG_ID, owner: `${token}-1` });
  return (await handle(method, `/api/sessions/${s.id}${action}`, body, { authorization: `Bearer ${token}` })) as { status: number; body: any };
};

describe('pausing a follow-up', () => {
  beforeEach(() => crm({ enrollments: [inOne('q1', 'ann', -1)] }));

  it('stops it and lets it carry on, and nobody loses their place', async () => {
    const before = structuredClone(rows('enrollments'));
    const paused = await as('owner', 'POST', '/schedule', { do: 'pause', sequenceId: 'q1' });
    expect(paused.body.followUps[0]).toMatchObject({ paused: true, running: 1, due: 1 });
    expect(rows('sequences')[0]!.paused_at).toEqual(expect.any(String));
    // Replaced by a rebuild is another thing, and pausing must not look like it.
    expect(rows('sequences')[0]!.active).toBe(true);

    const resumed = await as('owner', 'POST', '/schedule', { do: 'resume', sequenceId: 'q1' });
    expect(resumed.body.followUps[0].paused).toBe(false);
    expect(rows('sequences')[0]!.paused_at).toBeNull();
    expect(rows('enrollments')).toEqual(before);
  });

  it('is said wherever a new lead is promised one, and only while it lasts', async () => {
    const said = async () => {
      const b = (await boardFor(ORG_ID))! as Board;
      return [b.starts, b.paused, (await as('owner', 'GET', '/schedule')).body.waiting.waiting];
    };
    expect(await said()).toEqual([['Welcome'], [], 3]);
    await as('owner', 'POST', '/schedule', { do: 'pause', sequenceId: 'q1' });
    // Nobody is offered a start that would send them nothing.
    expect(await said()).toEqual([['Welcome'], ['Welcome'], 0]);
    await as('owner', 'POST', '/schedule', { do: 'resume', sequenceId: 'q1' });
    expect(await said()).toEqual([['Welcome'], [], 3]);
  });

  it('is said on the page of each person in it', async () => {
    const held = async () => (await leadDetail(ORG_ID, 'contact:ann'))!.followUps[0]!.held;
    expect(await held()).toBeNull();
    await as('owner', 'POST', '/schedule', { do: 'pause', sequenceId: 'q1' });
    expect(await held()).toMatch(/You paused this follow-up/);
  });

  it('is for whoever may edit messages: a member and a viewer may not', async () => {
    for (const token of ['member', 'viewer']) {
      expect((await as(token, 'POST', '/schedule', { do: 'pause', sequenceId: 'q1' })).status).toBe(403);
    }
    expect(rows('sequences')[0]!.paused_at).toBeUndefined();
  });

  it('refuses one that is not theirs, anything else, and demo mode', async () => {
    expect((await as('owner', 'POST', '/schedule', { do: 'pause', sequenceId: 'nope' })).status).toBe(400);
    expect((await as('owner', 'POST', '/schedule', { do: 'delete', sequenceId: 'q1' })).status).toBe(400);
    expect((await as('owner', 'POST', '/schedule', { do: 'pause', sequenceId: 'q1' }, 'demo')).status).toBe(409);
  });
});

describe('new leads who were never followed up', () => {
  it('are counted, and started once, by somebody who works leads', async () => {
    crm({ enrollments: [inOne('q1', 'ann', 1)] });
    expect((await as('viewer', 'GET', '/schedule')).body.waiting).toEqual({ waiting: 3, into: ['Welcome'] });
    expect((await as('viewer', 'POST', '/schedule', { do: 'start_waiting' })).status).toBe(403);
    expect(rows('enrollments')).toHaveLength(1);

    const reply = await as('member', 'POST', '/schedule', { do: 'start_waiting' });
    expect(reply.body.waiting.waiting).toBe(0);
    expect(reply.body.followUps[0].running).toBe(4);
    await as('member', 'POST', '/schedule', { do: 'start_waiting' });
    expect(rows('enrollments')).toHaveLength(4);
  });
});

describe('the numbers the CRM counts by itself', () => {
  const message = (id: string, over: Row): Row => ({
    id, contact_id: 'ann', channel: 'email', direction: 'out', audience: 'contact', status: 'sent', body: 'x', created_at: day(-1), ...over,
  });

  it('counts what really went to leads this week, and nothing else', async () => {
    crm({
      messages: [
        message('email', {}),
        message('text', { channel: 'sms' }),
        message('old', { created_at: day(-8) }),
        message('refused', { status: 'refused' }),
        message('recorded only', { status: 'simulated' }),
        message('to the agent', { audience: 'owner' }),
        message('reply', { direction: 'in', channel: 'sms', status: 'received' }),
      ],
      sequences: [{ id: 'q1', name: 'Welcome', active: true }, { id: 'q3', name: 'Paused', active: true, paused_at: day(-1) }],
      enrollments: [inOne('q1', 'ann', 1), inOne('q2', 'ann', 1), inOne('q1', 'bob', 1), inOne('q1', 'cid', 1, 'done'), inOne('q3', 'dee', 1)],
      appointments: [
        { id: 'a1', status: 'scheduled', starts_at: day(2) },
        { id: 'a2', status: 'scheduled', starts_at: day(-2) },
        { id: 'a3', status: 'cancelled', starts_at: day(2) },
      ],
    });
    const { db } = world.now as { db: never };
    expect(await overviewWith(db, DAYTIME)).toEqual({ sent: 2, replies: 1, following: 2, meetings: 1 });
  });

  it('is there without a dashboard, for anybody who can read', async () => {
    expect((await as('viewer', 'GET', '/dashboard')).status).toBe(409);
    expect((await as('viewer', 'GET', '/overview')).body).toEqual(await overviewFor(ORG_ID));
    expect((await as('viewer', 'GET', '/overview', undefined, 'demo')).status).toBe(409);
  });
});

describe('what is left to set up', () => {
  const board = (over: Partial<Board> = {}): Board => ({ pipeline: 'Clients', stages: ['New Lead', 'Client'], leads: [], starts: [], ...over });
  const texting = (state: TextingStatus['state']) => ({ state, testMode: false, mobile: null, phoneConfirmed: false, fields: [], details: [] }) as unknown as TextingStatus;
  const lead = (sample: boolean) => ({ id: '1', name: 'Ann', contact: '', stage: 'New Lead', sample, createdAt: 0 });
  const done = (b: Board, state: TextingStatus['state']) => setupSteps(b, texting(state)).filter((s) => s.done).map((s) => s.key);

  it('ticks a step only when it is really done', () => {
    expect(done(board(), 'not_set_up')).toEqual(['built']);
    expect(done(board({ leads: [lead(true)] }), 'not_set_up')).toEqual(['built']);
    expect(done(board({ leads: [lead(false)], starts: ['Welcome'] }), 'waiting')).toEqual(['built', 'followup', 'lead']);
    expect(done(board({ leads: [lead(false)], starts: ['Welcome'] }), 'live')).toEqual(['built', 'followup', 'lead', 'texting']);
    // Paused is not followed up, unless another one still starts.
    expect(done(board({ starts: ['Welcome'], paused: ['Welcome'] }), 'not_set_up')).toEqual(['built']);
    expect(done(board({ starts: ['Welcome', 'Texts'], paused: ['Welcome'] }), 'not_set_up')).toEqual(['built', 'followup']);
  });

  it('says whose turn texting is', () => {
    const turn = (state: TextingStatus['state']) => setupSteps(board(), texting(state)).find((s) => s.key === 'texting')!.waiting;
    for (const state of ['in_approval', 'queued', 'waiting', 'suspended'] as const) expect(turn(state)).toBe(true);
    for (const state of ['not_set_up', 'needs_details', 'on_hold', 'ready', 'confirm_phone', 'rejected'] as const) expect(turn(state)).toBe(false);
    // On the overview there is nothing above this line for "That is everything" to be about.
    expect(setupSteps(board(), texting('ready'))[3]!.detail).toMatch(/send your registration for approval/);
    expect(setupSteps(board(), { ...texting('ready'), detail: 'Another name.' })[3]!.detail).toMatch(/asked for a change/);
  });
});
