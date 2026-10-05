import { Catalog, type BuildPlan, type Effect } from '@monabright/shared';
import { withOrg, type OrgDb } from '@monabright/db';
import { ALL_ACTIONS } from './actions.js';
import { planProblems } from './plan-checks.js';

/**
 * Applies a build plan.
 *
 * Deterministic. No model is involved past this point — by the time the plan
 * arrives here it has been validated against the catalog, ordered by
 * dependency, and approved by the owner.
 *
 * If any step fails, everything already created is removed, so a client is
 * never left with half a CRM.
 */

export const catalog = ALL_ACTIONS.reduce((c, a) => c.register(a), new Catalog());

export interface ApplyResult {
  ok: boolean;
  effects: Effect[];
  failedAt?: { actionId: string; error: string };
}

export async function applyPlan(
  orgId: string,
  buildPlanId: string,
  plan: BuildPlan,
): Promise<ApplyResult> {
  const resolved = catalog.resolve(plan);
  if (!resolved.ok) {
    return { ok: false, effects: [], failedAt: { actionId: 'plan', error: resolved.errors.join('; ') } };
  }


  return withOrg(orgId, async (db) => {
    const done: Effect[] = [];

    for (const step of resolved.steps) {
      try {
        const effects = await step.action.apply({ orgId, db }, step.input);
        done.push(...effects);
        await recordEffects(db, buildPlanId, step.action.id, effects);
      } catch (err) {
        await rollback(db, done);
        await db.update('build_plans', buildPlanId, { status: 'rolled_back' });
        return {
          ok: false,
          effects: [],
          failedAt: { actionId: step.action.id, error: message(err) },
        };
      }
    }

    await db.update('build_plans', buildPlanId, { status: 'applied' });
    // What was made. A row only retired (a replaced workflow) was not.
    return { ok: true, effects: done.filter((e) => !e.restore) };
  });
}

async function recordEffects(db: OrgDb, buildPlanId: string, actionId: string, all: Effect[]) {
  // build_effects is what a build made. A row it only retired belongs to an
  // earlier build, and anything that later undoes this one must not touch it.
  const effects = all.filter((e) => !e.restore);
  if (effects.length === 0) return;
  await db.insertMany(
    'build_effects',
    effects.map((e) => ({
      build_plan_id: buildPlanId,
      action_id: actionId,
      entity: e.entity,
      entity_id: e.entityId,
    })),
  );
}

/** Newest first, so children go before the rows they reference. */
async function rollback(db: OrgDb, effects: Effect[]): Promise<void> {
  for (const effect of [...effects].reverse()) {
    try {
      if (effect.restore) await db.update(effect.entity, effect.entityId, effect.restore);
      else await db.deleteById(effect.entity, effect.entityId);
    } catch {
      // A failed cleanup must not mask the original error. The build_effects
      // rows stay, so anything orphaned is still traceable.
    }
  }
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Plain-English summary of a plan, for the owner's approval screen.
 *
 * Also where a whole plan is checked as a whole (plan-checks.ts). Only here,
 * not in applyPlan: this is the path every plan an owner approves came
 * through, and it is the only place a plan is known to be the whole build
 * rather than an addition to one already standing.
 */
/**
 * Steps that make the agent's request work rather than being part of it:
 * consent and the carrier pages before any text, the phone the alerts go to,
 * the carrier registration.
 */
const SUPPORT = new Set(['consent.enable', 'notify.enable', 'a2p.register']);

/**
 * The plan in two parts, for the approval screen: what they asked for, and
 * what is switched on so that it works.
 *
 * The owner: build only what the agent asked for — "Publish your Privacy
 * Policy and Terms pages" listed as step 1 of a BPM follow-up read as pages
 * nobody asked for. They are still built (texting without consent capture is
 * not an option), but shown as what they are.
 */
export function describePlan(plan: BuildPlan): { asked: string[]; support: string[] } {
  const resolved = catalog.resolve(plan);
  if (!resolved.ok) return { asked: [], support: [] };
  const asked: string[] = [];
  const support: string[] = [];
  for (const s of resolved.steps) (SUPPORT.has(s.action.id) ? support : asked).push(s.action.preview(s.input));
  return { asked, support };
}

export function previewPlan(plan: BuildPlan): { ok: boolean; lines: string[]; errors?: string[] } {
  const resolved = catalog.resolve(plan);
  if (!resolved.ok) return { ok: false, lines: [], errors: resolved.errors };
  const problems = planProblems(resolved.steps);
  if (problems.length) return { ok: false, lines: [], errors: problems };
  return { ok: true, lines: resolved.steps.map((s) => s.action.preview(s.input)) };
}
