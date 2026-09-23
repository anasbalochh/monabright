import { WorkflowEntry, type BuildStatus, type WorkflowKind } from './types.js';
import { WORKFLOWS_VERSION, WORKFLOW_ENTRIES } from './workflows.data.js';

/**
 * The Builder's workflow library.
 *
 * 58 entries: eleven global rules, six standard objects, sixteen workflow
 * patterns, a scenario matrix, an intake list and build order, eight gotchas
 * found in testing, and seven ideas nobody has built.
 *
 * These are proven shapes, not configuration. The library was written on
 * another CRM, and the parts of it that are about that CRM rather than about
 * the work do not come through — see `PLATFORM_SPECIFIC`. What carries over is
 * the shape of each pattern (when to use it, how many touches, how far apart,
 * what ends it) and the mistakes already paid for.
 *
 * `PATTERN_SUPPORT` is where that lands, and it is deliberately honest about
 * the patterns this product cannot fire yet.
 */

const ENTRIES: WorkflowEntry[] = WorkflowEntry.array().parse(WORKFLOW_ENTRIES);
const BY_ID = new Map(ENTRIES.map((e) => [e.id, e]));

export { WORKFLOWS_VERSION };
export const workflowEntries = (): readonly WorkflowEntry[] => ENTRIES;
export const workflowEntry = (id: string): WorkflowEntry | undefined => BY_ID.get(id.toUpperCase());

const ofKind = (kind: WorkflowKind): WorkflowEntry[] => ENTRIES.filter((e) => e.kind === kind);

/** Rules that hold for every account, whatever is being built. */
export const globalRules = (): WorkflowEntry[] => ofKind('RUL');
/** Fields, tags, pipeline, calendars — created before any workflow. */
export const standardObjects = (): WorkflowEntry[] => ofKind('OBJ');
/** Mistakes already made in testing. Cheaper to read than to repeat. */
export const gotchas = (): WorkflowEntry[] => ofKind('GOT');
/** The intake list and the order things get built in. */
export const buildChecklist = (): WorkflowEntry[] => ofKind('CHK');

/**
 * The workflow patterns, minus the ones nobody has built.
 *
 * `suggested` entries are ideas — a referral thank you, a lapse warning, a
 * weekly leader digest. They are worth reading and they are not worth
 * provisioning onto a real business, so they never reach the Builder. The
 * library is honest about which is which and that honesty should survive the
 * trip into a plan.
 */
export function patterns(opts: { includeDraft?: boolean } = {}): WorkflowEntry[] {
  const allowed: BuildStatus[] = opts.includeDraft === false ? ['built'] : ['built', 'draft'];
  return ofKind('ARC').filter((e) => allowed.includes(e.status));
}

/** Ideas, kept separate. Shown to a human, never planned into a build. */
export const suggestions = (): WorkflowEntry[] => ofKind('NXT');

/**
 * Entries written about GoHighLevel, and why they do not travel.
 *
 * The library was built on GoHighLevel and a good deal of it is about that
 * product rather than about the work: stage tags, the Stop on Response
 * setting, Custom Values, the Create Task step, Find Opportunity before Update
 * Opportunity. This product has none of those, and an instruction to tick a
 * setting on a Settings tab is worse than no instruction — the Builder cannot
 * follow it, so it either ignores it or invents something to satisfy it.
 *
 * These are excluded from what the Builder is shown. They stay in the dataset,
 * because they are true about the accounts already running and somebody will
 * need them there; they simply do not belong in front of an agent planning a
 * build here. The reason is written down so this is a decision rather than an
 * omission.
 */
