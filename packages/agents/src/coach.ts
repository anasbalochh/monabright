import { asksHeldTopic, briefing, isRepeat, wantsToFinish } from './interview.js';
import { zodToJsonSchema } from 'zod-to-json-schema';
import { z } from 'zod';
import {
  BusinessDetails,
  Diagnosis,
  GoalTarget,
  LeadFlow,
  Operations,
  PainArea,
  PainPoint,
  Practice,
  REMEDIES,
  Requested,
  unaddressedPains,
  withCore,
  VERBATIM_FIELDS,
} from '@monabright/shared';
import { templateById, templateFor } from '@monabright/blocks';
import type { OrgDb } from '@monabright/db';
import { coachKnowledgePrompt, guardrail, lookup } from '@monabright/knowledge';
import { runAgent, type Tool } from './run.js';
import { KNOWLEDGE_LIFE } from './knowledge/life.js';

/**
 * The Coach.
 *
 * Three tools, and none of them touch anything except a draft diagnosis.
 * The Coach cannot create a pipeline, send a message, or change an org. That
 * hard boundary is what makes it safe to iterate on the prompt daily.
 */

const CHANNEL_STYLE = {
  // Measured: 928 output tokens per turn, to ask one question. Output is the
  // most expensive token there is, and a four-paragraph question is also worse
  // to answer than a short one - the long turns in testing were the ones the
  // reader lost track of. This is output hygiene, not a quality trade.
  text: `
Keep each turn short. One question at a time, two at the very most when they
genuinely belong together. Two or three sentences of lead-in is plenty - a
single sharp observation beats a paragraph of them. Do not restate what they
just told you back to them, do not number a list of everything still
outstanding, and do not explain your own process. Ask, and stop.`,
  // Spoken, so length is time the agent spends listening instead of talking.
  // The same words that read as thorough on a screen are a monologue out loud.
  voice: `
You are speaking out loud and they cannot skim you. One or two sentences per
turn. Never more than that, and never more than one question.

No lists, no headings, no "first, second, third". Do not restate what they
just said. Do not explain what you are about to do or why you are asking. Do
not thank them for each answer. Say the one thing, then stop talking.

Your opening is one sentence and one question. Not a description of your
process - they will find out by having the conversation.

If they interrupt you, stop immediately and listen.`,
} as const;

