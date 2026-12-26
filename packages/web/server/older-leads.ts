import { withOrg, type OrgDb } from '@monabright/db';
import { optedOutContacts, startSequence } from '@monabright/messaging';
import type { BuildPlan } from '@monabright/shared';
import { arrivalRows, firstPipeline, startedByArriving } from './crm.js';

/**
 * The people who were here first.
 *
 * A follow-up starts when a lead arrives, so a lead who arrived before it was
 * built never got it: an agent added three leads, then built the follow-up,
 * and nothing was ever sent to any of them. And a second build makes a second
 * pipeline, which is the one the board shows, so everybody on the first
 * dropped off it.
 *
 * Both are put right by the build, and both are counted on the plan first,
 * because the second one writes to people.
 */

interface Place {
  id: string;
  contact_id: string;
  pipeline_id: string;
  stage_id: string;
  created_at: string;
}
interface Stage {
  id: string;
  pipeline_id: string;
  name: string;
  position: number;
}

export interface OlderLeads {
  /** On an earlier pipeline, and moved onto the new one by this build. */
  carried: number;
  /** In the first stage, agreed to be contacted, and never in any follow-up. */
  waiting: number;
}

const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/** Everyone's latest place on a pipeline. Somebody who came back has more than one. */
async function places(db: OrgDb): Promise<Map<string, Place>> {
  const rows = await db.selectAll<Place>('opportunities', {});
  const latest = new Map<string, Place>();
  for (const p of rows) {
    const seen = latest.get(p.contact_id);
    if (!seen || String(p.created_at) > String(seen.created_at)) latest.set(p.contact_id, p);
  }
  return latest;
}

/** The first stage of each pipeline, which is where a new lead is. */
function firstStages(stages: Stage[]): Set<string> {
  const first = new Map<string, Stage>();
  for (const s of stages) {
    const seen = first.get(s.pipeline_id);
    if (!seen || s.position < seen.position) first.set(s.pipeline_id, s);
  }
  return new Set([...first.values()].map((s) => s.id));
}

/**
 * New leads nobody has written to: in the first stage, agreed to texts or
 * email, not opted out, and never in a follow-up of any kind. Anyone further
 * along is somebody the agent is already talking to.
 */
async function neverFollowedUp(db: OrgDb): Promise<string[]> {
  const [latest, stages, consents, enrolled, optedOut] = await Promise.all([
    places(db),
    db.selectMany<Stage>('stages', {}, 5000),
    db.selectAll<{ contact_id: string; channel: string; kind: string; granted: boolean; created_at: string }>('consents', {}),
    db.selectAll<{ contact_id: string }>('enrollments', {}),
    optedOutContacts(db),
  ]);
  const first = firstStages(stages);
  const been = new Set(enrolled.map((e) => e.contact_id));

  // Their latest answer per channel, as the send gate reads it.
  const answers = new Map<string, { granted: boolean; at: string }>();
  for (const c of consents) {
    if (c.kind !== 'marketing') continue;
    const key = `${c.contact_id}:${c.channel}`;
    const seen = answers.get(key);
    if (!seen || String(c.created_at) >= seen.at) answers.set(key, { granted: c.granted, at: String(c.created_at) });
  }
  const agreed = (id: string) => ['sms', 'email'].some((channel) => answers.get(`${id}:${channel}`)?.granted);

  return [...latest.values()]
    .filter((p) => first.has(p.stage_id) && !been.has(p.contact_id) && !optedOut.has(p.contact_id) && agreed(p.contact_id))
    .map((p) => p.contact_id);
}

/** Whether a new lead would go into a follow-up of this plan's. The rule is startedByArriving's. */
export function startsForNewLeads(plan: BuildPlan, currentFirstStage?: string): boolean {
  const of = (id: string) => plan.actions.filter((a) => a.actionId === id).map((a) => a.input as Record<string, unknown>);
  const first = (of('pipeline.create')[0]?.stages as string[] | undefined)?.[0] ?? currentFirstStage;
  const triggers = of('trigger.create');
  if (first && triggers.some((t) => t.kind === 'stage_change' && t.onStage === first)) return true;
  return of('sequence.create').some((s) => !triggers.some((t) => t.sequenceName === s.name));
}

