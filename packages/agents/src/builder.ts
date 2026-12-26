import { zodToJsonSchema } from 'zod-to-json-schema';
import { BuildPlan, MAX_PLAN_ACTIONS, type Diagnosis } from '@monabright/shared';
import {
  catalog,
  expandTemplate,
  previewPlan,
  SEQUENCE_TEMPLATES,
  speakableBusiness,
  templateFor,
  withCompliantWording,
} from '@monabright/blocks';
import type { OrgDb } from '@monabright/db';
import { builderKnowledgePrompt, planForShape, type BusinessShape } from '@monabright/knowledge';
import { runAgent, type Tool } from './run.js';

/**
 * The Builder.
 *
 * It plans. It does not build. Its entire vocabulary is the catalog, and its
 * output is a list of typed actions that code validates and applies.
 *
 * Note there are no tools here beyond one that submits a plan — the Builder
 * has no way to reach the database even if it tried.
 */

/**
 * An action's input, as the schema the executor will check it against.
 *
 * The catalog used to list each action's id and description and nothing else,
 * and submit_plan declared `input` as any object — so the Builder guessed the
 * field names and learned them from rejections, one round trip at a time.
 * Measured: four submissions for one plan, the first three refused for things
 * like a field kind of "birthday" (a trigger kind) and a trigger with no name.
 * On Haiku that was 46 seconds against a 60-second host limit.
 *
 * About 1,650 tokens for the whole catalog, in the system prompt, which is
 * cached — against roughly 1,500 output tokens and a full model call for every
 * rejection it prevents.
 */
function inputShape(action: { id?: string; input: unknown }): string {
  /**
   * sequence.create as the Builder should write it: a template, not steps.
   * Shown the executor's own schema — steps required, no template field — it
   * wrote steps every time and was sent back, a whole extra model call.
   */
  if (action.id === 'sequence.create') {
    return JSON.stringify({
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Exactly as the approved summary names it.' },
        channel: { type: 'string', enum: ['sms', 'email'] },
        template: { type: 'string', enum: [...SEQUENCE_TEMPLATES.map((t) => t.id), 'custom'] },
        expectedContactsPerDay: { type: 'integer', minimum: 1 },
        steps: { type: 'array', description: 'Only with template "custom". Otherwise leave out: code writes the steps.' },
      },
      required: ['name', 'channel', 'template'],
    });
  }
  const schema = zodToJsonSchema(action.input as never, {
    target: 'openApi3',
    $refStrategy: 'none',
  }) as Record<string, unknown>;
  delete schema.$schema;
  return JSON.stringify(schema);
}

