/**
 * What the Coach knows about its own conversation.
 *
 * Until this existed, every turn handed the model the transcript and nothing
 * else. So on turn twenty it had to re-derive, from the whole conversation,
 * what it already held and what it had already asked — and when an answer did
 * not land it did the obvious thing and asked again. Measured on a real
 * interview against the deployed app: thirty-seven turns, and the same
 * question — how many of your four agents wrote in the last ninety days —
 * asked seven times.
 *
 * Rule 6 of the prompt already said "never ask the same question twice in a
 * row". It was not a prompting problem. A model cannot follow a rule about
 * state it is not given, and asking politely for restraint is not how you get
 * a guarantee. So the state is computed here, in code, and handed over every
 * turn: what is recorded, what is missing, what has been asked and how often,
 * and what it must now stop asking about.
 *
 * Nothing here talks to a model. It is all reading a draft and some strings,
 * which means it is cheap enough to run on every turn and testable without
 * spending anything.
 */

/** One thing the conversation needs to come away with. */
interface Topic {
  id: string;
  /** How to ask for it, if it has to be named. */
  label: string;
  /** Where the answer lands in the draft. Dotted, and any one is enough. */
  paths: string[];
  /** What a question about this looks like. */
  asks: RegExp;
}

/**
 * The ground the interview has to cover.
 *
 * Deliberately coarser than the schema. The schema has thirty-odd fields and
 * an owner does not experience thirty-odd questions — they experience being
 * asked about their licensing, or their leads. Counting attempts per FIELD
 * would let the same subject be asked six times in six shapes and never trip
 * the limit.
 */
const TOPICS: Topic[] = [
  {
    id: 'who',
    label: 'their name',
    paths: ['business.contactName'],
    asks: /\b(your name|who am i speaking|what should i call you)\b/i,
  },
  {
    id: 'experience',
    label: 'how long they have been writing and their contract level',
    paths: ['practice.yearsWriting', 'practice.contractLevel'],
    asks: /\b(how long|years? (have you|writing|in the business)|contract level|what level)\b/i,
  },
  {
    id: 'licensing',
    label: 'which states they are licensed in',
    paths: ['practice.statesLicensed'],
    asks: /\b(licens\w*|what states|which states|resident state)\b/i,
  },
  {
    id: 'ce',
    label: 'their CE status',
    paths: ['practice.ceStatus'],
    asks: /\b(ce\b|continuing education|renewal date|when.*renew)\b/i,
  },
  {
    id: 'team',
    label: 'whether they have people under them, and how many',
    paths: ['practice.teamSize'],
    /**
     * `agents` on its own, and deliberately.
     *
     * The question that looped seven times was "of your four agents, how many
     * wrote in the last ninety days" — which mentions neither team nor
     * downline nor under you. A matcher that misses the sentence it was
     * written for is worse than none, and the cost of counting a passing
     * mention is that a subject closes early and is recorded as missing. The
     * cost of missing one is the loop.
     */
    asks: /\b(team|downline|under you|recruit\w*|people under|agents?)\b/i,
  },
  {
    id: 'products',
    label: 'what they sell',
    paths: ['practice.productsSold', 'practice.carriersAppointed'],
    asks: /\b(products?|iul|term|final expense|annuit\w+|carriers?|what do you (sell|write))\b/i,
  },
  {
    id: 'leads',
    label: 'where their leads come from and how many',
    paths: ['leadFlow.sources', 'leadFlow.monthlyVolume'],
    asks: /\b(leads? come from|lead sources?|where.*leads|how many leads|bought leads|referral)\b/i,
  },
  {
    id: 'firstTouch',
    label: 'what they do when a lead first arrives',
    paths: ['leadFlow.firstTouchChannel', 'leadFlow.currentResponseTime'],
    asks: /\b(first (touch|thing|contact)|how (quickly|fast|soon)|when.*lead (comes|arrives))\b/i,
  },
  {
    id: 'whatBreaks',
    label: 'what actually happens when a lead does not pick up',
    paths: ['leadFlow.whatHappensAfterNoAnswer'],
    // Broad on purpose: in production Sage re-asked this three ways that the
    // narrower pattern missed ("nobody answers", "first unanswered call",
    // "does anyone go back to those leads").
    asks: /\b(do(es)?n.?t (pick up|answer|respond)|no(body)? answers?|unanswered|goes? (quiet|cold)|after (that|the (first|second))|what happens (then|next|after)|go(es)? back to (those|the|that) leads?|(leads?|they) (just )?sit|until (someone|somebody) remembers)\b/i,
  },
  {
    id: 'tools',
    label: 'what they use to keep track today',
    paths: ['operations.currentTools'],
    asks: /\b(spreadsheet|crm|what.*(using|use to track)|tools?|keep track)\b/i,
  },
  {
    id: 'channels',
    label: 'which channels they want follow-up on, and whether they book appointments',
    paths: ['operations.channels', 'operations.booksAppointments'],
    asks: /\b(text or email|by text|by email|channels?|appointments?|book (a )?(call|meeting|zoom))\b/i,
  },
  {
    id: 'goals',
    label: 'what they are aiming at over the next twelve months',
    paths: ['goals.twelveMonths', 'goals.targets'],
    asks: /\b(goal|target|aiming|next (twelve|12) months|this year|how many (cases|policies))\b/i,
  },
  {
    id: 'consent',
    label: 'whether the people they follow up have agreed to be contacted',
    paths: ['operations.consentCaptured', 'operations.consentHow'],
    asks: /\b(consent|opted? in|permission|agreed to be (contacted|texted)|compliance)\b/i,
  },
  {
    id: 'entity',
    label: 'their legal name and entity type',
    paths: ['business.legalName', 'business.entityType'],
    asks: /\b(legal (name|entity)|business name|sole prop\w*|llc|corporation|registered as)\b/i,
  },
  {
    id: 'contact',
    label: 'their email and mobile number',
    paths: ['business.email', 'business.phone'],
    asks: /\b(email|mobile|phone number|best number|reach you)\b/i,
  },
  {
    id: 'address',
    label: 'their registered address',
    paths: ['business.addressLine1', 'business.city', 'business.postalCode'],
    asks: /\b(address|street|zip|postal|where.*based|city)\b/i,
  },
];

