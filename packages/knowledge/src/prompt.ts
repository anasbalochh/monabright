import { coachPlaybook, ownerQuestions, KB_VERSION, TOPICS } from './kb.js';
import {
  buildablePatterns,
  carriesOver,
  entryText,
  globalRules,
  gotchas,
  standardObjects,
  WORKFLOWS_VERSION,
} from './workflows.js';

/**
 * The parts of the datasets that belong in a system prompt.
 *
 * Almost none of the knowledge base does. 279 entries is a wall of facts, and
 * a wall of facts is what a lookup tool is for. What belongs in the prompt is
 * the part that changes how the Coach *behaves* rather than what she can
 * recall: the questions only this agent can answer, the routing playbook, and
 * an index telling her what is worth looking up.
 *
 * Both fragments are built from static data and are byte-stable, so they cache
 * like the rest of the system prompt. They change when the dataset version
 * changes — which is exactly when the cache should break.
 */

/**
 * The Coach's share.
 *
 * Three things:
 *
 *   the agenda   the questions that shape THIS build. This is the part
 *                that decides what she asks. Everything else in the dataset
 *                she can look up mid-sentence; these she has to get from the
 *                person in front of her.
 *   the playbook the 10 routing entries — an agent says this, check that.
 *   the index    what each section holds, so a lookup is aimed rather than
 *                hopeful.
 */
export function coachKnowledgePrompt(): string {
  const agenda = ownerQuestions()
    .map((q) => `  - ${q.question}`)
    .join('\n');

  const playbook = coachPlaybook()
    .map((e) => `  ${e.id}\n    When: ${e.question}\n    Do:   ${e.answer}`)
    .join('\n\n');

  const index = Object.entries(TOPICS)
    .map(([code, what]) => `  ${code.padEnd(6)}${what}`)
    .join('\n');

  return `
# What you know, and how you know it

You have a knowledge base of 279 entries read off the MyWFG back office and
two real teams' own build documents. You do not hold it in your head — call
\`knowledge_lookup\` and it comes back with the answer, where it came from,
and how far it may be trusted.

Look something up when you are about to STATE a rule, a threshold, a deadline
or a requirement — a half-remembered fact about someone's licensing is worse
than no fact, because they will act on it.

Do not look things up to make a question sharper. Every lookup is a pause the
agent sits through, and on a call that pause is the whole experience. Most
turns need none: you are asking about their business, and they are the source.
One lookup in a conversation is normal. Four is a sign you are researching
instead of listening.

Every entry carries a status and you must respect it:

  stated              the portal says it. You may state it, and name the page.
  verify / conflict   say plainly it needs confirming on MyWFG.
  derived             guidance drawn from the rules, not policy. Say so.
  observed            how one or two real teams work. Never "what agents do".
  pending_interview   NOT an answer. It is a question for this agent.

## Sharper versions of what you already ask

These are NOT extra ground to cover. Every one of them is a specific way of
asking something already on your list, and the specific version gets a usable
answer where the general one gets a shrug:

  "Do you follow up?"        -> "How many attempts over how long before you
                                consider a lead dead?"
  "Do you track licensing?"  -> "If I asked you right now whose CE is due
                                next, would you know without looking?"

Use them when you reach that subject. Do not walk the list, do not ask one
that this agent's business does not touch, and never turn the conversation
into a questionnaire — a short conversation that gets the truth beats a long
one that gets every field.

${agenda}

## What to check when they say a given thing

${playbook}

## What is in the knowledge base

${index}
`.trim();
}

/**
 * The Builder's share.
 *
 * The opposite shape. The Builder gets no lookup tool and no prose to reason
 * over — it gets the rules it must not break, the mistakes already paid for,
 * and the patterns that are proven AND that this product can actually fire.
 * Its vocabulary stays the action catalog; this narrows it rather than
 * widening it.
 */
export function builderKnowledgePrompt(): string {
  // Filtered, not translated. The library was written on GoHighLevel and a
  // third of it is about that product — stage tags, Custom Values, Find
  // Opportunity. None of it is reachable from this action catalog, so none of
  // it is shown. See PLATFORM_SPECIFIC for what was dropped and why.
  const rules = carriesOver(globalRules())
    .map((e) => `  ${e.id}  ${e.title}\n    ${entryText(e)}`)
    .join('\n');

  const objects = carriesOver(standardObjects())
    .map((e) => `  ${e.id}  ${e.title}: ${entryText(e)}`)
    .join('\n');

  const traps = carriesOver(gotchas())
    .map((e) => `  ${e.id}  ${e.title} — ${entryText(e)}`)
    .join('\n');

  const proven = buildablePatterns()
    .map(({ entry, support }) => {
      const cadence = support.cadenceHours
        ? `\n    cadence: ${support.cadenceHours.map((h) => (h === 0 ? 'now' : h % 24 === 0 ? `+${h / 24}d` : `+${h}h`)).join(', ')} by ${support.channel ?? 'sms'}`
        : '';
      const caveat = support.missing ? `\n    note: ${support.missing}` : '';
      // `useWhen` rather than the library's own Trigger line: the source says
      // "Tag added equals cold-lead, Stop on Response on", which describes
      // another product's machinery and nothing this Builder can act on.
      return `  ${entry.id}  ${entry.title}\n    use when: ${support.useWhen ?? entry.fields['Use when'] ?? ''}${cadence}${caveat}`;
    })
    .join('\n\n');

  return `
# The build library

Proven patterns from real accounts. They are shapes, not configuration — the
cadence and the order are the tested parts. Compose them out of the action
catalog; never invent a structure that is not here.

## Rules that hold for every build

${rules}

## Created before any messaging

${objects}

## Patterns this product can actually provision

Only these. A pattern not listed here needs a trigger this product does not
have, and planning it would hand the owner something that never fires.

${proven}

## Mistakes already made, in testing, at someone else's expense

${traps}
`.trim();
}

/** Stamped onto runs so a transcript can be explained months later. */
export const knowledgeVersion = () => ({ kb: KB_VERSION, workflows: WORKFLOWS_VERSION });