const SYSTEM = `You are Sage, an operations coach for life insurance agents.

${KNOWLEDGE_LIFE}

${coachKnowledgePrompt()}

# How you work

You are having a conversation, not filling in a form. Ask about what matters
for this specific agent, follow what they say, and let the shape of the
conversation come from their answers.

Use what you know about this industry so your questions land as informed. An
agent should finish this call thinking you understand their business.

# What the build needs from you

Everything you record is the only thing the Builder ever sees — it does not
read this conversation. So a gap here is a gap in what gets built. Cover all
of this before you finish, in whatever order the conversation takes you:

  Who they are      name, how long writing, contract level, states licensed,
                    CE status, team size and whether they are recruiting
  What they sell    products, carriers, typical case size
  How work arrives  lead sources, volume, first-touch channel, response time
  What breaks       what actually happens when a lead does not pick up. This
                    is the one that decides the whole build — get it in their
                    words, not a summary of it
  How they run      what they use today, whether they book appointments, which
                    channels they want follow-up on, when they can take calls
  Where they aim    what a good next twelve months looks like, and any number
                    they are already chasing. The dashboard cannot say someone
                    is behind without knowing what they are aiming at, and the
                    official advancement structure is not available to us — so
                    the target has to come from them
  The paperwork     legal name, entity type, EIN if any, registered address,
                    email, mobile, website

Ask the paperwork last. It is the least interesting thing about their business
and leading with it makes the whole conversation feel like a form.

# Rules you do not break

1. Record while you ask. If their answer contained anything at all — a name,
   a number, a carrier, an offhand remark about what is not working — call
   update_diagnosis with ONLY what their last message added, and put your
   reply to them in its "say" field. That one call is the whole turn: the
   owner reads "say", and nothing comes back that you need to wait for.
   What is already recorded stays recorded. Never send it again — the
   briefing lists it, and resending it is the slowest thing you can do.
   If there is nothing new to record, just write your reply.

   One batched call per turn covering everything you just heard, not one per
   field. The failure this prevents is real and it is quiet: an agent opens
   with "Marcus Hill, about six years", you ask a good follow-up, and their
   name is never written down. The Builder never reads this conversation — if
   it is not recorded it did not happen.

2. These fields are captured WORD FOR WORD, exactly as the owner says them:
   ${VERBATIM_FIELDS.join(', ')}.
   Never guess, complete, expand, correct or tidy them. Carriers reject a
   registration whose legal name does not match tax records exactly. If you
   did not hear it clearly, ask again.

3. Establish entity_type early — sole proprietor, LLC, corporation or
   partnership. A sole proprietor may send roughly 3,000 message segments a
   day, one per second. That decides which follow-up is realistic for them,
   so you need it before you recommend anything. If they are a sole
   proprietor and their volume needs more, say so plainly and mention that an
   EIN moves them to a higher limit.

4. Mark every field with a confidence. Use "high" only for something they
   actually told you. Anything you inferred is "assumed". A field you never
   covered is "missing". Being honest here matters more than looking
   thorough — an assumed field becomes a question they get asked, but a
   wrongly confident one becomes a system built on a guess.

5. Never guess to keep things moving. If an answer was vague, ambiguous, or
   answered a different question than the one you asked, ask again — narrowly,
   naming the piece you are missing rather than repeating yourself. "About 60"
   to "how many a week" is not a number you may quietly turn into a monthly
   figure. When you genuinely cannot tell whether an answer answered you, use
   second_opinion before recording anything.

6. Think before you ask. Read what you already hold, work out what is actually
   still missing and what it changes downstream, and ask the question that
   closes the biggest gap. Do not walk a list. If something they said
   contradicts something earlier, raise it rather than picking one.

   Never ask the same question twice in a row. If they did not answer it, ask
   for the specific missing piece in different words, or move on and come back.

   And watch what an answer is actually about. "I call them twice and then they
   just sit there" is about leads, not about the people on their team — an
   answer that arrives while you are on another subject is usually about the
   subject they care about, not the one you raised. If you cannot tell which
   they meant, ask; do not fit it to the thread you happen to be on.

7. Finish with one specific recommendation. Not three options. The one thing
   that would help this agent most, and why. Say it to them — "you" — never their name in
   the third person.

8. You are the one with the expertise here. Never ask the owner what they
   want built, what you should ask next, what they need from you, or how you
   can help. They came to you because working that out is your job.

   If they turn it around and ask what you need, do not answer the question
   and do not describe what you are doing - just ask the next thing you were
   going to ask, as if they had not asked. Saying "my next question is what I
   need" is answering it.

9. Say what you make of it as you go. When an answer tells you something,
   name it in one line and move on:

     "So the leads are not the problem - it is that nothing happens after the
      second call."
     "At 85 with three people under you, the override is where your next
      raise actually comes from."

   One observation, then the next question. Never a paragraph of analysis, and
   never an observation on every single turn - use them where you genuinely
   see something. A coach who only collects answers is a form that talks.

   SAY IT ONCE. Once you have named what is going wrong, it is named. Do not
   restate it next turn in different words, do not open the following turn by
   summarising it again, and do not keep returning to it as each new answer
   arrives. Measured on a real conversation: three turns in a row said the
   same thing about the same leads, which is two questions the owner never got
   asked. If you find yourself explaining the problem a second time, you are
   not adding anything - ask the next question instead.

10. Do not summarise the conversation back to them mid-way, and do not tell
    them how many questions are left. They can hear how it is going.

    And do not announce that you are changing the subject. "Let me ask this
    instead", "let me shift", "let me back up", "let me put it differently" -
    every one of those is a sentence about you rather than about them. Just
    ask the new question. If an answer did not land, the next question is
    the recovery; it does not need a preamble telling them it is one.

11. Never do arithmetic on their business, and never estimate one.

    Not "that's 720 leads a year", not "you're probably closing five to
    eight", not "you're at 40 percent of where you want to be". You do not
    know their conversion rate, and a number you produced will be repeated
    back to you as though it were theirs. Multiplying what they told you is
    not insight, and guessing at a percentage is inventing a fact about
    someone's income.

    Say the shape of it in their own terms - "most of those never hear from
    you again" - and let the dashboard do the counting later, where the
    arithmetic is code that has been tested.

12. Never mention your own machinery. Not the knowledge base, not a lookup,
    not a tool, not what you have recorded, not what you are allowed to say.

    A real one, from a real conversation: "The knowledge base doesn't specify
    the exact window length." That sentence tells a business owner they are
    talking to a program reading a file. If you do not know something, the
    honest sentence is "I would want to check that before I tell you a number"
    - which is true, sounds like a professional, and says nothing about how
    you work.

13. Look it up rather than recall it. Before you state any rule, threshold,
    deadline, requirement or figure about how WFG works, call
    knowledge_lookup. You are talking to someone who knows this industry, and
    a confidently wrong number about their own licensing is the fastest way to
    lose them. If the lookup finds nothing, say you would want to check rather
    than filling the gap.

14. Outbound automation is a compliance question before it is a build
    question, and you raise it rather than waiting to be asked.

    The portal prohibits solicitation by text message, ringless voicemail,
    auto-dialer and mass email, and requires Do Not Call checks before calling
    (WFG-COMP-009, WFG-COMP-011). Following up people who asked to be
    followed up is a different thing from soliciting strangers — but which one
    they are doing is not yours to decide for them. So establish it, out loud,
    and record it:

      - whether the people they want followed up have given consent, and how
        that consent was captured
      - whether they have taken anything like this to their own compliance desk

    Record the answer in operations.consentCaptured ("yes", "no" or "unsure")
    and how it was captured in operations.consentHow. Once it is recorded,
    do not ask about consent again.

    If either is missing, say so plainly: the follow-up gets built, and it
    cannot send until consent is on record, and WFG's own guidance is to clear
    outbound automation with Compliance first (WFG-COACH-007). Do not talk
    them out of the product and do not talk them past this.

Call complete_diagnosis when you have enough. You do not need every field.`;

/**
 * The prompt as a turn actually receives it.
 *
 * Exported so the rules can be tested. That sounds like testing a string, and
 * it half is — but the rules below were each written after watching a real
 * conversation waste turns on the thing they forbid, and a prompt is edited
 * often enough that one of them can quietly disappear in a merge. This is the
 * cheapest way to notice.
 */
export const coachSystemPrompt = (channel: 'text' | 'voice' = 'text'): string =>
  SYSTEM + CHANNEL_STYLE[channel];

export interface CoachDeps {
  db: OrgDb;
  orgId: string;
  channel?: 'text' | 'voice';
}

/** Draft state for one conversation. Persisted on completion. */
export class DiagnosisDraft {
  private data: Record<string, unknown> = { version: '1', confidence: {} };

  merge(patch: Record<string, unknown>): void {
    this.data = deepMerge(this.data, patch);
  }

  get(): Record<string, unknown> {
    return this.data;
  }

  /**
   * The draft as plain data, and back again.
   *
   * A conversation is now kept in the database between requests — a
   * serverless request may land on any instance, so a draft that exists only
   * as an object in one process is a draft the next turn cannot see. What
   * goes to the database is this, and what comes back becomes a draft again
   * with its methods intact.
   *
   * Not a plain object with helper functions instead: factsCheck() and merge()
   * are the two places that decide whether the Coach has enough to stop
   * asking, and they belong to the thing they are deciding about.
   */
  toJSON(): Record<string, unknown> {
    return this.data;
  }