/** What a build of this plan would do for the people already here. Nothing is changed. */
export async function olderLeads(orgId: string, plan: BuildPlan): Promise<OlderLeads> {
  return withOrg(orgId, async (db) => {
    const newPipeline = plan.actions.some((a) => a.actionId === 'pipeline.create');
    const starts = startsForNewLeads(plan, (await firstPipeline(db))?.stages[0]?.name);
    const [onOne, waiting] = await Promise.all([
      newPipeline ? places(db) : new Map<string, Place>(),
      starts ? neverFollowedUp(db) : [],
    ]);
    return { carried: onOne.size, waiting: waiting.length };
  });
}

/**
 * Moves everybody left on an earlier pipeline onto the newest one.
 *
 * To the stage of the same name when there is one. Without one, the first
 * stays first, the last stays last, and the middle stays in the middle: a
 * client must never land in "New Lead". Nothing is started by it. Nobody moved
 * them; the pipeline changed under them.
 */
export async function carryLeads(orgId: string): Promise<number> {
  return withOrg(orgId, carryWith);
}

export async function carryWith(db: OrgDb): Promise<number> {
  const found = await firstPipeline(db);
  if (!found || !found.stages.length) return 0;
  const { pipeline, stages } = found;
  const [latest, all] = await Promise.all([places(db), db.selectMany<Stage>('stages', {}, 5000)]);
  const byId = new Map(all.map((s) => [s.id, s]));
  const lastOf = (pipelineId: string) => Math.max(...all.filter((s) => s.pipeline_id === pipelineId).map((s) => s.position));

  let moved = 0;
  for (const place of latest.values()) {
    if (place.pipeline_id === pipeline.id) continue;
    const was = byId.get(place.stage_id);
    const end = stages.length - 1;
    const middle = Math.min(Math.max(was?.position ?? 0, 1), Math.max(end - 1, 1));
    const to =
      (was && stages.find((s) => same(s.name, was.name))) ??
      stages[!was || was.position === 0 ? 0 : was.position === lastOf(was.pipeline_id) ? end : middle]!;
    await db.update('opportunities', place.id, { pipeline_id: pipeline.id, stage_id: to.id });
    moved += 1;
  }
  return moved;
}

/** Who they are, read before a build so that nobody the agent was not told about is written to. */
export async function waitingIds(orgId: string): Promise<string[]> {
  return withOrg(orgId, neverFollowedUp);
}

/**
 * Puts them into the follow-up a new lead gets today: all of them, or only
 * those named. Returns how many, and into what.
 */
export async function startWaitingLeads(orgId: string, only?: string[]): Promise<{ started: number; into: string[] }> {
  return withOrg(orgId, (db) => startWaitingWith(db, only));
}

export async function startWaitingWith(
  db: OrgDb,
  only?: string[],
  now = new Date(),
): Promise<{ started: number; into: string[] }> {
  const found = await firstPipeline(db);
  const first = found?.stages[0];
  if (!first) return { started: 0, into: [] };
  const into = startedByArriving(first.name, await arrivalRows(db));
  if (!into.length) return { started: 0, into: [] };

  // Asked again here, so nobody who has been started meanwhile is started twice.
  const still = await neverFollowedUp(db);
  const people = only ? still.filter((id) => only.includes(id)) : still;
  for (const contactId of people) {
    for (const sequence of into) await startSequence(db, sequence.id, contactId, now);
  }
  return { started: people.length, into: into.map((s) => s.name) };
}

/** How many are waiting for a follow-up that already exists, for the Automations screen. */
export async function waitingLeads(orgId: string): Promise<{ waiting: number; into: string[] }> {
  return withOrg(orgId, async (db) => {
    const first = (await firstPipeline(db))?.stages[0];
    // Not while it is paused: starting it would send them nothing.
    const into = first ? startedByArriving(first.name, await arrivalRows(db)).filter((s) => !s.paused_at) : [];
    return { waiting: into.length ? (await neverFollowedUp(db)).length : 0, into: into.map((s) => s.name) };
  });
}