export const PLATFORM_SPECIFIC: Record<string, string> = {
  'WFB-RUL-001': 'Stage tags. Here a contact sits at a pipeline stage and there is nothing to add or remove.',
  'WFB-RUL-002': 'The Stop on Response setting. Sequences here are already straight lines, and the runner stops an enrolment on reply.',
  'WFB-RUL-003': 'A shared reply-alert workflow, keyed to an inbound reply. Alerts exist now, but nothing watches for a reply to fire one.',
  'WFB-RUL-005': 'Custom Values. Links are written into the message.',
  'WFB-RUL-008': 'Build one and duplicate. Plans are applied by code, not assembled by hand.',
  'WFB-RUL-009': 'Keeping workflows unpublished. The product already withholds a plan until the owner approves it.',
  'WFB-RUL-010': 'Refreshing seasonal copy. There are no recurring date sends here to refresh.',
  'WFB-OBJ-002': 'The Policy custom object. There is no policy record here.',
  'WFB-OBJ-003': 'Tag families. No tags.',
  'WFB-OBJ-005': 'Calendars. No calendar.',
  'WFB-OBJ-006': 'The Custom Values checklist. No Custom Values.',
  'WFB-GOT-001': 'Find Opportunity before Update Opportunity. A GoHighLevel quirk.',
  'WFB-GOT-002': 'Double sends from a weekly scheduler. There is no scheduler.',
  'WFB-GOT-003': 'Old tags blocking re-entry. No tags.',
  'WFB-GOT-004': 'The Birthday Reminder trigger. No date triggers.',
  'WFB-GOT-008': 'Overbooking across calendars. No calendars.',
};

/** The entries that are about the work rather than about GoHighLevel. */
export const carriesOver = (entries: WorkflowEntry[]): WorkflowEntry[] =>
  entries.filter((e) => !PLATFORM_SPECIFIC[e.id]);

/**
 * Entries where only part of the text travels.
 *
 * A handful are mostly about the work with one sentence of the other CRM's
 * mechanics inside them — the pipeline stages, which are worth keeping,
 * followed by a note about needing Find Opportunity before Update Opportunity,
 * which is meaningless here. Dropping the whole entry loses something real;
 * showing it whole puts an unfollowable instruction in front of the Builder.
 *
 * So these are rewritten, by hand, keeping what is true here. Written out in
 * full rather than edited by regex, because a rule the Builder acts on should
 * be something a person chose the words of.
 */
export const HERE_TEXT: Record<string, string> = {
  'WFB-RUL-004':
    'Never end a pattern with a task. Where the agent has to do something a machine cannot — ' +
    'call this person, they have gone quiet — add a step addressed to the owner. It arrives as ' +
    'a text on their own phone, carrying the contact name. Agents work from their phones, and a ' +
    'task list does not get done.',
  'WFB-RUL-006':
    'A link early in a sequence sits inside a sentence. The last message before something ' +
    'happens is the go-now moment: put "Join Here:" on its own line above the link.',
  'WFB-RUL-007':
    'SMS is the default channel — agents find it gets read. Use email where a link, a ' +
    'document or a longer explanation is the point. Keep texts short, and write them from ' +
    'the agent\'s own name rather than a business name.',
  'WFB-RUL-011':
    'Do not invent copy that makes a claim. Keep the wording plain and short. Anything ' +
    'touching a product, tax or health is the owner\'s to approve, and nothing may promise a ' +
    'return or a guarantee. Where a message needs something only the owner can supply, leave ' +
    'it for them rather than filling it in.',
  'WFB-OBJ-004':
    'Cold Lead, Warm Lead, Interested Lead, Appointment Booked, No Show, Thinking It Over, ' +
    'Client, In Force Client. Leave out any stage the owner does not actually work — an ' +
    'appointment stage is dead weight for someone who does not book appointments.',
  'WFB-GOT-005':
    'A text message cannot carry a button. Put "Join Here:" on its own line above a link ' +
    'instead. In an email, a real button is fine.',
  'WFB-GOT-006':
    'Typed carrier and product names drift, and then nothing can be filtered by them. Where ' +
    'the conversation named a fixed set, define the field as a select with those options.',
};

/** What an entry says here — the rewrite where there is one, else as written. */
export function entryText(e: WorkflowEntry): string {
  return (
    HERE_TEXT[e.id] ??
    e.fields.Rule ??
    e.fields.Detail ??
    e.fields.Fields ??
    e.fields.Stages ??
    e.fields.Setup ??
    ''
  );
}