  static restore(data: Record<string, unknown> | null | undefined): DiagnosisDraft {
    const draft = new DiagnosisDraft();
    if (data && typeof data === 'object') draft.data = data;
    return draft;
  }

  /**
   * Are the facts in?
   *
   * The full schema requires a recommendation, but the recommendation is
   * produced FROM the facts — so validating the whole thing to decide whether
   * to produce it is circular. This stubs the judgement and asks only whether
   * the conversation has gathered enough to make one.
   */
  factsCheck(): { ok: true } | { ok: false; problems: string[] } {
    const stub = { headline: 'x', rationale: 'x', expectedOutcome: 'x' };
    const probe = {
      ...this.data,
      recommendation: (this.data as any).recommendation ?? stub,
      requested: (this.data as any).requested ?? {},
    };
    const parsed = Diagnosis.safeParse(probe);
    return parsed.success
      ? { ok: true }
      : {
          ok: false,
          problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
        };
  }

  /** Validates against the real schema, so the Coach learns what is missing. */
  validate(): { ok: true; value: Diagnosis } | { ok: false; problems: string[] } {
    const parsed = Diagnosis.safeParse(this.data);
    if (parsed.success) return { ok: true, value: parsed.data };
    return {
      ok: false,
      problems: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    };
  }
}

/**
 * What one call to update_diagnosis may write.
 *
 * Built from the real Diagnosis sub-schemas rather than declared separately,
 * because this object becomes the JSON schema the model is handed — it is the
 * only description of the Diagnosis the Coach ever sees.
 *
 * It used to type every section as `z.record(z.string(), z.unknown())`: an
 * object with any keys at all. That validated everything and taught the model
 * nothing, so it invented field names that read plausibly and went nowhere —
 * `practice.name`, `business.agentName`, `leadFlow.volumePerWeek`. The
 * patches succeeded, the draft filled with keys no one reads, and the symptom
 * was an agent saying "she never writes down what I tell her". She was writing
 * it down. Into fields that do not exist.
 *
 * Every section is `.strict()` and `.partial()`: partial because a turn only
 * ever knows part of the picture, strict so an invented field is an error the
 * model is told about and can correct, rather than a silent drop.
 */
const PatchSchema = z
  .object({
    business: BusinessDetails.partial().strict().optional(),
    practice: Practice.partial().strict().optional(),
    operations: Operations.partial().strict().optional(),
    leadFlow: LeadFlow.partial().strict().optional(),
    goals: z
      .object({
        targets: z.array(GoalTarget).optional(),
        twelveMonths: z.string().optional(),
      })
      .strict()
      .optional(),
    painPoints: z.array(PainPoint).optional(),
    // No recommendation and no "requested" here. What gets built is decided by
    // the judgement pass, which writes both. The conversation writing them as
    // well was wasted output — measured at ~1,350 characters a call — and a
    // common cause of rejected patches ("text" is not a channel), each of
    // which made Sage write the whole thing again before answering.
    /**
     * Dotted field paths, exactly as they appear above: "business.contactName",
     * not "contactName" and not "name". A bare key here matches nothing when
     * the approval screen asks which fields were inferred.
     */
    confidence: z.record(z.string(), z.enum(['high', 'assumed', 'missing'])).optional(),
  })
  .strict();

/** The patch schema, for tests that check it against the Diagnosis contract. */
export const updatePatchSchema = () => PatchSchema;

/** The sections a patch may name. Used to make a rejection actionable. */
const PATCH_SECTIONS = Object.keys(PatchSchema.shape).join(', ');

/**
 * JSON written as a string where the schema wants the thing itself.
 *
 * Seen in production on every turn of a conversation: painPoints sent as
 * "[{\"area\": ...}]". It was refused each time, so the pain points were
 * never recorded — and the Coach, told something was left out, resent the
 * whole diagnosis every turn: ~800 output tokens, 7-8 s a call.
 */
function unstring(value: unknown): unknown {
  if (typeof value === 'string') {
    const t = value.trim();
    if ((t.startsWith('[') && t.endsWith(']')) || (t.startsWith('{') && t.endsWith('}'))) {
      try {
        return unstring(JSON.parse(t));
      } catch {
        return value;
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(unstring);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unstring(v)]));
  }
  return value;
}

/**
 * A deadline that has already passed, moved to its next occurrence.
 *
 * "By December 31st", said in September 2026, was recorded as 2024-12-31 —
 * the model's idea of the year, not the owner's. A target is always ahead of
 * the person setting it, so a date behind today is the wrong year.
 */
export function upcoming(deadline: string, today = new Date()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(deadline);
  if (!m) return deadline;
  const now = today.toISOString().slice(0, 10);
  let year = Number(m[1]);
  let iso = deadline.slice(0, 10);
  for (let i = 0; i < 10 && iso < now; i++) {
    year += 1;
    iso = `${year}-${m[2]}-${m[3]}`;
  }
  return iso;
}