const SYSTEM = `You turn a diagnosis into a build plan for a CRM.

You do not build anything. You choose actions from the catalog below and
supply their arguments. Code validates your plan, shows it to the business
owner in plain English, and then applies it.

# Rules

1. Build exactly what the diagnosis lists under "requested" — the summary the
   owner read and approved — and nothing else. Every pipeline, sequence, form,
   dashboard and custom field in the plan must be one listed there, under the
   SAME name. A plan with anything extra is sent back. What is always allowed
   on top: consent.enable, notify.enable, the trigger that starts a
   requested sequence, the date field that trigger reads — and a2p.register,
   but only when a text (sms) sequence is requested.

   Read "painPoints" first. Every item under "requested" is there to answer one
   of them — a sequence answers leads going cold, a form answers leads having
   no way to arrive, a pipeline answers leads living in a spreadsheet. Use
   that to write each one well — the wording, the timing — but keep the names
   exactly as "requested" has them; they are what the owner approved.

2. Do not act on a field whose confidence is "assumed" or "missing" where
   getting it wrong would matter. Leave it out; the owner is asked directly.

0. Be quick. Call submit_plan straight away, with at most three short lines
   of reasoning before it. The owner is watching a spinner.

3. Follow-up wording comes from the template library below, not from you.
   For every sequence.create pass { name, channel, template } and nothing
   else — no steps. Code writes the steps from a tested template, with the
   owner's name and business filled in. Pick the template whose "use when"
   fits what that sequence is for. Only when no template fits at all, write
   the steps yourself and pass template: "custom"; that is rare. The number
   of messages is the template's — never write your own to match a count.
   consent.enable takes {}: code writes the wording.

4. consent.enable comes before anything that sends. Ordering is handled for
   you, but include it whenever you create a sequence or a form.

   And whenever the plan sends a TEXT, include a2p.register too. Without a
   carrier registration every message this business sends is refused, so a
   plan with an SMS sequence and no registration builds a follow-up that can
   never go out. Do not pass the legal details to it — it reads them from what
   the owner already confirmed. What you write is what the messaging programme
   is and how someone comes to be on the list, and a reviewer at the carrier
   reads both, so write them plainly and truthfully. Email-only plans do not
   need it: 10DLC is a registration for texts.

5. Prefer fewer actions. A small system that works beats a large one that
   confuses the owner on their first day.

6. The scenario below was matched to this business by code, from the build
   library. It is reference for HOW to build what was requested — the
   cadence, the channel, where a human takes over — never a list of extra
   things to build. Use a pattern only for an item under "requested" that it
   fits. A pattern listed as not buildable yet must not be planned at all.

7. Never invent message wording that makes a claim. Copy about products, tax
   or health needs the owner's approval (WFB-RUL-011), and nothing you write
   may promise a return or a guarantee. Plain, short, from the agent's own
   name.

8. Finish a pattern where a human has to take over. Most of these end with
   something only the agent can do — call this person, they have gone quiet.
   That is a sequence step with audience "owner": it texts the agent's own
   phone, and \`{first_name}\` puts the contact's name in it.

   A pattern whose last step is a message to a lead who has already ignored
   three is not finished, it just stops. And whenever you use an owner step,
   notify.enable must be in the same plan, with the owner's phone exactly as
   the diagnosis gives it — never a number you assembled or tidied.

9. A follow-up can start on its own, three different ways, and picking the
   wrong one is how a pattern ends up never firing.

   A DATE on the contact record coming round — a renewal, a deadline, a
   birthday. kind "date_field" or "birthday". Needs three things in the same
   plan: field.define for the date itself, sequence.create for what starts,
   and the trigger naming that sequence.

   A LEAD ARRIVING AT A STAGE — marked a no-show, moved to thinking it over,
   won. kind "stage_change", naming a stage the pipeline in this plan
   actually has. This is what most of the proven patterns run on, so the
   pipeline must have the stages they need: a no-show follow-up needs a
   "No Show" stage to fire on. A new lead arrives on the FIRST stage, and a
   stage_change on that stage is what starts on arrival.

   A sequence with no trigger is what every new lead starts when they
   arrive. So a requested sequence meant for another moment — a no-show, a
   birthday, a renewal — must have its trigger, or it will be sent to every
   new lead instead.

   A DAY ON THE CALENDAR, for everybody rather than for one person. kind
   "recurring_yearly" with onMonth and onDay (the holiday text, the annual
   review nudge), or "recurring_weekly" with onWeekday (the training night
   reminder). Fixed dates only — nothing works out when Easter is.

10. A recurring send with no group named goes to EVERY contact.

    For a business with a downline that means the owner's Christmas message
    lands on their own agents alongside their clients. So when you plan one,
    plan the audience with it: segment.create names a group, and the trigger
    names that group in segmentName. The usual shape is field.define for a
    role field, then a segment that filters it out
    (notCustom: {key, equals}).

    Leave segmentName off only when the send genuinely is for the whole list,
    and only say so if the diagnosis tells you the whole list is clients.
    Groups are for the calendar sends; a trigger that fires off one person's
    date is already about that person, and naming a group there is refused.

# Follow-up templates

${SEQUENCE_TEMPLATES.map(
  (t) => `- ${t.id}: ${t.useWhen} Channels: ${[t.sms && 'sms', t.email && 'email'].filter(Boolean).join(', ')}.`,
).join('\n')}

# Catalog

Each action's input must match the schema given with it exactly — the
field names, which fields are required, and the allowed values. A plan that
does not match is sent back, and every round trip is time the owner spends
waiting. At most ${MAX_PLAN_ACTIONS} actions in one plan — when the patterns add up to more,
build what the diagnosis asks for first and leave the rest out.

${catalog
  .all()
  .map((a) => `- ${a.id}: ${a.description}\n  input: ${inputShape(a)}`)
  .join('\n')}

${builderKnowledgePrompt()}

Call submit_plan once, with the full plan.`;