/**
 * What this product can actually fire.
 *
 * The library's patterns are driven by things GoHighLevel has and this
 * product does not: a stage tag being added, a date field coming round, a
 * birthday, a calendar booking, a field changing value. What exists here is
 * one trigger — a contact is enrolled in a sequence — and a runner that walks
 * its steps.
 *
 * Writing that down is the point of this table. Without it the Builder reads
 * sixteen proven patterns, plans a birthday workflow, and the owner is handed
 * a system with a birthday sequence that will never fire once. A plan that
 * quietly cannot run is the worst thing this product can produce, so a pattern
 * that needs something we do not have is refused at planning time and named.
 *
 *   ready    the action catalog can express it today
 *   partial  can be provisioned, but something has to start it by hand
 *   blocked  needs a trigger or an action that does not exist yet
 */
export type Support = 'ready' | 'partial' | 'blocked';

export interface PatternSupport {
  support: Support;
  /** Catalog actions this pattern needs. */
  actions: string[];
  /** When to use it, said without reference to any other product. */
  useWhen?: string;
  /** Proven gaps between touches, in hours. The cadence is the tested part of
   *  the pattern; the wording is not ours to invent (WFB-RUL-011). */
  cadenceHours?: number[];
  channel?: 'sms' | 'email';
  /** What is missing, in the owner's terms. Empty when support is `ready`. */
  missing?: string;
}

export const PATTERN_SUPPORT: Record<string, PatternSupport> = {
  'WFB-ARC-001': {
    support: 'ready',
    useWhen: "They met someone and took a number without pitching.",
    actions: ['consent.enable', 'notify.enable', 'pipeline.create', 'field.define', 'sequence.create'],
    cadenceHours: [0, 48, 120],
    channel: 'sms',
  },
  'WFB-ARC-002': {
    support: 'ready',
    useWhen: "The person has already talked about the business, or was referred.",
    actions: ['consent.enable', 'notify.enable', 'pipeline.create', 'form.create', 'sequence.create'],
    cadenceHours: [0, 48, 120],
    channel: 'sms',
  },
  'WFB-ARC-003': {
    support: 'blocked',
    actions: [],
    missing:
      'The reply alert. The alert itself can be sent now, and a reply already stops the ' +
      'sequence — what is missing is anything watching for the reply to fire it. That is a ' +
      'trigger, not a message.',
  },
  'WFB-ARC-004': {
    support: 'blocked',
    actions: [],
    missing: 'Appointment reminders count back from a booked time. There is no calendar here.',
  },
  'WFB-ARC-005': {
    support: 'partial',
    useWhen: "Someone did not turn up to a booked meeting.",
    actions: ['notify.enable', 'sequence.create'],
    cadenceHours: [0, 48, 72],
    channel: 'sms',
    missing:
      'Nothing starts it — a no-show has to be marked by hand and the contact enrolled. The ' +
      'day-3 nudge to call them directly does work.',
  },
  'WFB-ARC-006': {
    support: 'partial',
    useWhen: "They presented, and the person asked for time to think.",
    actions: ['sequence.create'],
    cadenceHours: [72, 96, 120],
    channel: 'sms',
    missing: 'Same: someone has to mark the lead as thinking it over and enrol them.',
    // Its tail is a nudge to the owner after 30 to 60 days, which is buildable.
  },
  'WFB-ARC-007': {
    support: 'partial',
    useWhen: "A policy has just been written and the client is new.",
    actions: ['sequence.create'],
    cadenceHours: [0, 72, 168],
    channel: 'email',
    missing: 'Starts when a policy is written, which nothing here records yet.',
  },
  'WFB-ARC-008': {
    support: 'partial',
    useWhen: "A client whose policy is in force, kept warm over the long run.",
    actions: ['sequence.create'],
    channel: 'email',
    missing:
      'Sixteen monthly emails. `sequence.create` caps a sequence at twelve steps, so this ' +
      'is built as two sequences or shortened — and the owner approves every line of it.',
  },
  'WFB-ARC-009': {
    support: 'partial',
    useWhen: 'A client whose policy is coming up to its anniversary.',
    actions: ['field.define', 'notify.enable', 'sequence.create', 'trigger.create'],
    cadenceHours: [0, 48, 120],
    channel: 'sms',
    missing:
      'The renewal date has to live as a field on the contact, which works for one policy ' +
      'per person. A parent holding their children\'s policies has several, and the library ' +
      'already found that trap — those stay manual until there is a policy record.',
  },
  'WFB-ARC-010': {
    support: 'ready',
    useWhen: 'A client or an agent on their birthday.',
    actions: ['field.define', 'sequence.create', 'trigger.create'],
    cadenceHours: [0],
    channel: 'sms',
  },
  'WFB-ARC-011': {
    support: 'blocked',
    actions: [],
    missing:
      'A holiday is one date for everybody, not a date on each contact. Choosing who gets it ' +
      'needs a way to describe a group of contacts, and there is none yet.',
  },
  'WFB-ARC-012': {
    support: 'partial',
    useWhen: "A new recruit who is not licensed yet.",
    actions: ['team.enable', 'notify.enable', 'field.define', 'sequence.create', 'trigger.create'],
    cadenceHours: [0, 168, 336],
    channel: 'sms',
    missing:
      'All of it works except the exam status itself. The welcome steps, the leader nudges, ' +
      'and the deadline watch — 90 days out from the platform registration date — all build. ' +
      'What is still by hand is marking the exam passed, because nothing watches a field.',
  },
  'WFB-ARC-013': {
    support: 'blocked',
    actions: [],
    missing:
      'Fires the moment an exam status is set to passed. Dates can start a follow-up now, but ' +
      'nothing watches a field for a change.',
  },
  'WFB-ARC-014': {
    support: 'blocked',
    actions: [],
    missing:
      'Two things missing, not one. A weekly recurring date, and a way to say "the licensed ' +
      'agents" — triggers fire off a date held on each contact, and a training night is ' +
      'neither on the contact nor for everybody.',
  },
  'WFB-ARC-015': {
    support: 'blocked',
    actions: [],
    missing: 'Waits until a compliance stage is acknowledged, with no fixed cap. No such wait.',
  },
  'WFB-ARC-016': {
    support: 'blocked',
    actions: [],
    missing: 'Keyed to a recurring session date that has to come from outside the CRM.',
  },
};

