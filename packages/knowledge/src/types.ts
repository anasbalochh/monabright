import { z } from 'zod';

/**
 * The two datasets, typed.
 *
 * Both arrive as documents written for people — one Q&A entry or one workflow
 * pattern per block, with an ID, a source and a status. The ID and the status
 * are the parts that matter here: the ID is what makes an answer citable, and
 * the status is what decides whether the Coach may state it as fact.
 *
 * Nothing in this package calls a model or a database. It is data and the
 * lookups over it.
 */

/**
 * How far a knowledge entry may be trusted.
 *
 * This is the whole reason the knowledge base is a lookup rather than a wall
 * of text pasted into the prompt. All 279 entries read equally true to a model
 * once they are in a system prompt — the one that says an advancement
 * threshold is 90,000 points and the one that says "[pending interview]" look
 * the same. Retrieving through code means the status travels with the answer
 * and can be enforced instead of hoped for.
 *
 *   stated            the portal says it. Quotable, with its source page.
 *   verify            the extraction wrapped or was ambiguous. Usable, but the
 *                     owner is told to confirm it before acting on a number.
 *   conflict          two portal pages disagree. Give the newer answer and say
 *                     that it is disputed.
 *   derived           a conclusion drawn from stated rules. Guidance, never
 *                     quoted as policy.
 *   observed          seen in one or two real teams' documents. Common
 *                     practice, never "what agents do".
 *   pending_interview the portal cannot answer it. This is not an answer at
 *                     all — it is a question the Coach has to ask.
 */
export const KbStatus = z.enum([
  'stated',
  'verify',
  'conflict',
  'derived',
  'observed',
  'pending_interview',
]);
export type KbStatus = z.infer<typeof KbStatus>;

/** What the Coach is allowed to do with an entry of each status. */
export const TRUST: Record<KbStatus, { quotable: boolean; caveat: string | null }> = {
  stated: { quotable: true, caveat: null },
  verify: {
    quotable: true,
    caveat: 'This one was ambiguous when it was read off the portal — say so, and point them at the source page before they act on any number in it.',
  },
  conflict: {
    quotable: true,
    caveat: 'Two portal pages disagree on this. Give this answer, say plainly that it is disputed, and tell them to confirm on MyWFG.',
  },
  derived: {
    quotable: true,
    caveat: 'This is a conclusion drawn from the rules, not a sentence on the portal. Offer it as guidance, never as policy.',
  },
  observed: {
    quotable: true,
    caveat: 'This is how one or two real teams work, not a rule and not typical of all agents. Say whose practice it is if you use it.',
  },
  pending_interview: {
    quotable: false,
    caveat: 'This is NOT an answer — the portal cannot answer it. It is a question you have to ask this agent. Do not invent an answer to it.',
  },
};

export const KbEntry = z.object({
  /** e.g. WFG-COMP-011. What makes an answer citable back to a source. */
  id: z.string().regex(/^WFG-[A-Z]+-\d+$/),
  /** The section prefix: COMP, LIC, OPS, INT and so on. */
  topic: z.string().min(2),
  question: z.string().min(1),
  answer: z.string().min(1),
  tags: z.array(z.string()).default([]),
  /** The MyWFG page, or the document, it was read from. */
  source: z.string().min(1),
  status: KbStatus,
});
export type KbEntry = z.infer<typeof KbEntry>;

/**
 * A workflow library entry.
 *
 * Seven kinds, and they are not interchangeable — a global rule constrains
 * every build, a pattern is a thing to build, a gotcha is a mistake already
 * made. The Builder reads them differently, so the kind is typed.
 *
 *   RUL  global build rules that hold for every account
 *   OBJ  standard objects to create first (fields, tags, pipeline, calendars)
 *   ARC  the workflow patterns themselves
 *   SCN  the scenario matrix: which patterns suit which kind of business
 *   CHK  intake questions and build order
 *   GOT  gotchas found in testing
 *   NXT  suggested, not built — never planned into a build
 */
export const WorkflowKind = z.enum(['RUL', 'OBJ', 'ARC', 'SCN', 'CHK', 'GOT', 'NXT']);
export type WorkflowKind = z.infer<typeof WorkflowKind>;

/**
 * Whether a pattern has actually been built and tested.
 *
 * `suggested` never reaches a plan. Building a client's system out of an idea
 * nobody has tested is exactly the kind of thing this catalog exists to stop —
 * the library marks them honestly and the Builder is not shown them.
 */
export const BuildStatus = z.enum(['built', 'draft', 'suggested']);
export type BuildStatus = z.infer<typeof BuildStatus>;

export const WorkflowEntry = z.object({
  /** e.g. WFB-ARC-001. */
  id: z.string().regex(/^WFB-[A-Z]+-\d+$/),
  kind: WorkflowKind,
  title: z.string().min(1),
  status: BuildStatus,
  /** The remaining labelled fields, kept as written. Which ones appear
   *  depends on the kind: a pattern has Trigger and Steps, a rule has Rule
   *  and Why, a gotcha has Detail. */
  fields: z.record(z.string(), z.string()).default({}),
});
export type WorkflowEntry = z.infer<typeof WorkflowEntry>;

/**
 * The version of the dataset a run was answered from.
 *
 * Stamped onto every agent run that used it. Without this, a transcript from
 * three months ago cannot be explained: the Coach said an advancement
 * threshold was one number, the dataset now says another, and nothing records
 * which one she was holding at the time.
 */
export interface KnowledgeVersion {
  kb: string;
  workflows: string;
}