/**
 * The business shape the scenario matrix asks for, read off the Diagnosis.
 *
 * Three of its six fields have nowhere to come from yet, and they are defaulted
 * rather than guessed — writing that down here because the honest version is
 * more useful than a shape that looks complete:
 *
 *   owners      the library distinguishes a solo advisor from a two-owner
 *               couple, and the Diagnosis has no field for it. `teamSize` is
 *               the downline, which is a different thing. Defaults to 1.
 *   runsEvents  whether they run a repeating public session. Not asked.
 *   partTime    selling around a day job, which changes the cadence and the
 *               wording. Not asked.
 *
 * Country is assumed US because `BusinessDetails` only holds a two-letter
 * state and a postal code. That assumption is load-bearing: the library's
 * non-US scenario is a different compliance regime, not a variation, and one
 * of the two teams this dataset came from is in Canada.
 */
function shapeFromDiagnosis(d: Diagnosis): BusinessShape {
  return {
    owners: 1,
    recruiting: d.practice.teamSize > 0 || d.requested.trackTeam,
    booksAppointments: d.operations.booksAppointments ?? false,
    runsEvents: false,
    country: 'US',
    partTime: false,
  };
}

/** What the Builder is told, for the tests that check it is told enough. */
export function builderSystemPrompt(): string {
  return SYSTEM;
}

/**
 * Which proven patterns fit this business, decided by code.
 *
 * Section 4 of the build library is a lookup table worked out across real
 * accounts. Handing the model the table and asking it to pick would be
 * re-deriving, fresh and differently each time, an answer that has already
 * been tested — so the match is computed and the result is an instruction.
 *
 * The deferred half is included on purpose. The Builder needs to know a
 * pattern was considered and ruled out, or it will reach for it.
 */
export function scenarioBrief(diagnosis: Diagnosis): string {
  const { scenario, ready, notYet } = planForShape(shapeFromDiagnosis(diagnosis));

  const fits = ready
    .map(({ id, title, support }) => {
      const cadence = support.cadenceHours
        ? ` — ${support.cadenceHours.length} touches by ${support.channel ?? 'sms'}`
        : '';
      const manual = support.missing ? `\n    (${support.missing})` : '';
      return `  ${id}  ${title}${cadence}${manual}`;
    })
    .join('\n');

  const deferred = notYet.map((n) => `  ${n.id}  ${n.title} — ${n.missing}`).join('\n');

  return [
    `# Matched scenario: ${scenario.scenarioId}, ${scenario.title}`,
    '',
    'Proven patterns for this kind of business. Reference for how to build what',
    'was requested — not a list of things to add:',
    fits || '  (none)',
    '',
    carrierConnected()
      ? ''
      : 'No text-message carrier is connected yet: do NOT plan a2p.register. Text sequences\n' +
        'may still be built; they are held until a carrier is connected.\n',
    'Considered and NOT buildable yet. Do not plan these, and do not substitute',
    'something else for them — they are listed so you know they were weighed:',
    deferred || '  (none)',
    scenario.notes.length ? `\nNotes for this business:\n${scenario.notes.map((n) => `  - ${n}`).join('\n')}` : '',
  ].join('\n');
}

export interface PlanResult {
  ok: boolean;
  plan?: BuildPlan;
  preview?: string[];
  errors?: string[];
  runId: string;
}

/**
 * The one tool the Builder has. Checks a plan against the catalog as it is
 * submitted, so problems go back to the model inside the same run.
 */
/**
 * What in a plan the owner did not ask for.
 *
 * The owner approves a summary, and the build must be that summary. A real
 * plan built follow-ups for no-shows, birthdays, renewals and recruits for an
 * owner whose summary asked for none of them, because the prompt also handed
 * the Builder a list of "patterns to build" and it followed that instead. The
 * prompt is fixed too, but this part does not depend on the model reading it:
 * names are compared in code.
 */
/**
 * Whether a text-message carrier is connected to this deployment.
 *
 * Without one, carrier registration is paperwork for a service nobody has
 * signed up for, and it was being planned anyway — the owner asked why the
 * build included something the product does not have.
 */
export const carrierConnected = (): boolean =>
  Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);