/** Patterns the catalog can express today, with their proven cadence. */
export function buildablePatterns(): { entry: WorkflowEntry; support: PatternSupport }[] {
  return patterns()
    .map((entry) => ({ entry, support: PATTERN_SUPPORT[entry.id] }))
    .filter((p): p is { entry: WorkflowEntry; support: PatternSupport } => Boolean(p.support))
    .filter((p) => p.support.support !== 'blocked');
}

/**
 * The scenario matrix, as code.
 *
 * Section 4 of the library answers "what do you build for this kind of
 * business". It is a lookup, so it is a lookup — deciding which patterns suit
 * a two-owner team is not a judgement call the model should be making freshly
 * each time when the answer has already been worked out and tested.
 */
export interface BusinessShape {
  /** People working the business itself, not the downline. */
  owners: number;
  /** Has a downline they are recruiting into. */
  recruiting: boolean;
  /** Takes bookings on a calendar rather than arranging times by hand. */
  booksAppointments: boolean;
  /** Runs a repeating public session. */
  runsEvents: boolean;
  /** Two-letter country. Anything but US changes compliance and products. */
  country: string;
  /** Selling around a day job: fewer touches, evening wording. */
  partTime: boolean;
}

export interface ScenarioMatch {
  scenarioId: string;
  title: string;
  /** Pattern IDs, in the order section 5 says to build them. */
  patternIds: string[];
  notes: string[];
}

