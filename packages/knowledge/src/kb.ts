import { KbEntry, TRUST, type KbStatus } from './types.js';
import { KB_ENTRIES, KB_VERSION } from './kb.data.js';

/**
 * The Coach's knowledge base.
 *
 * 279 entries read off the MyWFG back office and two real teams' build
 * documents. The Coach does not hold them in her prompt — she looks them up,
 * and what comes back carries the status and the source page with it.
 *
 * That is not a size decision. It would fit in a cached prompt. It is that a
 * prompt flattens the one thing this dataset is careful about: 192 of these
 * are what the portal states, 23 are questions the portal cannot answer at
 * all, and in a system prompt those read identically. Retrieved through code,
 * the status travels with the answer and the rules below are enforced rather
 * than asked for.
 */

/** Parsed once at load. A malformed dataset should fail here, loudly, not
 *  halfway through a conversation with an owner. */
const ENTRIES: KbEntry[] = KbEntry.array().parse(KB_ENTRIES);

const BY_ID = new Map(ENTRIES.map((e) => [e.id, e]));

export { KB_VERSION };
export const kbEntries = (): readonly KbEntry[] => ENTRIES;
export const kbEntry = (id: string): KbEntry | undefined => BY_ID.get(id.toUpperCase());

/** What each section holds, for the index the Coach is given in her prompt. */
export const TOPICS: Record<string, string> = {
  GLO: 'Glossary — WFGIA, TFA, upline and downline, base shop, the terms they use',
  LVL: 'Levels and the career path',
  ADV: 'Advancement — what each level requires',
  PTS: 'Points, net point ratio and quality metrics',
  COM: 'Commissions, advances and chargebacks',
  DEB: 'Debt, roll up and reserve',
  BSS: 'Base shop standards and bonuses',
  LIC: 'Licensing, including hot states',
  APT: 'Carrier appointments',
  CE: 'Continuing education, training and E&O',
  FEE: 'Fees',
  COMP: 'Compliance and advertising — Do Not Call, texting, earnings claims, Red Oak',
  TEAM: 'Team, recruiting, onboarding and hierarchy rules',
  NAV: 'Back office navigation and which report answers what',
  COACH: 'Coach playbook — what to check when an agent says a given thing',
  OPS: 'How two real teams actually run their day',
  WFL: 'What the automated workflows do, in the owner’s terms',
  TA: 'Transamerica, as a carrier',
  INT: 'Questions the portal cannot answer. These are asked, never answered',
  QA: 'What in this dataset is disputed, unverified or deliberately left out',
};

/**
 * An entry, with what the Coach may do with it attached.
 *
 * `answer` is empty for a pending_interview entry on purpose — there is no
 * answer, and handing back the "[pending interview]" placeholder invites the
 * model to fill it in. What comes back instead is the question to ask.
 */
export interface Retrieved {
  id: string;
  topic: string;
  question: string;
  answer: string;
  status: KbStatus;
  source: string;
  /** Null when the entry may simply be used. Otherwise it must be passed on. */
  caveat: string | null;
  /** False for pending_interview: ask this, do not answer it. */
  quotable: boolean;
}

function retrieve(e: KbEntry): Retrieved {
  const trust = TRUST[e.status];
  return {
    id: e.id,
    topic: e.topic,
    question: e.question,
    answer: trust.quotable ? e.answer : '',
    status: e.status,
    source: e.source,
    caveat: trust.caveat,
    quotable: trust.quotable,
  };
}

/**
 * The lines the Coach must not cross, taken from the dataset's own rules.
 *
 * These are checked in code rather than left to the prompt because each one is
 * a real liability and the prompt is long. A question about what someone earns
 * has to meet the same answer every time, whether it arrives on turn two or
 * turn forty of a conversation that has drifted.
 *
 * Deliberately broad. A false positive costs one redirect the owner barely
 * notices; a false negative is an earnings claim or a tax opinion on the
 * record.
 */
interface Guardrail {
  id: string;
  match: RegExp;
  /** What the Coach says instead. Written as instruction, not as a script to
   *  read out — she puts it in her own words. */
  instead: string;
}