export function beyondRequest(
  plan: BuildPlan,
  requested: Diagnosis['requested'],
  carrier = carrierConnected(),
): string[] {
  const norm = (s: string) => s.trim().toLowerCase();
  const inputs = <T>(id: string) =>
    plan.actions.filter((a) => a.actionId === id).map((a) => (a.input ?? {}) as T);
  const list = (names: string[]) => (names.length ? names.map((n) => `"${n}"`).join(', ') : 'none');
  const problems: string[] = [];

  const check = (kind: string, planned: string[], allowed: string[]) => {
    const ok = new Set(allowed.map(norm));
    for (const name of planned) {
      if (!ok.has(norm(name))) {
        problems.push(
          `${kind} "${name}" is not in the approved summary. Requested: ${list(allowed)}. ` +
            'Remove it, or use the requested name exactly.',
        );
      }
    }
  };

  check('sequence', inputs<{ name: string }>('sequence.create').map((s) => s.name), requested.sequences.map((s) => s.name));
  check('pipeline', inputs<{ name: string }>('pipeline.create').map((p) => p.name), requested.pipelines.map((p) => p.name));
  check('form', inputs<{ name: string }>('form.create').map((f) => f.name), requested.forms.map((f) => f.name));
  check('dashboard', inputs<{ name: string }>('dashboard.create').map((d) => d.name), requested.dashboards);

  // A field is in scope when it was requested, or when a trigger in this plan
  // reads it — a requested birthday message needs the birthday somewhere.
  const readByTrigger = inputs<{ sourceField?: string }>('trigger.create')
    .map((t) => t.sourceField ?? '')
    .filter(Boolean);
  check(
    'custom field',
    inputs<{ key: string }>('field.define').map((f) => f.key),
    [...requested.customFields.map((f) => f.key), ...readByTrigger],
  );

  // Carrier registration is for text messages. With none requested it is a
  // one-to-three-week review for nothing.
  if (!requested.sequences.some((s) => s.channel === 'sms') && plan.actions.some((a) => a.actionId === 'a2p.register')) {
    problems.push('a2p.register is only for text messages, and no text follow-up was requested. Remove it.');
  }

  if (!carrier && plan.actions.some((a) => a.actionId === 'a2p.register')) {
    problems.push(
      'a2p.register: no text-message carrier is connected to this deployment, so there is nothing ' +
        'to register with. Remove it.',
    );
  }

  /**
   * And nothing requested left out.
   *
   * The other half of the same promise: the build is the summary. A plan that
   * quietly dropped the approved lead form would pass every other check.
   */
  const leftOut = (kind: string, wanted: string[], planned: string[]) => {
    const have = new Set(planned.map(norm));
    for (const name of wanted) {
      if (!have.has(norm(name))) {
        problems.push(`${kind} "${name}" is in the approved summary but not in this plan. Add it, under that exact name.`);
      }
    }
  };
  leftOut('sequence', requested.sequences.map((s) => s.name), inputs<{ name: string }>('sequence.create').map((s) => s.name));
  leftOut('pipeline', requested.pipelines.map((p) => p.name), inputs<{ name: string }>('pipeline.create').map((p) => p.name));
  leftOut('form', requested.forms.map((f) => f.name), inputs<{ name: string }>('form.create').map((f) => f.name));
  leftOut('dashboard', requested.dashboards, inputs<{ name: string }>('dashboard.create').map((d) => d.name));
  if (requested.trackTeam && !plan.actions.some((a) => a.actionId === 'team.enable')) {
    problems.push('team.enable: team tracking is in the approved summary but not in this plan. Add it.');
  }

  if (!requested.trackTeam && plan.actions.some((a) => a.actionId === 'team.enable')) {
    problems.push('team.enable is not in the approved summary (team tracking was not requested). Remove it.');
  }
  return problems;
}

type DashboardInput = {
  metrics?: string[];
  targets?: { key: string; label: string; target: number; deadline?: string }[];
} & Record<string, unknown>;

/**
 * The owner's own targets on the dashboard, and tracked by it.
 *
 * Seen in production: a team leader said "promote 2 agents and hit $250,000
 * in team premium", and the dashboard came out tracking "Agent CE Status" and
 * "Team Active Status" with no target at all — so the one thing the brief
 * asks of it, where they stand against where they need to be, it could not
 * say. The targets are the owner's words, so code puts them in; the model
 * still chooses the other signals.
 */