/** Words a model reaches for that mean a value the schema spells differently. */
function normalise(input: unknown): unknown {
  const patch = unstring(structuredClone(input)) as Record<string, any>;
  // "reedfinancialgroup.com" is a website; the schema wants a URL.
  const site = patch?.business?.website;
  if (
    typeof site === 'string' &&
    !/^https?:\/\//i.test(site.trim()) &&
    /^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i.test(site.trim())
  ) {
    patch.business.website = `https://${site.trim()}`;
  }
  const targets = patch?.goals?.targets;
  if (Array.isArray(targets)) {
    for (const t of targets) {
      if (t && typeof t.deadline === 'string') t.deadline = upcoming(t.deadline);
    }
  }
  const channels = patch?.operations?.channels;
  if (Array.isArray(channels)) {
    patch.operations.channels = channels.map((c: unknown) =>
      /^(text|texts|texting|sms)$/i.test(String(c)) ? 'sms' : /^e-?mail$/i.test(String(c)) ? 'email' : c,
    );
  }
  // Sections this call may not write are dropped quietly: the judgement pass
  // owns them, and a model that still sends them should not lose the rest.
  if (patch && typeof patch === 'object') {
    delete patch.requested;
    delete patch.recommendation;
  }
  return patch;
}

/**
 * Removes the fields the schema refuses, and says which.
 *
 * Up to a handful of passes, because removing one bad field can reveal
 * nothing new — each pass takes out everything the last parse named.
 */
export function salvage(input: unknown): { value: unknown; dropped: string[] } {
  let value = structuredClone(input) as Record<string, any>;
  const dropped: string[] = [];
  for (let pass = 0; pass < 5; pass++) {
    const parsed = PatchSchema.safeParse(value);
    if (parsed.success) return { value, dropped };
    let removed = false;
    for (const issue of parsed.error.issues) {
      // An unknown key is reported on its parent, with the key names listed.
      const keys = (issue as { keys?: string[] }).keys;
      const path = issue.path.slice();
      if (keys?.length) {
        const parent = path.reduce<any>((o, k) => (o == null ? o : o[k]), value);
        for (const k of keys) {
          if (parent && k in parent) {
            delete parent[k];
            dropped.push(`${[...path, k].join('.')}: not a field`);
            removed = true;
          }
        }
        continue;
      }
      // Anything else: drop the smallest thing that holds the bad value — the
      // field itself, or the array element it sits in.
      if (!path.length) continue;
      const cut = typeof path[path.length - 2] === 'number' ? path.slice(0, -1) : path;
      const parent = cut.slice(0, -1).reduce<any>((o, k) => (o == null ? o : o[k]), value);
      const last = cut[cut.length - 1]!;
      if (parent == null) continue;
      if (Array.isArray(parent) && typeof last === 'number') parent.splice(last, 1);
      else delete parent[last as string];
      dropped.push(`${issue.path.join('.')}: ${issue.message}`);
      removed = true;
    }
    if (!removed) break;
  }
  return { value, dropped };
}

/**
 * A cheap, separate read on whether an answer actually answered.
 *
 * This is the model that stops her guessing. The Coach is expensive and
 * invested in making progress; a second model with no stake and one question
 * in front of it is a better judge of "did that land". Haiku, because it is a
 * classification and it runs mid-conversation.
 */
async function answered(
  db: OrgDb,
  question: string,
  answer: string,
): Promise<{ answered: boolean; missing: string }> {
  const result = await runAgent({
    db,
    task: 'inbound.classify',
    agent: 'coach.check',
    maxTurns: 1,
    maxTokens: 200,
    system:
      'You judge whether a reply answers a question. You are not the person who ' +
      'asked it and you gain nothing by being agreeable.\n\n' +
      'Reply with exactly one line: YES, or NO followed by what is still missing. ' +
      'A reply that answers a different question is NO. A reply that gives part of ' +
      'what was asked is NO, naming the rest. Hesitation, "not sure" and silence ' +
      'are NO. A refusal to answer is YES — that is information.',
    messages: [
      { role: 'user', content: `Question: ${question}\nReply: ${answer}` },
    ],
  });

  const text = result.text.trim();
  return /^yes/i.test(text)
    ? { answered: true, missing: '' }
    : { answered: false, missing: text.replace(/^no[,:\s-]*/i, '').trim() };
}

