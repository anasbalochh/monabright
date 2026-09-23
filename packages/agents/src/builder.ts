import { BuildPlan, type Diagnosis } from '@monabright/shared';
import { catalog, previewPlan } from '@monabright/blocks';
import type { OrgDb } from '@monabright/db';
import { builderKnowledgePrompt, planForShape, type BusinessShape } from '@monabright/knowledge';
import { runAgent } from './run.js';

/**
 * The Builder.
 *
 * It plans. It does not build. Its entire vocabulary is the catalog, and its
 * output is a list of typed actions that code validates and applies.
 *
 * Note there are no tools here beyond one that submits a plan — the Builder
 * has no way to reach the database even if it tried.
 */

const SYSTEM = `You turn a diagnosis into a build plan for a CRM.

You do not build anything. You choose actions from the catalog below and
supply their arguments. Code validates your plan, shows it to the business
owner in plain English, and then applies it.

# Rules

1. Only provision what the diagnosis asked for under "requested". If the
   diagnosis did not ask for it, do not build it. An extra pipeline nobody
   requested is a support call later.

   Read "painPoints" first. Every item under "requested" is there to answer one
   of them — a sequence answers leads going cold, a form answers leads having
   no way to arrive, a pipeline answers leads living in a spreadsheet. Name the
   sequence, the pipeline and the form after the problem they solve, in the
   owner's own words, so the first thing they see on their own system is the
   thing they told you was wrong.

2. Do not act on a field whose confidence is "assumed" or "missing" where
   getting it wrong would matter. Leave it out; the owner is asked directly.

3. Sequences are sized to what the sender may legally send. A sole proprietor
   is capped at roughly 3,000 message segments a day. Shorter messages and
   fewer steps are better than a plan that gets refused.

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
   library. It tells you which proven patterns fit and, just as importantly,
   which ones do not fit yet. Build the patterns it lists. Do not reach for
   one it left out — a pattern is left out because this product cannot start
   it, and provisioning something that never fires is worse than not
   provisioning it.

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

9. A follow-up can start on a date now, not only when somebody enrols
   someone. trigger.create fires when a date on the contact's record comes
   round — a renewal, a deadline, a birthday — and starts a sequence.

   Three things it needs, all in the same plan: field.define for the date
   itself, sequence.create for what starts, and the trigger naming that
   sequence. A trigger pointing at a sequence you did not build is refused.

   It fires on a date ARRIVING, never on something CHANGING. There is nothing
   that notices a stage moving or a field being edited, so do not plan as
   though there is.

# Catalog

${catalog
  .all()
  .map((a) => `- ${a.id}: ${a.description}`)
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
    'Patterns to build, in this order:',
    fits || '  (none)',
    '',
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

export async function planBuild(db: OrgDb, diagnosis: Diagnosis): Promise<PlanResult> {
  let submitted: unknown = null;

  const result = await runAgent({
    db,
    task: 'builder.plan',
    agent: 'builder',
    system: SYSTEM,
    maxTurns: 4,
    messages: [
      {
        role: 'user',
        content:
          'Here is the diagnosis. Produce the build plan.\n\n```json\n' +
          JSON.stringify(diagnosis, null, 2) +
          '\n```\n\n' +
          scenarioBrief(diagnosis),
      },
    ],
    tools: [
      {
        name: 'submit_plan',
        description: 'Submit the ordered list of build actions.',
        input_schema: {
          type: 'object',
          properties: {
            actions: {
              type: 'array',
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
          const parsed = BuildPlan.safeParse(input);
          if (!parsed.success) {
            return { accepted: false, problems: parsed.error.issues.map((i) => i.message) };
          }
          // Validate against the catalog here so the model can correct itself
          // in the same run rather than producing a plan we reject later.
          const check = previewPlan(parsed.data);
          if (!check.ok) return { accepted: false, problems: check.errors };
          submitted = parsed.data;
          return { accepted: true, preview: check.lines };
        },
      },
    ],
  });

  if (!submitted) {
    return { ok: false, errors: ['The builder did not submit a valid plan'], runId: result.runId };
  }

  const plan = submitted as BuildPlan;
  const preview = previewPlan(plan);
  return { ok: true, plan, preview: preview.lines, runId: result.runId };
}