export function withOwnerTargets(
  input: DashboardInput,
  targets: Diagnosis['goals']['targets'],
): DashboardInput {
  const have = new Map((input.targets ?? []).map((t) => [t.key, t]));
  /**
   * The same target under another key. Seen live: the plan had
   * "appointments_set" at 40 and the owner's goal came in as "appointments" at
   * 40, so both went in and every card on the dashboard showed twice. Same
   * label, or the same kind of count with the same number, is the same target.
   * Two targets of one kind with different numbers (team and own premium)
   * are both kept.
   */
  const label = (s: string) => s.trim().toLowerCase();
  const already = (t: { key: string; label: string; target: number }) =>
    [...have.values()].some(
      (h) =>
        label(h.label) === label(t.label) ||
        (noun(h.key) !== '' && noun(h.key) === noun(t.key) && Number(h.target) === Number(t.target)),
    );
  for (const t of targets) {
    if (!have.has(t.key) && !already(t)) {
      have.set(t.key, {
        key: t.key,
        label: t.label,
        target: t.target,
        ...(t.deadline && /^\d{4}-\d{2}-\d{2}$/.test(t.deadline) ? { deadline: t.deadline } : {}),
      });
    }
  }
  const merged = [...have.values()].slice(0, 12);
  const metrics = [...new Set([...merged.map((t) => t.key), ...(input.metrics ?? [])])].slice(0, 12);
  return { ...input, metrics, targets: merged };
}

/**
 * What a dashboard tracks, decided in code.
 *
 * The Builder chose "Agent CE Status" and "Team Active Status" as numbers to
 * record — statuses, not counts, so nothing could ever be worked out from
 * them. These are the numbers a life insurance agent or team leader actually
 * reports, plus whatever the owner is aiming at.
 */
export function dashboardMetrics(targetKeys: string[], team: boolean): string[] {
  const base = team
    ? ['team_premium', 'policies_issued', 'appointments_set', 'active_agents', 'new_recruits', 'chargebacks']
    : ['new_leads', 'appointments_set', 'applications_submitted', 'policies_issued', 'premium_written'];
  // One number per thing: a target on "policies_monthly" and a metric
  // "policies_issued" asked the owner for the same count twice.
  const covered = new Set(targetKeys.map(noun).filter(Boolean));
  return [...new Set([...targetKeys, ...base.filter((m) => !covered.has(noun(m)))])].slice(0, 12);
}

/** What a metric counts, whatever it is called. */
function noun(key: string): string {
  return /polic|premium|appointment|lead|recruit|application|chargeback|agent/i.exec(key)?.[0]?.toLowerCase() ?? '';
}

/**
 * Follow-ups that belong to a moment, not to a new lead.
 *
 * A sequence with no trigger is what every new lead starts on arrival. Seen
 * in a Chrome run: a client check-in ("thank you for trusting me with your
 * coverage") was built with no trigger, on an account whose pipeline was
 * already there — the Builder did not know its stages — so every new lead
 * would have been thanked for a policy they never bought. A follow-up made
 * from one of these templates starts when someone reaches the stage it is
 * for; the trigger is added here on a stage the account or this plan has, or
 * the plan goes back with the stages to choose from.
 */
const STARTS_AT: Record<string, { stage: RegExp; moment: string }> = {
  new_client: { stage: /\b(issued|won|sold|placed|in force|closed won|client)\b/i, moment: 'a policy is issued' },
  no_show: { stage: /no[\s-]?show/i, moment: 'a lead misses an appointment' },
  thinking_it_over: { stage: /thinking|quoted|undecided/i, moment: 'a lead asks for time to think' },
};

export function withStageTriggers(
  actions: { actionId?: string; input?: unknown }[],
  existingStages: string[],
  ownerState = '',
): string | null {
  const planStages = actions
    .filter((a) => a?.actionId === 'pipeline.create')
    .flatMap((a) => ((a.input as { stages?: unknown })?.stages as string[] | undefined) ?? []);
  const stages = [...new Set([...planStages, ...existingStages])];
  for (const a of [...actions]) {
    if (a?.actionId !== 'sequence.create') continue;
    const seq = (a.input ?? {}) as { name?: string; channel?: 'sms' | 'email' };
    const id = templateFor(seq.name ?? '', seq.channel ?? 'sms');
    const rule = id ? STARTS_AT[id] : undefined;
    if (!rule || !seq.name) continue;
    const triggered = actions.some(
      (t) => t?.actionId === 'trigger.create' && (t.input as { sequenceName?: string })?.sequenceName === seq.name,
    );
    if (triggered) continue;
    const stage = stages.find((st) => rule.stage.test(st));
    if (!stage) {
      return (
        `"${seq.name}" is for when ${rule.moment}, so it must start on that stage, not on every new lead. ` +
        `Add trigger.create kind "stage_change" naming one of these stages: ${stages.join(', ') || '(none — add the stage to a pipeline in this plan)'}.`
      );
    }
    actions.push({
      actionId: 'trigger.create',
      input: {
        name: `Start ${seq.name}`.slice(0, 80),
        kind: 'stage_change',
        onStage: stage,
        sequenceName: seq.name,
        ...(ownerState ? { timezone: timezoneFor(ownerState) } : {}),
      },
    });
  }
  return null;
}