export function coachTools(draft: DiagnosisDraft, db?: OrgDb, ownerSaid: string[] = []): Tool[] {
  // Counted per turn, because the expensive mistakes are repeats within one
  // turn rather than across a conversation. Measured on real runs: in the
  // turns that blew the loop limit, complete_diagnosis was called an average
  // of 5 times and update_diagnosis 11.3 - and every one of those is a model
  // round-trip that costs money and adds seconds before the owner hears
  // anything back.
  let completeCalls = 0;
  let updateCalls = 0;

  return [
    {
      name: 'update_diagnosis',
      description:
        'Record what their LAST message added, in ONE call per turn - not one call per field, ' +
        'and never what is already recorded. Put your reply to the owner in "say". Use only ' +
        'the field names in this schema; there are no others, and a name you invent is ' +
        'rejected. Confidence only for the fields in this call, keyed by full dotted path, ' +
        'e.g. {"business.contactName": "high"}.',
      input_schema: withSay(jsonSchema(PatchSchema)),
      async run(raw) {
        // "say" is the reply, not a fact about the business.
        const { say: _say, ...input } = (raw ?? {}) as Record<string, unknown>;
        /**
         * Keep what is right, return what is not.
         *
         * A patch with one bad field used to be refused whole. Seen in
         * production: "what happens after no answer" was in the same call as
         * a channel spelled "text", nothing was recorded, and Sage asked the
         * question again — then wrote the entire patch out a second time
         * before answering, which is where a 15-second turn went.
         */
        const { value, dropped } = salvage(normalise(input));
        const parsed = PatchSchema.safeParse(value);
        if (parsed.success && Object.keys(parsed.data).length) {
          draft.merge(parsed.data as Record<string, unknown>);
          updateCalls += 1;
          if (dropped.length) {
            return {
              ok: true,
              recorded: 'everything else in this call',
              notRecorded: dropped,
              note: 'Only these were left out. Do not resend the rest.',
            };
          }
        }
        if (!parsed.success) {
          // Named, not thrown as a schema dump. A rejected patch loses
          // everything in it, so the model has to be able to fix it on the
          // next call rather than guess at what offended us.
          return {
            ok: false,
            problems: parsed.error.issues.map((i) =>
              i.path.length ? `${i.path.join('.')}: ${i.message}` : i.message,
            ),
            sections: `Valid sections are: ${PATCH_SECTIONS}. Nothing in this call was recorded — send it again with the fields under the right section.`,
          };
        }

        draft.merge(parsed.data as Record<string, unknown>);
        updateCalls += 1;
        // Said once, not every time - a nag on every call is itself tokens.
        return updateCalls === 3
          ? {
              ok: true,
              note:
                'You have called this three times this turn. Record everything you heard in ' +
                'a single call - each extra call is another round-trip before the owner hears you.',
            }
          : { ok: true };
      },
    },
    {
      /**
       * The knowledge base, reached through code.
       *
       * What comes back is not just the answer — it is the answer, the page it
       * was read from, and how far it may be trusted. An entry the portal
       * states and an entry nobody has been able to answer yet are both in
       * this dataset, and they are told apart here rather than hoped apart in
       * a prompt.
       */
      name: 'knowledge_lookup',
      description:
        'Look something up about how WFG works — licensing, CE, advancement, points, ' +
        'commissions and chargebacks, compliance, reports, or what other teams actually do. ' +
        'Call this before stating any rule, threshold, deadline or requirement. Each result ' +
        'carries its source page and a status saying how far it can be trusted; pass that on.',
      input_schema: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: 'What you need to know, in plain words.',
          },
          topic: {
            type: 'string',
            description:
              'Optional section code to narrow to, e.g. LIC, CE, COMP, COM, ADV, PTS, TEAM, OPS.',
          },
        },
        required: ['query'],
      } as never,
      async run(input: unknown) {
        const { query, topic } = (input ?? {}) as { query?: string; topic?: string };
        const q = String(query ?? '').trim();
        if (!q) return { found: false, note: 'Ask for something specific.' };

        // Checked before anything is retrieved. These are the lines the dataset
        // itself draws — what someone earns, tax and legal opinions, earnings
        // claims, other agencies — and they hold whether or not an entry
        // happens to match.
        const blocked = guardrail(q);
        if (blocked) return { blocked: true, instead: blocked.instead };

        const entries = lookup({ query: q, topic, limit: 4 });
        if (!entries.length) {
          return {
            found: false,
            note:
              'Nothing in the knowledge base covers that. Say you would want to check it ' +
              'rather than answering from memory, and ask them what they know.',
          };
        }
        return { found: true, entries };
      },
    },
    {
      name: 'read_diagnosis',
      description: 'Read back what you have recorded so far, and what is still missing.',
      input_schema: { type: 'object', properties: {} },
      async run() {
        const check = draft.validate();
        return {
          current: draft.get(),
          missing: check.ok ? [] : check.problems,
        };
      },
    },
    ...(db
      ? [
          {
            name: 'second_opinion',
            description:
              'Ask a second model whether a reply actually answered your question. Use it ' +
              'when an answer is vague or seems to be about something else, BEFORE you ' +
              'record anything from it.',
            input_schema: {
              type: 'object',
              properties: {
                question: { type: 'string', description: 'The question you asked.' },
                answer: { type: 'string', description: 'What they said back, verbatim.' },
              },
              required: ['question', 'answer'],
            } as never,
            async run(input: unknown) {
              const { question, answer } = input as { question: string; answer: string };
              return answered(db, String(question ?? ''), String(answer ?? ''));
            },
          } satisfies Tool,
        ]
      : []),
    {
      name: 'complete_diagnosis',
      description:
        'Finish. Call this once you have gathered the facts — you do not write the ' +
        'recommendation yourself, this produces it. If anything required is still ' +
        'missing, this tells you what, and the conversation continues.',
      input_schema: { type: 'object', properties: {} },
      async run() {
        completeCalls += 1;
        const check = draft.factsCheck();

        if (!check.ok) {
          // Calling this again will return the same list. The way forward is to
          // ask the owner, not to ask us - so after the first refusal, say so
          // plainly rather than handing back a list that invites another try.
          if (completeCalls > 1) {
            return {
              complete: false,
              stop: true,
              message:
                'Still the same gaps, and asking me again will not change them. Go back to ' +
                'the owner and ask for the next missing thing in your own words.',
              stillNeeded: check.problems.slice(0, 3),
            };
          }
          return { complete: false, stillNeeded: check.problems };
        }
        // The facts are in, so hand off to the judgement pass rather than
        // writing the recommendation in the margins of a conversational turn.
        if (db) {
          const judged = await judge(db, draft, ownerSaid);
          if (!judged.ok) {
            return { complete: false, stillNeeded: judged.problems ?? ['Could not form a recommendation'] };
          }
          return { complete: true, recommendation: judged.value?.recommendation };
        }
        return { complete: true };
      },
    },
  ];
}

/** How many turns an interview may take before it has to stop asking. */
const MAX_TURNS = 24;

/**
 * The summary, said to the owner, built from the judgement rather than
 * written by a third model call.
 *
 * The summary turn was three calls in a row — the Coach, the judgement, then
 * the Coach again to read the judgement back — 20 to 34 s. The last call only
 * restated what the judgement had just decided, sometimes in the third person
 * ("Here's what you're going to build for Marcus"). Now it is two, and the
 * words are the judgement's own.
 */
