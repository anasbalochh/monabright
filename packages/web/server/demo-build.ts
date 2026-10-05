import { catalog, previewPlan } from '@monabright/blocks';
import type { BuildPlan, Diagnosis, Effect } from '@monabright/shared';
import { MemoryDb } from './memory-db.js';
import { SMS_STEPS } from './coach-scripted.js';

/**
 * Demo mode's Builder.
 *
 * The real Builder is a model that picks actions from the catalog. This picks
 * the same actions from the same catalog by rule, so the screens downstream
 * are exercising real code: the plan is validated by catalog.resolve(),
 * ordered by the same topological sort, and previewed by the same
 * previewPlan() the owner approves in live mode.
 *
 * What is fixed here is the choice of actions. Everything after the choice is
 * the production path.
 */

export function demoPlan(d: Diagnosis): BuildPlan {
  const actions: BuildPlan['actions'] = [];

  // Deliberately out of dependency order. consent.enable is declared as a
  // requirement by form.create and sequence.create, and the executor sorts
  // it first — worth seeing that work rather than assuming it.
  const pipeline = d.requested.pipelines[0];
  if (pipeline) {
    actions.push({ actionId: 'pipeline.create', input: { name: pipeline.name, stages: pipeline.stages } });
  }

  actions.push({
    actionId: 'field.define',
    input: {
      key: 'lead_source',
      label: 'Lead source',
      kind: 'select',
      options: d.leadFlow.sources.length ? d.leadFlow.sources : ['Bought leads', 'Referral', 'Warm market'],
    },
  });

  if (d.requested.forms[0]) {
    actions.push({
      actionId: 'form.create',
      input: {
        name: d.requested.forms[0].name,
        slug: 'lead-capture',
        fields: [
          { key: 'first_name', label: 'First name', required: true },
          { key: 'phone', label: 'Mobile', required: true },
          { key: 'email', label: 'Email', required: false },
        ],
      },
    });
  }

  const sequence = d.requested.sequences[0];
  if (sequence) {
    /**
     * Alerts to the owner's phone, and the last step that uses them.
     *
     * The build library ends nearly every pattern this way: the automation
     * does what it can, then it tells the agent to pick up the phone. A demo
     * whose follow-up simply stops after the last text shows a prospect
     * something less than the product does.
     */
    actions.push({
      actionId: 'notify.enable',
      input: { phone: d.business.phone, timezone: 'America/New_York', quietHours: true },
    });

    const steps = SMS_STEPS.slice(0, sequence.stepCount).map((s) => ({ ...s, audience: 'contact' }));
    if (sequence.channel === 'sms') {
      steps.push({
        waitHours: 72,
        body: 'Call {first_name} — three texts and no reply, so this one needs you.',
        audience: 'owner',
      });
    }

    actions.push({
      actionId: 'sequence.create',
      input: {
        name: sequence.name,
        channel: sequence.channel,
        steps,
        expectedContactsPerDay: Math.max(1, Math.round((d.leadFlow.monthlyVolume ?? 40) / 30)),
      },
    });
  }

  actions.push({
    actionId: 'consent.enable',
    input: {
      marketingText: CONSENT_MARKETING,
      transactionalText: CONSENT_TRANSACTIONAL,
    },
  });

  /**
   * Carrier registration is deliberately NOT planned here.
   *
   * A real build includes `a2p.register`, and without it nothing a client
   * provisions can actually send. The demo leaves it out for a reason that is
   * about the demo rather than about the product: a demo has no publicly
   * reachable Privacy Policy — it runs on localhost — so the action refuses,
   * correctly, and the executor rolls the whole build back. Planning a step
   * that cannot succeed is not honesty, it is a broken demo.
   *
   * What that costs is worth writing down: a prospect watching this sees a
   * follow-up built and does not see the three-week carrier review standing
   * between it and a first message. Whoever runs the demo has to say that
   * part out loud.
   */

  return { actions };
}

export function planWithPreview(d: Diagnosis): {
  ok: boolean;
  plan: BuildPlan;
  lines: string[];
  errors?: string[];
} {
  const plan = demoPlan(d);
  const preview = previewPlan(plan);
  return { ok: preview.ok, plan, lines: preview.lines, errors: preview.errors };
}

export interface DemoApplyResult {
  ok: boolean;
  effects: Effect[];
  created: { table: string; count: number }[];
  failedAt?: { actionId: string; error: string };
}

/**
 * Applies a plan against the in-memory database.
 *
 * Mirrors applyPlan() in packages/blocks, minus withOrg and the build_effects
 * rows, which both need a real database. The important half — resolve, order,
 * apply each action's real body, roll back on failure — is the same, so a
 * refusal here is a genuine refusal and not a message we wrote.
 */
export async function demoApply(
  orgId: string,
  brandTier: string,
  plan: BuildPlan,
  /** The approved Diagnosis, so the demo org carries what the live one would. */
  business?: Diagnosis['business'],
): Promise<DemoApplyResult> {
  const resolved = catalog.resolve(plan);
  if (!resolved.ok) {
    return { ok: false, effects: [], created: [], failedAt: { actionId: 'plan', error: resolved.errors.join('; ') } };
  }

  const db = new MemoryDb(orgId, { brandTier, business });
  const done: Effect[] = [];

  for (const step of resolved.steps) {
    try {
      done.push(...(await step.action.apply({ orgId, db }, step.input)));
    } catch (err) {
      for (const effect of [...done].reverse()) {
        if (effect.restore) await db.update(effect.entity, effect.entityId, effect.restore);
        else await db.deleteById(effect.entity, effect.entityId);
      }
      return {
        ok: false,
        effects: [],
        created: [],
        failedAt: { actionId: step.action.id, error: err instanceof Error ? err.message : String(err) },
      };
    }
  }

  return { ok: true, effects: done.filter((e) => !e.restore), created: db.summary() };
}

/**
 * Consent wording.
 *
 * consent.enable refuses to publish without STOP, HELP, a message frequency
 * line and a never-shared-or-sold line, because those four are the most
 * common cause of a carrier rejection. This text is here to satisfy that
 * check honestly, not to work around it.
 */
const CONSENT_MARKETING =
  'By providing your mobile number you agree to receive text messages about coverage ' +
  'and appointments from us. Message frequency varies. Message and data rates may apply. ' +
  'Reply STOP to opt out at any time, or HELP for help. Your information will never be ' +
  'shared or sold to third parties.';

const CONSENT_TRANSACTIONAL =
  'We may text you about appointments, applications and policy servicing. Message ' +
  'frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for ' +
  'help. Your information is never shared or sold.';