export function submitPlanTool(
  onAccept: (plan: BuildPlan) => void,
  requested?: Diagnosis['requested'],
  businessName = '',
  targets: Diagnosis['goals']['targets'] = [],
  ownerName = '',
  ownerPhone = '',
  /** The name exactly as the agent chose it for their workflows — used whole. */
  displayName = '',
  /** The business's state, for the timezone a trigger and the quiet hours run in. */
  ownerState = '',
  /** Stages already on the agent's CRM, which a trigger may start on. */
  existingStages: string[] = [],
): Tool {
  return {
    name: 'submit_plan',
    description: 'Submit the ordered list of build actions.',
    input_schema: {
      type: 'object',
      properties: {
        actions: {
          type: 'array',
          maxItems: MAX_PLAN_ACTIONS,
          items: {
            type: 'object',
            properties: {
              actionId: { type: 'string' },
              input: { type: 'object' },
            },
            required: ['actionId', 'input'],
          },
        },
      },
      required: ['actions'],
    },
    async run(input) {
      /**
       * Over the limit, said with the numbers.
       *
       * zod's own message is "Array must contain at most 20 element(s)",
       * which does not say how far over. Measured: the Builder answered it
       * by dropping one action at a time — 25, 24, 23, 22 — four rejected
       * plans and no plan at the end.
       */
      const count = (input as { actions?: unknown[] } | null)?.actions?.length ?? 0;
      if (count > MAX_PLAN_ACTIONS) {
        return {
          accepted: false,
          problems: [
            `This plan has ${count} actions and the limit is ${MAX_PLAN_ACTIONS}. Remove at least ` +
              `${count - MAX_PLAN_ACTIONS}: keep what the diagnosis asks for, drop whole patterns ` +
              '(a sequence and its trigger together) that it does not.',
          ],
        };
      }
      // Consent wording is written by code, never left to the model. See
      // withCompliantWording in blocks.
      for (const a of (input as { actions?: { actionId?: string; input?: unknown }[] })?.actions ?? []) {
        if (a?.actionId === 'consent.enable') {
          a.input = withCompliantWording((a.input ?? {}) as never, businessName);
        }
        // The business's own clock. Everything defaulted to New York, so a
        // Texas agent's recruit check-in fired an hour early by their day.
        if ((a?.actionId === 'trigger.create' || a?.actionId === 'notify.enable') && ownerState) {
          const input = (a.input ?? {}) as { timezone?: string };
          if (!input.timezone) a.input = { ...input, timezone: timezoneFor(ownerState) };
        }
        if (a?.actionId === 'dashboard.create') {
          const withTargets = targets.length
            ? withOwnerTargets((a.input ?? {}) as DashboardInput, targets)
            : ((a.input ?? {}) as DashboardInput);
          a.input = {
            ...withTargets,
            // Numbers the agent enters. Reading them from the agency's back
            // office is not offered (client decision, 2026-12-14: the
            // compliance risk of pulling agency data is not one to market).
            source: 'manual',
            metrics: dashboardMetrics(
              (withTargets.targets ?? []).map((t) => t.key),
              Boolean(requested?.trackTeam),
            ),
          };
        }
        if (a?.actionId === 'sequence.create') {
          const seq = (a.input ?? {}) as { name?: string; template?: string; channel?: 'sms' | 'email'; steps?: unknown };
          const channel = seq.channel ?? 'sms';
          /**
           * The template: the one named, or the one the sequence's own name
           * points to. The second is what keeps a plan fast — seen: the
           * Builder matched the summary's step count, wrote four sequences
           * by hand, every step was refused, and the plan took 42 s. The
           * tested wording wins over hand-written wording whenever the name
           * says what the sequence is for.
           */
          const named = seq.template && seq.template !== 'custom' ? seq.template : null;
          // The name's template first: it is the one the summary counted the
          // steps from, so it is what the owner approved. Seen in a Chrome
          // run: "Lead Follow-up — 5 messages" approved, the Builder picked
          // the referral template, and 4 were built.
          const id = templateFor(seq.name ?? '', channel) ??
            (named && expandTemplate(named, channel, { owner: '', business: '' }) ? named : null);
          if (id) {
            const steps = expandTemplate(id, channel, {
              owner: displayName.trim() || ownerName.split(/\s+/)[0] || speakableBusiness(businessName),
              business: speakableBusiness(businessName),
            })!;
            const { template: _t, ...rest } = seq;
            a.input = { ...rest, steps };
          } else if (named) {
            return {
              accepted: false,
              problems: [
                `sequence.create: template "${named}" has no ${channel} version, or does not exist. ` +
                  `Templates: ${SEQUENCE_TEMPLATES.map((t) => t.id).join(', ')}.`,
              ],
            };
          } else if (seq.template !== 'custom') {
            return {
              accepted: false,
              problems: [
                `sequence.create "${seq.name ?? ''}": pass template (one of ${SEQUENCE_TEMPLATES.map((t) => t.id).join(', ')}) instead of steps. ` +
                  'Only if no template fits at all, pass template: "custom" with your own steps.',
              ],
            };
          } else {
            const { template: _t, ...rest } = seq;
            a.input = rest;
          }
        }
      }
      /**
       * Alerts to the owner need somewhere to go.
       *
       * The templates end with a text to the owner ("call them today"), and
       * without notify.enable in the plan there are no notification settings,
       * so every one of those alerts is silently dropped. Seen in a plan the
       * Builder made from templates. Added here, from the phone the owner
       * confirmed in the summary.
       */
      {
        const actions = (input as { actions?: { actionId?: string; input?: unknown }[] })?.actions ?? [];
        const alerts = actions.some(
          (a) =>
            a?.actionId === 'sequence.create' &&
            ((a.input as { steps?: { audience?: string }[] })?.steps ?? []).some((s) => s.audience === 'owner'),
        );
        const notifying = actions.some((a) => a?.actionId === 'notify.enable');
        if (alerts && ownerPhone && !notifying) {
          actions.push({
            actionId: 'notify.enable',
            input: { phone: ownerPhone, ...(ownerState ? { timezone: timezoneFor(ownerState) } : {}) },
          });
        } else if (alerts && !ownerPhone && !notifying) {
          /**
           * No phone to alert, so no alerts.
           *
           * Sign-up does not ask for a phone. Seen on 2026-12-22: the new
           * lead follow-up kept its alert step, the build refused the
           * sequence for want of notification settings and rolled the whole
           * build back, and the CRM was built again with no follow-up at all.
           * Leads were added and nothing was ever sent. The messages to the
           * lead matter more than the nudge to the owner, so the nudge goes.
           */
          for (const a of actions) {
            if (a?.actionId !== 'sequence.create') continue;
            const seq = (a.input ?? {}) as { steps?: { audience?: string; waitHours?: number }[] };
            if (!seq.steps) continue;
            // The alert's wait stays in the timeline: the message after it
            // goes out when the template says, not a day early.
            const kept: typeof seq.steps = [];
            let carried = 0;
            for (const s of seq.steps) {
              if (s.audience === 'owner') {
                carried += s.waitHours ?? 0;
                continue;
              }
              kept.push(carried ? { ...s, waitHours: (s.waitHours ?? 0) + carried } : s);
              carried = 0;
            }
            seq.steps = kept;
          }
        }
      }
      // Triggers added before the plan is parsed, so they are part of it; a
      // missing stage is reported after the plan is checked against the
      // summary, which is the first thing to fix if both are wrong.
      const stageProblem = withStageTriggers(
        (input as { actions?: { actionId?: string; input?: unknown }[] })?.actions ?? [],
        existingStages,
        ownerState,
      );
      const parsed = BuildPlan.safeParse(input);
      if (!parsed.success) {
        return { accepted: false, problems: parsed.error.issues.map((i) => i.message) };
      }
      // Validate against the catalog here so the model can correct itself
      // in the same run rather than producing a plan we reject later.
      if (requested) {
        const extra = beyondRequest(parsed.data, requested);
        if (extra.length) return { accepted: false, problems: extra };
      }
      if (stageProblem) return { accepted: false, problems: [stageProblem] };
      const check = previewPlan(parsed.data);
      if (!check.ok) return { accepted: false, problems: check.errors };
      onAccept(parsed.data);
      return { accepted: true, preview: check.lines };
    },
  };
}