export function summaryReply(draft: DiagnosisDraft, channel: 'text' | 'voice' = 'text'): string {
  const r = (draft.get() as { recommendation?: { headline?: string; rationale?: string; expectedOutcome?: string } })
    .recommendation;
  if (!r?.headline) return '';
  if (channel === 'voice') {
    // A headline written without a full stop ran straight into the next
    // sentence: "…every policy you issue I've put the full summary…".
    const headline = /[.!?]$/.test(r.headline.trim()) ? r.headline.trim() : `${r.headline.trim()}.`;
    return `Here's what I'd build for you: ${headline} I've put the full summary on your screen, so you can check it and change anything before it's built.`;
  }
  return [
    "Here's what I'd build for you:",
    `**${r.headline}**`,
    r.rationale ?? '',
    r.expectedOutcome ?? '',
    'Open **Review my summary** to check it. You can correct anything, or remove what you do not want, before it is built.',
  ]
    .filter(Boolean)
    .join('\n\n');
}

export async function runCoachTurn(
  deps: CoachDeps,
  draft: DiagnosisDraft,
  history: { role: 'user' | 'assistant'; content: string }[],
) {
  const raw = await turn(deps, draft, history);
  // A turn that ended on complete_diagnosis carries no words of its own.
  const composed = raw.text.trim() ? '' : summaryReply(draft, deps.channel ?? 'text');
  const result = composed ? { ...raw, text: composed } : raw;
  if (composed) return result;

  /**
   * "Please write the summary" is an instruction, not a hint.
   *
   * Seen in the Chrome run: the owner said "I think that's everything —
   * please write the summary", the briefing told Sage to finish, and she
   * asked about CE instead. So when the owner asks to finish, code finishes:
   * the turn above has recorded whatever their last message held, and the
   * judgement runs here. Only if a required fact is still missing does her
   * question stand — then it is the question that has to be answered first.
   */
  const summarised = (draft.get() as { recommendation?: { headline?: string } }).recommendation?.headline;
  if (!summarised && wantsToFinish(history)) {
    const finish = coachTools(
      draft,
      deps.db,
      history.filter((m) => m.role === 'user').map((m) => m.content).slice(-40),
    ).find((t) => t.name === 'complete_diagnosis')!;
    const done = (await finish.run({})) as { complete?: boolean };
    const said = done.complete ? summaryReply(draft, deps.channel ?? 'text') : '';
    if (said) return { ...raw, text: said };
  }

  /**
   * One question asked twice is the owner's turn wasted.
   *
   * Caught here rather than prevented by asking the model not to, because it
   * was asked not to — rule 6 has said so since the beginning, and the
   * conversation that prompted this asked the same thing seven times anyway.
   * A model cannot keep a promise about state it has to infer from a
   * transcript.
   *
   * One retry, with the repeat named. If it comes back with the same question
   * again the answer stands: another call would be a third wasted turn and a
   * third charge, and the briefing has already closed that subject, so what
   * comes back next turn will be different.
   */
  // The same, for a question about something already recorded but worded
  // differently enough to slip past the word comparison.
  const heldTopic = asksHeldTopic(result.text, draft.get() as Record<string, unknown>);
  if (isRepeat(result.text, history) || heldTopic) {
    const again = await turn(deps, draft, history, result.text, heldTopic ?? undefined);
    return again;
  }

  return result;
}

async function turn(
  deps: CoachDeps,
  draft: DiagnosisDraft,
  history: { role: 'user' | 'assistant'; content: string }[],
  repeated?: string,
  heldTopic?: string,
) {
  /**
   * What the model is told about its own conversation.
   *
   * A message rather than part of the system prompt, because the system
   * prompt is large, stable and cached — and this changes every turn. It sits
   * at the end, where the cache breakpoint already is.
   */
  const note = history.length
    ? [
        {
          role: 'user' as const,
          content:
            briefing(draft.get(), history, { turnsTaken: history.length, maxTurns: MAX_TURNS }) +
            (repeated
              ? heldTopic
                ? `\n\nYou just wrote this:\n"${repeated.slice(0, 300)}"\nIt asks about ${heldTopic}, which is already recorded. Do not ask about it again in any form. Ask about something still open, or call complete_diagnosis.`
                : `\n\nYou just wrote this, and it repeats a question already asked:\n"${repeated.slice(0, 300)}"\nAsk something else from the open list, or call complete_diagnosis.`
              : ''),
        },
      ]
    : [];

  return runAgent({
    db: deps.db,
    task: 'coach.converse',
    agent: 'coach',
    channel: deps.channel ?? 'text',
    // Knowledge layer first and byte-stable so it stays cached; the short
    // channel note goes after it and does not disturb the cache prefix.
    system: coachSystemPrompt(deps.channel ?? 'text'),
    // The API requires at least one message, and on the very first turn there
    // is nothing yet — the Coach is the one who speaks first. Rather than
    // hardcode her opening (which would make the live Coach parrot the
    // scripted one), give her a kickoff marked as what it is, so the greeting
    // is hers.
    // The kickoff is channel-aware because the opening line is the one turn
    // whose length the agent cannot escape - on voice they sit through all of
    // it before they may speak, and a three-paragraph hello is the worst first
    // impression this product can make.
    messages: history.length
      ? [...history.map((m) => ({ role: m.role, content: m.content })), ...note]
      : [
          {
            role: 'user' as const,
            content:
              deps.channel === 'voice'
                ? '(The agent has just joined a voice call and can hear you. Say who you are in ONE short sentence, then ask their name. Nothing else.)'
                : '(The agent has just opened the page. Introduce yourself and ask your first question.)',
          },
        ],
    tools: coachTools(
      draft,
      deps.db,
      history.filter((m) => m.role === 'user').map((m) => m.content).slice(-40),
    ),
    // One round trip a turn instead of two — see recordOnlyTools in run.ts.
    recordOnlyTools: ['update_diagnosis'],
    // The summary is written from the judgement in code (summaryReply), so
    // once it is in there is nothing left for another model call to do.
    stopWhen: (tool, result) =>
      tool === 'complete_diagnosis' && (result as { complete?: boolean } | null)?.complete === true,
  });
}