/** How many times the same ground may be gone over before it is dropped. */
const ASK_LIMIT = 2;

function at(draft: Record<string, unknown>, path: string): unknown {
  return path.split('.').reduce<unknown>((value, key) => {
    if (value === null || typeof value !== 'object') return undefined;
    return (value as Record<string, unknown>)[key];
  }, draft);
}

/** Held means held. An empty array or an empty string is not an answer. */
function held(draft: Record<string, unknown>, topic: Topic): boolean {
  return topic.paths.some((path) => {
    const value = at(draft, path);
    if (value === undefined || value === null || value === '') return false;
    if (Array.isArray(value)) return value.length > 0;
    return true;
  });
}

/** How often each topic has been raised, from what was actually said. */
function timesAsked(history: { role: string; content: string }[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const turn of history) {
    if (turn.role !== 'assistant') continue;
    for (const topic of TOPICS) {
      if (topic.asks.test(turn.content)) {
        counts.set(topic.id, (counts.get(topic.id) ?? 0) + 1);
      }
    }
  }
  return counts;
}

export interface InterviewState {
  /** Covered, either because they answered or because it was dropped. */
  done: string[];
  /** Still wanted, in the order they are worth asking. */
  wanted: { id: string; label: string; asked: number }[];
  /** Asked to the limit and still not answered. Not to be raised again. */
  exhausted: { id: string; label: string; asked: number }[];
}

export function interviewState(
  draft: Record<string, unknown>,
  history: { role: string; content: string }[],
): InterviewState {
  const counts = timesAsked(history);
  const state: InterviewState = { done: [], wanted: [], exhausted: [] };

  for (const topic of TOPICS) {
    const asked = counts.get(topic.id) ?? 0;
    if (held(draft, topic)) state.done.push(topic.label);
    else if (asked >= ASK_LIMIT) state.exhausted.push({ id: topic.id, label: topic.label, asked });
    else state.wanted.push({ id: topic.id, label: topic.label, asked });
  }

  return state;
}

/**
 * The note the model gets before it answers.
 *
 * Written as instructions to itself rather than as data, because that is what
 * it acts on. The important line is the last one: a topic that has been raised
 * twice without an answer is closed, and saying so explicitly is the only
 * thing that reliably stops the loop — the model's own judgement will keep
 * telling it that the missing fact matters, and it is right, and it still has
 * to stop.
 */