export async function planBuild(db: OrgDb, diagnosis: Diagnosis): Promise<PlanResult> {
  let submitted: unknown = null;
  // What the agent's CRM already has, so a trigger can start on it.
  const existingStages = [
    ...new Set(((await db.selectMany<{ name: string }>('stages', {}).catch(() => [])) as { name: string }[]).map((st) => st.name)),
  ];

  const result = await runAgent({
    db,
    task: 'builder.plan',
    agent: 'builder',
    system: SYSTEM,
    maxTurns: 4,
    // Accepted is the end of the job. See stopWhen in run.ts for the wasted
    // fourth call this prevents.
    stopWhen: (tool, result) =>
      tool === 'submit_plan' && (result as { accepted?: boolean } | null)?.accepted === true,
    // The plan is the only output. Without this Haiku once described the plan
    // in prose and stopped, and the owner was told no valid plan was made.
    mustCallTool: true,
    /**
     * Room to write the whole plan in one call.
     *
     * The default 4,096 is a sensible ceiling for a conversational reply and
     * the wrong one here: a plan carries the actual message bodies of every
     * sequence, and for a team leader with recruiting and client follow-up it
     * does not fit. It stopped mid-tool-call, twice, in production — the run
     * recorded ok and the plan never arrived.
     *
     * Output is billed per token used, not per token allowed, so a larger
     * ceiling costs nothing until it is needed; the spend caps still bind.
     */
    maxTokens: 12_000,
    /**
     * Low effort, because unbounded thinking ate the whole plan.
     *
     * Twice in production and once more when measured: the model spent every
     * output token it was given on one thinking block and never emitted
     * submit_plan. The plan is a structured choice from a fixed catalog, not
     * an open question — the reasoning that matters was already done by the
     * Coach and by the scenario match that picked the patterns.
     */
    effort: 'low',
    messages: [
      {
        role: 'user',
        content:
          'Here is the diagnosis. Produce the build plan.\n\n```json\n' +
          JSON.stringify(diagnosis, null, 2) +
          '\n```\n\n' +
          (existingStages.length
            ? `Stages already on the agent's CRM, which a trigger may start on: ${existingStages.join(', ')}.\n\n`
            : '') +
          scenarioBrief(diagnosis),
      },
    ],
    tools: [
      submitPlanTool(
        (plan) => (submitted = plan),
        diagnosis.requested,
        diagnosis.business.legalName,
        diagnosis.goals?.targets ?? [],
        diagnosis.business.contactName ?? '',
        diagnosis.business.phone ?? '',
        diagnosis.handoff?.displayName ?? '',
        diagnosis.business.state ?? '',
        existingStages,
      ),
    ],
  });

  if (!submitted) {
    /**
     * Two ways to get here, and they want different answers.
     *
     * Cut off means the plan was being written and ran out of room — the
     * submit_plan call never finished, so nothing arrived. That happened in
     * production at exactly 4,096 output tokens, twice, and the owner was told
     * "the builder did not submit a valid plan": true, and no use to anybody.
     * Sequences carry real message bodies, so a plan for a team leader with
     * recruiting and client follow-up is long.
     *
     * The other way is the model deciding not to call the tool at all, which
     * is a different problem and is not fixed by more room.
     */
    return {
      ok: false,
      errors: [
        result.truncated
          ? 'The plan was cut off before it could be submitted — it needed more room than the model was given.'
          : 'The builder did not submit a valid plan',
      ],
      runId: result.runId,
    };
  }

  const plan = submitted as BuildPlan;
  const preview = previewPlan(plan);
  return { ok: true, plan, preview: preview.lines, runId: result.runId };
}

/** A US state's timezone. Eastern where the state is not listed. */
const STATE_ZONES: Record<string, string> = {
  AL: 'America/Chicago', AR: 'America/Chicago', IL: 'America/Chicago', IA: 'America/Chicago',
  KS: 'America/Chicago', LA: 'America/Chicago', MN: 'America/Chicago', MS: 'America/Chicago',
  MO: 'America/Chicago', NE: 'America/Chicago', ND: 'America/Chicago', OK: 'America/Chicago',
  SD: 'America/Chicago', TN: 'America/Chicago', TX: 'America/Chicago', WI: 'America/Chicago',
  AZ: 'America/Phoenix', CO: 'America/Denver', ID: 'America/Boise', MT: 'America/Denver',
  NM: 'America/Denver', UT: 'America/Denver', WY: 'America/Denver',
  CA: 'America/Los_Angeles', NV: 'America/Los_Angeles', OR: 'America/Los_Angeles', WA: 'America/Los_Angeles',
  AK: 'America/Anchorage', HI: 'Pacific/Honolulu',
};

export function timezoneFor(state: string): string {
  return STATE_ZONES[state.trim().toUpperCase()] ?? 'America/New_York';
}