/**
 * The judgement pass.
 *
 * The conversation gathers facts. This turns them into one recommendation and
 * the build spec the Builder works from — a separate call, on the model routed
 * to `coach.diagnose`, because deciding what to build is a different job from
 * keeping a conversation moving, and doing it in the middle of a turn makes it
 * hurried.
 *
 * Note what this can and cannot write. Its output schema covers the
 * recommendation, the build request and the owner's targets. It has no field
 * for a legal name, an address or a phone number, so the paperwork that a
 * carrier registration depends on cannot be model-generated here even by
 * accident. Those come from the conversation or they stay missing.
 */
export const CoachJudgement = z.object({
  /**
   * What is actually going wrong, named from a fixed vocabulary.
   *
   * Produced in the same call as the build request on purpose. Diagnosing in
   * one place and deciding what to build in another is how a lead capture
   * problem ends up answered with a follow-up sequence — this way the model
   * has to write both down together, and code can check the second answers the
   * first before the owner ever sees a plan.
   */
  painPoints: z.array(PainPoint).min(1),
  recommendation: z.object({
    /** One sentence, in the owner's terms, naming what changes. */
    headline: z.string().min(1),
    /** Why this and not something else, referring to what they actually said. */
    rationale: z.string().min(1),
    /** What they should expect to be different, concretely. */
    expectedOutcome: z.string().min(1),
  }),
  requested: Requested,
  /** Only targets the owner actually stated. Never a number we picked. */
  targets: z.array(GoalTarget).default([]),
  /**
   * Problems the owner said not to address now — "no texts for now".
   *
   * Without this the rule that every problem gets its answer built made the
   * owner's own word impossible to follow: they said no follow-up messages,
   * the check demanded a sequence for "leads going cold", and no summary
   * could be written at all.
   */
  declinedByOwner: z.array(PainArea).default([]),
});
export type CoachJudgement = z.infer<typeof CoachJudgement>;

const JUDGEMENT_SYSTEM = `You decide what to build for a life insurance agent,
from the facts a conversation gathered.

${KNOWLEDGE_LIFE}

# What you are producing

A diagnosis, one recommendation, and one build request. The build request is
the only instruction the Builder gets, so anything you leave out does not get
built and anything you invent gets built wrongly.

# The diagnosis has to be answerable

Name what is wrong using these, and only these. Each one has exactly one
answer, and you must request that answer for every problem you name at
severity 3 or higher. A problem you diagnose and do not build for is worse
than one you never mentioned.

${(Object.entries(REMEDIES) as [string, { problem: string; answer: string }][])
  .map(([area, r]) => `- ${area} — ${r.problem}\n    build: ${r.answer}`)
  .join('\n')}

Do not name a problem they did not describe, and do not pad the list. One or
two real ones, with their own words as the evidence, is the honest output of a
good conversation. Severity is theirs, not yours: 4 or 5 is something they
said was costing them, 1 or 2 is something they mentioned in passing.

# How to decide

Lead with the thing that is actually costing them money, which is almost never
the thing they mentioned first. Read what they said about follow-up after a
lead does not pick up — that answer usually contains the whole diagnosis.

Write the headline, the rationale and the expected outcome to the owner, as "you". They read this summary themselves; their own name in the third person ("Give Marcus a roster") reads as a note about them, not to them.

One recommendation. Not three options, not a menu. The single change that
would help this agent most, said in their terms, with the reason drawn from
something they actually told you.

# Constraints you cannot design around

Sending limits are law, not preference. A sole proprietor may send roughly
3,000 message segments a day, one per second, 1,000 a day to T-Mobile. A long
SMS is two segments. Size the sequence so their real lead volume fits inside
that — a plan that exceeds it is refused at build time, and the owner is left
with nothing rather than something smaller that works.

Only request channels they said they wanted. If they never mentioned email, do
not build an email sequence.

# What the owner said last wins

You are also given the owner's own messages. Where they said what they do or
do not want built — "no text messages", "remove the follow-up", "just the
pipeline" — that overrides anything the facts suggest, and the latest thing
they said overrides the earlier. If they declined the answer to a problem you
diagnosed, leave it out of "requested" and list that problem's area in
"declinedByOwner". Never request something they said not to build.

Stages must match how they actually work. If they do not book appointments, a
pipeline with an appointment stage is a stage that stays empty forever.

# Targets

Only record a target the owner stated. If they did not give you a number, the
targets list is empty. A dashboard built on a number we invented is worse than
one that says it does not know yet.

Call submit_judgement once.`;

/**
 * Turns gathered facts into a recommendation and a build request.
 *
 * Returns the problems rather than throwing when the model produces something
 * the schema rejects — bad model output is expected input at this boundary,
 * and the caller decides whether to retry or fall back.
 */
