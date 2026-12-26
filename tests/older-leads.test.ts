import { describe, expect, it } from 'vitest';
import { carryWith, startWaitingWith, startsForNewLeads } from '../packages/web/server/older-leads.js';
import { DAYTIME, database, type Row } from './support/database.js';

/**
 * The people who were here before the follow-up.
 *
 * Seen on a real account: three leads added, then a follow-up built, and
 * nothing was ever sent to any of them, because a follow-up starts when a lead
 * arrives. And a second build's pipeline replaced the first on the board, with
 * everybody still standing on the first.
 */

const yes = (contact: string, channel = 'email', granted = true, at = '2026-12-01'): Row => ({
  id: `${contact}${channel}${at}`, contact_id: contact, channel, kind: 'marketing', granted, created_at: at,
});
const at = (contact: string, stage: string, pipeline = 'p1', when = '2026-12-01'): Row => ({
  id: `o-${contact}-${when}`, contact_id: contact, pipeline_id: pipeline, stage_id: stage, created_at: when,
});
const stagesOf = (pipeline: string, names: string[]): Row[] =>
  names.map((name, position) => ({ id: `${pipeline}-${position}`, pipeline_id: pipeline, name, position }));

const world = (over: Record<string, Row[]> = {}) =>
  database(
    {
      pipelines: [{ id: 'p1', name: 'Clients', created_at: '2026-12-01' }],
      stages: stagesOf('p1', ['New Lead', 'Contacted', 'Client']),
      sequences: [{ id: 'q1', name: 'New Lead Follow-Up', active: true }],
      triggers: [],
      build_plans: [],
      build_effects: [],
      consents: [],
      opportunities: [],
      ...over,
    },
    () => DAYTIME,
  );

describe('starting the follow-up for people already waiting', () => {
  const crowd = () =>
    world({
      opportunities: [at('new', 'p1-0'), at('texts', 'p1-0'), at('silent', 'p1-0'), at('withdrew', 'p1-0'), at('stopped', 'p1-0'), at('been', 'p1-0'), at('client', 'p1-2')],
      consents: [yes('new'), yes('texts', 'sms'), yes('withdrew'), yes('withdrew', 'email', false, '2026-12-05'), yes('stopped'), yes('been'), yes('client')],
      messages: [{ id: 'm', contact_id: 'stopped', direction: 'in', body: 'STOP' }],
      enrollments: [{ id: 'e', sequence_id: 'birthday', contact_id: 'been', status: 'done' }],
    });

  it('takes new leads who agreed, and nobody else', async () => {
    const { db, rows } = crowd();
    expect(await startWaitingWith(db, undefined, DAYTIME)).toEqual({ started: 2, into: ['New Lead Follow-Up'] });
    const started = rows('enrollments').filter((e) => e.sequence_id === 'q1');
    expect(started.map((e) => e.contact_id).sort()).toEqual(['new', 'texts']);
    expect(started[0]).toMatchObject({ status: 'active', step_index: 0, next_run_at: DAYTIME.toISOString() });
  });

  it('starts nobody twice, however often it is asked', async () => {
    const { db, rows } = crowd();
    await startWaitingWith(db);
    expect((await startWaitingWith(db)).started).toBe(0);
    expect(rows('enrollments').filter((e) => e.sequence_id === 'q1')).toHaveLength(2);
  });

  it('starts only the people the agent was told about', async () => {
    const { db, rows } = crowd();
    expect((await startWaitingWith(db, ['new', 'client'])).started).toBe(1);
    expect(rows('enrollments').filter((e) => e.sequence_id === 'q1').map((e) => e.contact_id)).toEqual(['new']);
  });

  it('does nothing when no follow-up is for new leads', async () => {
    const { db, rows } = world({
      sequences: [{ id: 'q9', name: 'No-Show', active: true }],
      triggers: [{ id: 't', sequence_id: 'q9', kind: 'stage_change', on_stage: 'No Show', active: true }],
      opportunities: [at('new', 'p1-0')],
      consents: [yes('new')],
    });
    expect(await startWaitingWith(db)).toEqual({ started: 0, into: [] });
    expect(rows('enrollments')).toHaveLength(0);
  });
});

describe('moving people onto a new pipeline', () => {
  const rebuilt = (names: string[], opportunities: Row[]) =>
    world({
      pipelines: [{ id: 'p1', name: 'Old', created_at: '2026-12-01' }, { id: 'p2', name: 'New', created_at: '2026-12-20' }],
      stages: [...stagesOf('p1', ['New Lead', 'Contacted', 'Booked', 'Client']), ...stagesOf('p2', names)],
      opportunities,
    });
  const whereabouts = (rows: (t: string) => Row[]) =>
    Object.fromEntries(rows('opportunities').map((o) => [o.contact_id, o.stage_id]));

  it('keeps their stage by name, and their place when the names changed', async () => {
    const { db, rows } = rebuilt(['Inquiry', 'contacted', 'Appointment Set', 'Won'], [
      at('a', 'p1-0'), at('b', 'p1-1'), at('c', 'p1-2'), at('d', 'p1-3'),
    ]);
    expect(await carryWith(db)).toBe(4);
    expect(whereabouts(rows)).toEqual({ a: 'p2-0', b: 'p2-1', c: 'p2-2', d: 'p2-3' });
    expect(rows('opportunities').every((o) => o.pipeline_id === 'p2')).toBe(true);
  });

  it('never puts somebody further along back into the first stage', async () => {
    const { db, rows } = rebuilt(['Inquiry', 'Won'], [at('a', 'p1-0'), at('b', 'p1-1'), at('d', 'p1-3')]);
    await carryWith(db);
    expect(whereabouts(rows)).toEqual({ a: 'p2-0', b: 'p2-1', d: 'p2-1' });
  });

  it('leaves alone whoever is already on it, and starts nothing', async () => {
    const { db, rows } = rebuilt(['Inquiry', 'Won'], [at('a', 'p1-3'), at('a', 'p2-1', 'p2', '2026-12-21')]);
    expect(await carryWith(db)).toBe(0);
    expect(await carryWith(db)).toBe(0);
    expect(rows('enrollments')).toHaveLength(0);
  });
});

describe('whether a plan starts anything for new leads', () => {
  const plan = (...actions: [string, Row][]) => ({ actions: actions.map(([actionId, input]) => ({ actionId, input })) }) as never;
  const pipeline: [string, Row] = ['pipeline.create', { name: 'P', stages: ['New', 'Won'] }];
  const sequence: [string, Row] = ['sequence.create', { name: 'S' }];
  const trigger = (onStage: string): [string, Row] => ['trigger.create', { kind: 'stage_change', onStage, sequenceName: 'S' }];

  it('reads it off the plan the way the board will', () => {
    expect(startsForNewLeads(plan(pipeline, sequence))).toBe(true);
    expect(startsForNewLeads(plan(pipeline, sequence, trigger('New')))).toBe(true);
    expect(startsForNewLeads(plan(pipeline, sequence, trigger('Won')))).toBe(false);
    expect(startsForNewLeads(plan(pipeline))).toBe(false);
    // Only a follow-up, onto the pipeline that is already there.
    expect(startsForNewLeads(plan(sequence, trigger('New Lead')), 'New Lead')).toBe(true);
  });
});