export function matchScenario(shape: BusinessShape): ScenarioMatch {
  const notes: string[] = [];

  // SCN-003. Recruiting is additive: a team leader still needs the client side.
  const recruitPatterns = shape.recruiting ? ['WFB-ARC-012', 'WFB-ARC-013', 'WFB-ARC-014'] : [];
  if (shape.recruiting) {
    notes.push(
      'Team leader (WFB-SCN-003): the recruit side is a second business with its own ' +
        'follow-up. Add the at-risk flag and keep the licensing deadline in view.',
    );
  }

  if (shape.partTime) {
    // SCN-006. The smallest honest build: first touch and a reply alert.
    notes.push(
      'Part time (WFB-SCN-006): no public booking calendar — ask for a good time instead, ' +
        'prefer evening and weekend wording, keep messages short.',
    );
    return {
      scenarioId: 'WFB-SCN-006',
      title: 'Part time agent with a day job',
      patternIds: ['WFB-ARC-001', 'WFB-ARC-002', 'WFB-ARC-003', ...recruitPatterns],
      notes,
    };
  }

  const core = [
    'WFB-ARC-003', // reply alert first: section 5 says build and test this one first
    'WFB-ARC-001',
    'WFB-ARC-002',
    'WFB-ARC-004',
    'WFB-ARC-005',
    'WFB-ARC-006',
    'WFB-ARC-007',
    'WFB-ARC-008',
    'WFB-ARC-009',
    'WFB-ARC-010',
    'WFB-ARC-011',
  ];

  if (!shape.booksAppointments) {
    notes.push(
      'No calendar: the first-touch messages ask for a good time rather than carrying a ' +
        'booking link, and appointment reminders are set by hand (WFB-ARC-002, manual version).',
    );
  }

  if (shape.country !== 'US') {
    // SCN-005. Not a variation — a different compliance regime.
    notes.push(
      `Outside the US (WFB-SCN-005): local product options, local holidays, province in place ` +
        `of state, local portals, and the compliance document sequence. Confirm licensing ` +
        `windows and messaging consent rules for ${shape.country} before building. Do not ` +
        `reuse US portal links or US product terms.`,
    );
  }

  const eventPatterns = shape.runsEvents ? ['WFB-ARC-016'] : [];
  if (shape.runsEvents) {
    notes.push(
      'Recurring public event (WFB-SCN-004): registrants need to reach the CRM, and new ' +
        'prospects should be separated from clients and agents by tag.',
    );
  }

  if (shape.owners > 1) {
    notes.push(
      'Two owners (WFB-SCN-002): lead source decides who gets the alert, and each owner ' +
        'needs their own video link. One branch in first touch, reply alert and reminders.',
    );
    return {
      scenarioId: 'WFB-SCN-002',
      title: 'Two owner team',
      patternIds: [...core, ...recruitPatterns, ...eventPatterns],
      notes,
    };
  }

  return {
    scenarioId: 'WFB-SCN-001',
    title: 'Solo advisor who meets people in person',
    patternIds: [...core, ...recruitPatterns, ...eventPatterns],
    notes,
  };
}

/**
 * A scenario, split into what can be built now and what cannot.
 *
 * The second list is not a failure. It is the honest half of the answer, and
 * an owner reading it learns more about their own system than they would from
 * a plan that silently contained only the first list.
 */
export function planForShape(shape: BusinessShape): {
  scenario: ScenarioMatch;
  ready: { id: string; title: string; support: PatternSupport }[];
  notYet: { id: string; title: string; missing: string }[];
} {
  const scenario = matchScenario(shape);
  const ready: { id: string; title: string; support: PatternSupport }[] = [];
  const notYet: { id: string; title: string; missing: string }[] = [];

  for (const id of scenario.patternIds) {
    const entry = BY_ID.get(id);
    const support = PATTERN_SUPPORT[id];
    if (!entry || !support) continue;
    if (support.support === 'blocked') {
      notYet.push({ id, title: entry.title, missing: support.missing ?? 'not supported yet' });
    } else {
      ready.push({ id, title: entry.title, support });
    }
  }

  return { scenario, ready, notYet };
}

export function countsByKind(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const e of ENTRIES) out[e.kind] = (out[e.kind] ?? 0) + 1;
  return out;
}