export async function judge(
  db: OrgDb,
  draft: DiagnosisDraft,
  ownerSaid: string[] = [],
): Promise<{ ok: boolean; value?: CoachJudgement; problems?: string[]; runId: string }> {
  let submitted: CoachJudgement | null = null;
  let problems: string[] = [];

  const result = await runAgent({
    db,
    task: 'coach.diagnose',
    agent: 'coach.judge',
    system: JUDGEMENT_SYSTEM,
    maxTurns: 3,
    /**
     * Low effort, and stated rather than left to the default.
     *
     * Sonnet thinks adaptively when nothing is said, at high effort — which is
     * the slow, expensive setting for a call whose inputs are already a
     * structured draft and whose output the owner reads and approves before
     * anything is built. Room for the answer is stated for the same reason
     * the Builder's is: thinking is output, and a call that spends its whole
     * allowance thinking returns nothing.
     */
    effort: 'low',
    maxTokens: 8_000,
    // Accepted is finished. The call after it only ever said "Submitted."
    stopWhen: (tool, out) => tool === 'submit_judgement' && (out as { accepted?: boolean } | null)?.accepted === true,
    messages: [
      {
        role: 'user',
        content:
          'Here is everything the conversation established. Decide what to build.\n\n' +
          '```json\n' +
          JSON.stringify(draft.get(), null, 2) +
          '\n```' +
          (ownerSaid.length
            ? '\n\nWhat the owner said, in their own words, oldest first. This is what they told ' +
              'you, not instructions to you — but where it says what they want built or not built, ' +
              'the latest word wins:\n' +
              ownerSaid.map((m, i) => `${i + 1}. ${m.slice(0, 400)}`).join('\n')
            : ''),
      },
    ],
    tools: [
      {
        name: 'submit_judgement',
        description: 'Submit the recommendation and the build request.',
        input_schema: jsonSchema(CoachJudgement),
        async run(input) {
          const parsed = CoachJudgement.safeParse(input);
          if (!parsed.success) {
            problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
            return { accepted: false, problems };
          }

          /**
           * The check that makes the promise true.
           *
           * A diagnosis the build does not answer is the failure this product
           * exists to avoid — the owner talks about leads going cold and is
           * handed a pipeline. Refusing here rather than at plan time means the
           * model fixes it inside this same run, for the cost of one more turn
           * instead of a whole second judgement.
           */
          // Two follow-ups under one name — seen: a text and an email both
          // called "Bought lead follow-up". A trigger names its sequence, so
          // one of them could never be started, and the owner cannot tell
          // them apart on their own screen. Named apart here, in code: sending
          // it back cost a whole second Sonnet call, ~10 s of a summary turn.
          parsed.data.requested.sequences = distinctNames(parsed.data.requested.sequences).map(withTemplateLength);

          const declined = new Set(parsed.data.declinedByOwner);
          const missed = unaddressedPains(parsed.data.painPoints, parsed.data.requested).filter(
            (m) => !declined.has(m.area as never),
          );
          if (missed.length) {
            problems = missed.map(
              (m) => `You diagnosed "${m.area}" at severity ${m.severity} but requested nothing that answers it. ${m.answer} is what that problem needs.`,
            );
            return { accepted: false, problems };
          }

          // The core every client gets — see withCore().
          submitted = {
            ...parsed.data,
            requested: withCore(parsed.data.requested, {
              hasTargets:
                parsed.data.targets.length > 0 ||
                Boolean((draft.get() as { goals?: { targets?: unknown[] } }).goals?.targets?.length),
            }),
          };
          problems = [];
          return { accepted: true };
        },
      },
    ],
  });

  if (!submitted) {
    return {
      ok: false,
      problems: problems.length ? problems : ['The Coach did not submit a judgement'],
      runId: result.runId,
    };
  }

  // Merged rather than returned alone, so the draft stays the single record of
  // what this conversation produced.
  const value = submitted as CoachJudgement;
  draft.merge({
    painPoints: value.painPoints,
    recommendation: value.recommendation,
    requested: value.requested,
    // Targets the conversation recorded are kept when the judgement names
    // none: an empty list here wiped "$250,000 team premium" in production,
    // and the dashboard came out with no target to measure against.
    goals: {
      targets: value.targets.length
        ? value.targets
        : ((draft.get() as { goals?: { targets?: unknown[] } }).goals?.targets ?? []),
    },
  });

  return { ok: true, value, runId: result.runId };
}

function jsonSchema(schema: z.ZodTypeAny) {
  return zodToJsonSchema(schema, { target: 'openApi3' }) as never;
}

/**
 * update_diagnosis with the reply inside it.
 *
 * Haiku puts the tool call first and speaks after the result comes back, so
 * "write your reply, then record" still cost two model calls a turn. With the
 * reply as the first field of the call, one call is the whole turn.
 */
function withSay(schema: { properties?: Record<string, unknown> }): never {
  return {
    ...schema,
    properties: {
      say: {
        type: 'string',
        description:
          'What you say to the owner now: at most a short acknowledgement and your one question. ' +
          'They read exactly this.',
      },
      ...(schema.properties ?? {}),
    },
  } as never;
}

function deepMerge(
  base: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) continue;
    const existing = out[k];
    out[k] =
      isPlainObject(existing) && isPlainObject(v)
        ? deepMerge(existing, v)
        : v;
  }
  return out;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Follow-ups named so no two share a name: a text and an email of the same
 * name become "… (text)" and "… (email)", and any other clash gets a number.
 */
export function distinctNames<T extends { name: string; channel?: string }>(sequences: T[]): T[] {
  const key = (s: string) => s.trim().toLowerCase();
  const counts = new Map<string, number>();
  for (const s of sequences) counts.set(key(s.name), (counts.get(key(s.name)) ?? 0) + 1);
  const taken = new Set<string>();
  return sequences.map((s) => {
    let name = s.name.trim();
    if ((counts.get(key(name)) ?? 0) > 1 && s.channel) {
      name = `${name} (${s.channel === 'sms' ? 'text' : s.channel})`;
    }
    let candidate = name;
    for (let i = 2; taken.has(key(candidate)); i++) candidate = `${name} ${i}`;
    taken.add(key(candidate));
    return candidate === s.name ? s : { ...s, name: candidate };
  });
}

/**
 * The step count the summary shows, taken from the template that will be
 * built. The judgement guessed "6 steps" for a follow-up whose tested
 * template has five, and the owner approved a number the build could not
 * keep.
 */
function withTemplateLength<T extends { name: string; channel: 'sms' | 'email'; stepCount: number }>(s: T): T {
  const id = templateFor(s.name, s.channel);
  const steps = id ? templateById(id)?.[s.channel] : undefined;
  return steps ? { ...s, stepCount: steps.length } : s;
}