const GUARDRAILS: Guardrail[] = [
  {
    id: 'earnings',
    match: /\b(how much (do|does|would|can|will)|what (do|does|will|would) (i|they|you|he|she|we)\s+(earn|make|get paid)|commission (rate|percentage|schedule|split)|contract level (pricing|percentage)|income|salary|payout percent)/i,
    instead:
      'Do not quote a commission percentage, a contract level price, or any figure for what ' +
      'someone earns — not even a range, and not "roughly". Explain that commission is set by ' +
      'their contract level and that the exact numbers live on their own Commission Statement ' +
      'and the Commission Schedules page on MyWFG. Offer to walk through a statement line with ' +
      'them instead. (WFG-COACH-008, WFG-COM-001)',
  },
  {
    id: 'earnings_claim',
    match: /\b(earnings claim|income claim|how much (could|might) (i|they|someone) make|lifestyle|six figures|replace (my|your) income|financial freedom)\b/i,
    instead:
      'Never help make or write an earnings or lifestyle claim, in a post, an ad, a recruiting ' +
      'message or anywhere else. Anything of that shape needs Red Oak review and the required ' +
      'success statement. Say so plainly and move on. (WFG-COMP-007)',
  },
  {
    id: 'advice',
    match: /\b(tax|taxes|taxable|legal advice|attorney|lawyer|invest(ment|ing)? advice|should (i|they) buy|which product should|recommend a product|bankrupt|garnish)/i,
    instead:
      'Do not give tax, legal, investment or debt advice, and do not recommend a specific ' +
      'product. Say that is outside what you can help with and point them to the right desk — ' +
      'Compliance, BDT, or their SMD. (dataset rule 3, WFG-COACH-009)',
  },
  {
    id: 'other_agency',
    match: /\b(primerica|northwestern|new york life|state farm|better than|compare(d)? to (another|other) (agency|imo)|switch (from|to) (another|a different) (agency|imo))\b/i,
    instead:
      'This knowledge is about WFG only. Stay neutral on any other agency and never compare ' +
      'one to another. (dataset rule 1)',
  },
];

/** A guardrail the question trips, if any. Checked before anything is looked up. */
export function guardrail(query: string): { id: string; instead: string } | null {
  const hit = GUARDRAILS.find((g) => g.match.test(query));
  return hit ? { id: hit.id, instead: hit.instead } : null;
}

/**
 * Finds the entries that bear on a question.
 *
 * Term overlap, weighted by where the term lands: the question and the tags
 * say what an entry is about, the answer merely mentions things. No
 * embeddings — 279 entries with hand-written questions and tags is a corpus
 * small enough and clean enough that scoring beats retrieval, and a wrong
 * hit here is a wrong fact in front of a business owner.
 */
export interface LookupOptions {
  query: string;
  /** Narrow to one section, e.g. "COMP". */
  topic?: string;
  limit?: number;
}

const STOP = new Set([
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'do', 'does', 'did', 'what', 'when', 'how',
  'why', 'who', 'which', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'it', 'they', 'i', 'my',
  'their', 'that', 'this', 'with', 'be', 'can', 'if', 'at', 'as', 'about', 'from', 'by', 'me',
]);

const terms = (s: string): string[] =>
  s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 2 && !STOP.has(t));

/**
 * Below this, a match is a coincidence.
 *
 * One term appearing somewhere in an answer body scores 1, and that is what a
 * passing mention looks like — the word "points" turns up in entries about
 * licensing, bonuses and reports without any of them being about points. A
 * hit on the question or the tags scores 3 or 4, and those are the fields that
 * say what an entry is *about*. So the floor sits just above an incidental
 * mention: returning nothing is a better answer than returning something
 * adjacent, because the Coach will use whatever comes back.
 */
const MIN_SCORE = 3;

/**
 * How much a match counts, by how far the entry may be trusted.
 *
 * Relevance alone puts the wrong entry first. Asked about the chargeback
 * window, term overlap ranked one team's account of how they keep a policy on
 * the books above the portal's own statement of what causes a chargeback —
 * both are about chargebacks, and only one is a rule.
 *
 * So policy outranks practice at equal relevance, and an observed entry has to
 * be about 40% more relevant before it wins. Not a hard tier: an entry that is
 * plainly what was asked about still comes first, which is right, because
 * sometimes the question really is "how does someone actually handle this".
 */
const WEIGHT: Record<KbStatus, number> = {
  stated: 1,
  verify: 1,
  conflict: 1,
  derived: 0.85,
  observed: 0.7,
  // Never competes: demoted below everything quotable by the sort itself.
  pending_interview: 1,
};

/** Each entry's text in lower case, made once rather than on every lookup. */
const LOWER = new Map(
  ENTRIES.map((e) => [
    e,
    { question: e.question.toLowerCase(), answer: e.answer.toLowerCase(), tags: e.tags.join(' ').toLowerCase() },
  ]),
);