export function briefing(
  draft: Record<string, unknown>,
  history: { role: string; content: string }[],
  opts: { turnsTaken: number; maxTurns: number },
): string {
  const state = interviewState(draft, history);
  const left = Math.max(0, opts.maxTurns - opts.turnsTaken);

  const lines: string[] = [
    '(Not from the owner. Where this conversation stands.)',
    // The year matters for deadlines: "by December 31st" was recorded as a
    // date two years in the past.
    `Today is ${new Date().toISOString().slice(0, 10)}.`,
    '',
  ];

  if (wantsToFinish(history)) {
    lines.push(
      'The owner has asked you to finish. Record anything in their last message, then call ' +
        'complete_diagnosis now. Do not ask another question.',
      '',
    );
  }

  /**
   * After the summary is written.
   *
   * Seen in production: the owner asked for the text follow-up to be removed,
   * and Sage answered "Done. Your builder has everything." three times while
   * nothing changed — it had no way to change it and said so anyway. The
   * summary can be rewritten, by calling complete_diagnosis again, and the
   * owner can remove items on the summary screen. Those are the only two ways,
   * and the Coach is told both, and told not to claim what it has not done.
   */
  const summary = (draft as { recommendation?: { headline?: string } }).recommendation?.headline;
  if (summary) {
    lines.push(
      'The summary is already written. Do not ask any more interview questions.',
      'If the owner asks to change what gets built — remove something, add something, "no text ' +
        'messages" — call complete_diagnosis: it rewrites the summary from the whole conversation, ' +
        'including what they just said. Then tell them to open "Review my summary" to check it; ' +
        'they can also remove items there themselves.',
      'Never say something was changed, removed or done unless complete_diagnosis returned ' +
        'complete: true in THIS turn. If it did not, say plainly that it did not change and why.',
      '',
    );
    return lines.join('\n').trim();
  }

  if (state.done.length) {
    lines.push(`Already recorded — do not ask again, and do not send again: ${state.done.join('; ')}.`, '');
  }

  if (state.exhausted.length) {
    lines.push(
      `Asked and not answered. These are CLOSED — do not raise them again in any form, ` +
        `record them as missing and build without them: ` +
        `${state.exhausted.map((t) => t.label).join('; ')}.`,
      '',
    );
  }

  if (state.wanted.length) {
    const next = state.wanted.slice(0, 4);
    lines.push(
      `Still open, most useful first: ${next.map((t) => t.label).join('; ')}.`,
      `Ask about ONE of these. If their last message answered something else, record that first.`,
      '',
    );
  }

  if (left <= 4 && state.wanted.length) {
    lines.push(
      `This has gone on long enough. Ask at most ${left} more question${left === 1 ? '' : 's'}, ` +
        `then call complete_diagnosis with what you hold.`,
      '',
    );
  } else if (!state.wanted.length) {
    lines.push('Nothing is open. Call complete_diagnosis now.', '');
  }

  return lines.join('\n').trim();
}

/**
 * Is this question one that has already been asked?
 *
 * Compared as sets of meaningful words rather than as strings, because the
 * loop that prompted this never repeated itself word for word — it asked the
 * same thing eight different ways. Two thirds of the same content words is a
 * repeat by any reading an owner would recognise.
 *
 * Only the question matters. An observation before it ("so the leads are not
 * the problem") is allowed to echo; a question is not.
 */
export function isRepeat(next: string, history: { role: string; content: string }[]): boolean {
  const asked = question(next);
  if (asked.size < 3) return false;

  for (const turn of history) {
    if (turn.role !== 'assistant') continue;
    const before = question(turn.content);
    if (before.size < 3) continue;

    let shared = 0;
    for (const word of asked) if (before.has(word)) shared++;
    if (shared / asked.size >= 0.67) return true;
  }
  return false;
}

const NOISE = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'is', 'are', 'was', 'were', 'do', 'does', 'did', 'you',
  'your', 'yours', 'i', 'me', 'my', 'we', 'us', 'it', 'its', 'that', 'this', 'those', 'these',
  'of', 'in', 'on', 'at', 'to', 'for', 'with', 'about', 'how', 'what', 'when', 'who', 'which',
  'have', 'has', 'had', 'be', 'been', 'so', 'just', 'any', 'them', 'they', 'there', 'right',
  'now', 'get', 'got', 'make', 'like', 'one', 'out', 'up', 'if', 'as', 'not', 'no', 'yes',
]);

/** The content words of the last question in a turn. */
function question(text: string): Set<string> {
  const questions = text.split('\n').filter((line) => line.includes('?'));
  const source = questions.length ? questions[questions.length - 1]! : '';
  return new Set(
    source
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2 && !NOISE.has(w)),
  );
}

/**
 * The topic a reply asks about, when that topic is already recorded.
 *
 * The briefing tells Sage what is recorded and not to ask it again; seen in
 * production, she asked what happens after an unanswered call three times,
 * each time worded differently, with the answer already on file. Caught here,
 * after the fact, by the same topic patterns the briefing counts with.
 */
export function asksHeldTopic(next: string, draft: Record<string, unknown>): string | null {
  const lines = next.split('\n').filter((line) => line.includes('?'));
  const asked = lines.length ? lines[lines.length - 1]! : '';
  if (!asked) return null;
  for (const topic of TOPICS) {
    if (topic.asks.test(asked) && held(draft, topic)) return topic.label;
  }
  return null;
}

/**
 * Whether the owner has just said they are finished.
 *
 * "That's everything, please write up the summary" — and Sage asked another
 * question anyway. Their word ends the interview.
 */
export function wantsToFinish(history: { role: string; content: string }[]): boolean {
  const last = [...history].reverse().find((t) => t.role === 'user')?.content ?? '';
  return /\b(that'?s (all|everything|it)|nothing (else|more)|(write|wrap)( it)? up|(write|make|give me) (the |my )?summary|summary now|let'?s finish|i'?m done)\b/i.test(last);
}