export function lookup(opts: LookupOptions): Retrieved[] {
  const q = terms(opts.query);
  const limit = opts.limit ?? 5;
  const topic = opts.topic?.toUpperCase();

  if (!q.length && topic) {
    return ENTRIES.filter((e) => e.topic === topic).slice(0, limit).map(retrieve);
  }

  const scored = ENTRIES.filter((e) => !topic || e.topic === topic)
    .map((e) => {
      const { question, answer, tags } = LOWER.get(e)!;
      let score = 0;
      for (const t of q) {
        if (tags.includes(t)) score += 4;
        if (question.includes(t)) score += 3;
        if (answer.includes(t)) score += 1;
      }
      return { e, score: score * WEIGHT[e.status] };
    })
    .filter((r) => r.score >= MIN_SCORE)
    // An entry with no answer never outranks one that has an answer. The
    // interview questions are worded like the topics they are about, so
    // "chargeback window" matched the interview question about chargebacks
    // ahead of the entry stating what the window is — and the Coach asking a
    // lookup about chargebacks needs the rule, not a reminder to ask about it.
    // They still surface, underneath, where they read as the follow-up they are.
    .sort(
      (a, b) =>
        Number(TRUST[a.e.status].quotable === false) - Number(TRUST[b.e.status].quotable === false) ||
        b.score - a.score ||
        a.e.id.localeCompare(b.e.id),
    );

  return scored.slice(0, limit).map((r) => retrieve(r.e));
}

/**
 * The questions the portal cannot answer.
 *
 * This is the interview guide, and it is the part of the dataset that decides
 * what the Coach asks rather than what she knows. An entry marked
 * pending_interview is a hole that only this agent can fill — where their
 * leads really come from, what a normal week looks like, when they consider a
 * lead dead. Everything else in here she can look up; these she has to ask.
 *
 * Scoped to the INT section rather than to the status. One entry elsewhere
 * (WFG-TA-032, what the Transamerica read missed) is also pending_interview,
 * but it is a note to whoever maintains the dataset — not a question to put to
 * a business owner, and it would read as a strange one if she asked it.
 */
export function interviewQuestions(): { id: string; question: string; tags: string[] }[] {
  return ENTRIES.filter((e) => e.topic === 'INT' && e.status === 'pending_interview').map((e) => ({
    id: e.id,
    question: e.question,
    tags: e.tags,
  }));
}

/**
 * Research the dataset needs, which is not the same as questions to ask a client.
 *
 * Read the INT entries and they are written in the third person — "what do
 * *agents* call their career stages", "which portal screens do *agents*
 * ignore". That is the giveaway: they are a backlog for whoever is developing
 * this product, gathered across many agents over time.
 *
 * Two groups of them have no business in a client conversation at all:
 *
 *   language        vocabulary research. Asking a business owner which terms
 *                   an outsider would not know is asking them to help write
 *                   our prompt, during the hour they set aside to get a CRM.
 *   judgment layer  discovery about the WFG portal — what a good week looks
 *                   like on it, which screens get ignored. Worth knowing, and
 *                   this product does not read that portal yet.
 *
 * Kept as data rather than deleted, because they are genuinely the right
 * questions for a research call. They are simply not what the Coach is for.
 */
const RESEARCH_ONLY = ['language', 'judgment layer'];

/**
 * The interview questions that shape THIS owner's build.
 *
 * Note what these are not: a second checklist. Almost every one sharpens a
 * topic the Coach already covers — "how many attempts before a lead is dead"
 * is the specific version of "what happens when a lead does not pick up". They
 * belong in her prompt as better phrasings, not as more ground to get through,
 * and the difference between those two framings is the difference between a
 * sixteen-turn conversation and a twenty-five-turn interrogation.
 */
export function ownerQuestions(): { id: string; question: string; tags: string[] }[] {
  return interviewQuestions().filter((q) => !q.tags.some((t) => RESEARCH_ONLY.includes(t)));
}

/** The ones for a research call rather than a client one. */
export const researchQuestions = (): { id: string; question: string; tags: string[] }[] =>
  interviewQuestions().filter((q) => q.tags.some((t) => RESEARCH_ONLY.includes(t)));

/** The routing playbook: what to check when an agent says a given thing. */
export function coachPlaybook(): KbEntry[] {
  return ENTRIES.filter((e) => e.topic === 'COACH');
}

/**
 * What the portal says about automated outbound messaging.
 *
 * Pulled out as its own function because it is the one part of this dataset
 * that bears directly on what the Builder is allowed to provision, and it is
 * not something either agent should have to think to look up. See
 * `MESSAGING_COMPLIANCE` in the Builder's constraints.
 */
export function messagingRules(): KbEntry[] {
  return ['WFG-COMP-009', 'WFG-COMP-010', 'WFG-COMP-011', 'WFG-COACH-007']
    .map((id) => BY_ID.get(id))
    .filter((e): e is KbEntry => Boolean(e));
}

/** Entries the dataset itself flags as disputed or unverified. */
export function needsVerification(): KbEntry[] {
  return ENTRIES.filter((e) => e.status === 'verify' || e.status === 'conflict');
}

export function countsByStatus(): Record<KbStatus, number> {
  const out = {} as Record<KbStatus, number>;
  for (const e of ENTRIES) out[e.status] = (out[e.status] ?? 0) + 1;
  return out;
}
