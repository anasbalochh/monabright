import { z } from 'zod';

/**
 * The contract between the Coach and the Builder.
 *
 * Versioned, so old diagnoses stay readable. Every field the Builder acts on
 * is here — it never re-reads the transcript.
 */

/** How sure the Coach is about a field. `assumed` becomes a question on the
 *  approval screen instead of a silently wrong build. */
export const Confidence = z.enum(['high', 'assumed', 'missing']);

/**
 * Business identity, for A2P registration.
 *
 * Carriers reject anything that does not match IRS records exactly, so these
 * are captured word for word. The Coach is instructed never to infer,
 * complete or tidy them, and the owner confirms the exact string before
 * submission.
 */
export const BusinessDetails = z.object({
  legalName: z.string().min(1),
  /** Decides the A2P brand tier, which decides the sending limits. */
  entityType: z.enum(['sole_proprietor', 'llc', 'corporation', 'partnership']),
  ein: z.string().optional(),
  addressLine1: z.string(),
  addressLine2: z.string().optional(),
  city: z.string(),
  state: z.string().length(2),
  postalCode: z.string(),
  /** Must be the client's own site, live, before registration. See site.publish. */
  website: z.string().url().optional(),
  contactName: z.string(),
  email: z.string().email(),
  phone: z.string(),
});

export const Practice = z.object({
  teamSize: z.number().int().min(0),
  /**
   * Years writing business.
   *
   * The Coach is told to ask for it and there was nowhere to put it, so it was
   * being written to invented field names and lost. How long someone has been
   * writing changes what the follow-up should sound like — a six-year agent
   * does not need the same hand-holding as a six-month one.
   */
  yearsWriting: z.number().min(0).max(70).optional(),
  contractLevel: z.string().optional(),
  uplineStructure: z.string().optional(),
  statesLicensed: z.array(z.string().length(2)).default([]),
  ceStatus: z.enum(['current', 'due_soon', 'overdue', 'unknown']).default('unknown'),
  carriersAppointed: z.array(z.string()).default([]),
  /**
   * What they actually sell. This reaches the Builder: IUL needs education and
   * several touches before anyone decides, final expense does not, and a
   * sequence written for one reads wrong for the other.
   */
  productsSold: z.array(z.string()).default([]),
  /** Whether they have ever quantified their chargeback exposure. */
  tracksChargebacks: z.boolean().optional(),
});

/**
 * How the practice runs today.
 *
 * The Builder needs this to know what to provision rather than what to guess:
 * which channels to build sequences on, whether a booking step belongs in the
 * pipeline, and what is being migrated away from.
 */
export const Operations = z.object({
  /** Spreadsheet, GoHighLevel, a notebook, nothing. Shapes the migration note. */
  currentTools: z.array(z.string()).default([]),
  /** Whether the pipeline needs an appointment stage at all. */
  booksAppointments: z.boolean().optional(),
  /** Channels the owner wants follow-up on. Decides which sequences get built. */
  channels: z.array(z.enum(['sms', 'email'])).default([]),
  /** When they can actually take calls, so follow-up is not scheduled into a wall. */
  workingHours: z.string().optional(),
  /**
   * Whether the people they follow up agreed to be contacted, as the owner
   * understands it, and how.
   *
   * The interview asked this and had nowhere to write the answer — the topic
   * looked for fields that did not exist — so it stayed "open" and Sage asked
   * it again. Seen twice in production conversations.
   */
  consentCaptured: z.enum(['yes', 'no', 'unsure']).optional(),
  consentHow: z.string().optional(),
});

/**
 * Where they are trying to get to.
 *
 * The insight dashboard cannot say someone is behind without knowing what they
 * are aiming at, and the WFG advancement structure is not in our hands yet. So
 * the Coach collects the owner's own targets during onboarding and the
 * dashboard is useful from day one.
 */
export const GoalTarget = z.object({
  key: z.string(),
  label: z.string(),
  target: z.number(),
  /** ISO date. Optional: not every goal has a window. */
  deadline: z.string().optional(),
  origin: z.enum(['agent', 'imo']).default('agent'),
});

export const LeadFlow = z.object({
  sources: z.array(z.string()).default([]),
  monthlyVolume: z.number().int().min(0).optional(),
  currentResponseTime: z.string().optional(),
  firstTouchChannel: z.enum(['call', 'sms', 'email', 'none']).optional(),
  whatHappensAfterNoAnswer: z.string().optional(),
});

/**
 * The problems this product knows how to fix.
 *
 * A fixed vocabulary rather than free text, and that is the whole point. The
 * promise is that the Coach works out what is actually going wrong and the
 * Builder builds the answer to *that* — so "what is going wrong" has to be
 * something code can read. With a free-text area, an agent whose problem is
 * that no leads ever reach them could be handed a follow-up sequence, and
 * nothing anywhere would notice.
 *
 * Each area has exactly one remedy in REMEDIES below. Adding a new kind of
 * problem means adding the build that answers it, in the same commit.
 */
export const PainArea = z.enum([
  /** Leads go cold because nothing follows up after the first no-answer. */
  'lead_followup',
  /** No reliable way for a lead to arrive — no form, no single front door. */
  'lead_capture',
  /** Leads live in a spreadsheet, a notebook or their head. No pipeline. */
  'organisation',
  /** Texting without consent on record, or before the campaign is approved. */
  'consent_compliance',
  /** Cannot see where they stand against what they are trying to write. */
  'visibility',
  /** Downline contract levels, licensing and CE tracked by memory. */
  'team_tracking',
  /** New recruits go quiet in their first weeks and nobody notices in time. */
  'recruit_followup',
  /** Clients drift after the sale and policies lapse in the first year. */
  'client_retention',
  /** Back-office numbers re-keyed by hand, or not looked at at all. */
  'client_data',
]);
export type PainArea = z.infer<typeof PainArea>;

export const PainPoint = z.object({
  area: PainArea,
  /** The owner's own words. What makes the diagnosis theirs rather than ours. */
  evidence: z.string(),
  ownerSeverity: z.number().int().min(1).max(5),
});
export type PainPoint = z.infer<typeof PainPoint>;

/** What the Builder is allowed to provision. Nothing outside this is built. */
export const Requested = z.object({
  pipelines: z.array(z.object({ name: z.string(), stages: z.array(z.string()).min(2) })).default([]),
  sequences: z.array(z.object({
    name: z.string(),
    channel: z.enum(['sms', 'email']),
    stepCount: z.number().int().min(1).max(12),
  })).default([]),
  forms: z.array(z.object({ name: z.string() })).default([]),
  dashboards: z.array(z.string()).default([]),
  modules: z.array(z.enum(['life'])).default([]),
  /**
   * Downline tracking, for an owner who leads a team.
   *
   * A flag rather than a list, because the roster is the thing being built and
   * the people in it come later — a team leader who cannot recall four contract
   * levels mid-conversation should still get somewhere to put them.
   */
  trackTeam: z.boolean().default(false),
  /** Custom contact fields the conversation implied, e.g. a lead source list. */
  customFields: z
    .array(
      z.object({
        key: z.string(),
        label: z.string(),
        kind: z.enum(['text', 'number', 'date', 'select', 'boolean']),
        options: z.array(z.string()).default([]),
      }),
    )
    .default([]),
});
export type Requested = z.infer<typeof Requested>;

export const Diagnosis = z.object({
  version: z.literal('1'),
  business: BusinessDetails,
  practice: Practice,
  operations: Operations.default({}),
  leadFlow: LeadFlow,
  goals: z
    .object({
      targets: z.array(GoalTarget).default([]),
      /** What "a good year" looks like to them, in their own words. */
      twelveMonths: z.string().optional(),
    })
    .default({}),
  painPoints: z.array(PainPoint).default([]),
  recommendation: z.object({
    headline: z.string(),
    rationale: z.string(),
    expectedOutcome: z.string(),
  }),
  requested: Requested,
  /** field path -> confidence. Anything `assumed` is surfaced for approval. */
  confidence: z.record(z.string(), Confidence).default({}),
  /**
   * What Sage hands the Workflow Builder, beyond the facts.
   *
   * displayName is the name a workflow uses when it talks to the agent's
   * leads and clients — asked once, at the first handoff. The brief is Sage's
   * own account of the conversation: the problem, what was tried, the fix
   * agreed, how urgent it is.
   */
  handoff: z
    .object({
      displayName: z.string().optional(),
      brief: z
        .object({
          problem: z.string(),
          tried: z.string().optional(),
          fix: z.string(),
          urgency: z.string().optional(),
          context: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
  transcriptRef: z.string().uuid().optional(),
});

export type Diagnosis = z.infer<typeof Diagnosis>;
export type BusinessDetails = z.infer<typeof BusinessDetails>;
export type Operations = z.infer<typeof Operations>;
export type GoalTarget = z.infer<typeof GoalTarget>;

/** Fields the Coach must never guess at. Enforced in the Coach's tools. */
export const VERBATIM_FIELDS = [
  'business.legalName',
  'business.ein',
  'business.entityType',
  'business.addressLine1',
  'business.postalCode',
] as const;

/** Field paths the owner is asked to confirm before anything is submitted. */
export function fieldsNeedingConfirmation(d: Diagnosis): string[] {
  return Object.entries(d.confidence)
    .filter(([, c]) => c !== 'high')
    .map(([path]) => path)
    .sort();
}

/**
 * What each diagnosed problem obliges the build to contain.
 *
 * This is the hinge of the whole product. The Coach decides what is wrong; the
 * Builder builds; and this table is what makes the second actually answer the
 * first instead of merely following it in time. A follow-up problem has to
 * produce a follow-up sequence. A lead capture problem has to produce a form.
 * If it does not, the owner gets a CRM that is beside the point.
 *
 * `needs` reads the build request rather than the finished plan, because that
 * is where the decision is made — by the time the plan exists, the chance to
 * catch a mismatch is gone.
 */
export interface Remedy {
  /** How the problem is put to the owner, in their terms. */
  problem: string;
  /** What gets built for it, in their terms. */
  answer: string;
  /** Whether this build request actually answers it. */
  needs(requested: Requested): boolean;
  /** The names of the things being built for it, for the owner to read. */
  names(requested: Requested): string[];
}

export const REMEDIES: Record<PainArea, Remedy> = {
  lead_followup: {
    problem: 'Leads go quiet and nothing follows up',
    answer: 'An automatic follow-up sequence',
    needs: (r) => r.sequences.length > 0,
    names: (r) => r.sequences.map((s) => `${s.name} (${s.stepCount} steps by ${s.channel})`),
  },
  lead_capture: {
    problem: 'No reliable way for a new lead to reach you',
    answer: 'A hosted lead capture form with consent built in',
    needs: (r) => r.forms.length > 0,
    names: (r) => r.forms.map((f) => f.name),
  },
  organisation: {
    problem: 'Leads live in a spreadsheet, a notebook or your head',
    answer: 'A pipeline with the stages you actually work',
    needs: (r) => r.pipelines.length > 0,
    names: (r) => r.pipelines.map((p) => `${p.name}: ${p.stages.join(' → ')}`),
  },
  consent_compliance: {
    problem: 'Texting without consent on record',
    answer: 'Consent capture, and the Privacy Policy and Terms carriers ask for',
    // consent.enable is ordered first whenever anything sends, so a form or a
    // sequence is itself the remedy here. Requesting nothing that sends leaves
    // nothing to consent to.
    needs: (r) => r.forms.length > 0 || r.sequences.length > 0,
    names: () => ['Consent capture, Privacy Policy and Terms'],
  },
  visibility: {
    problem: 'No view of where you stand against what you are trying to write',
    answer: 'A back-office dashboard, measured against your own targets',
    needs: (r) => r.dashboards.length > 0,
    names: (r) => r.dashboards,
  },
  recruit_followup: {
    problem: 'New recruits go quiet and nobody notices in time',
    answer: 'An automatic check-in for new recruits',
    needs: (r) => r.sequences.length > 0,
    names: (r) => r.sequences.map((s) => `${s.name} (${s.stepCount} steps by ${s.channel})`),
  },
  client_retention: {
    problem: 'Clients drift after the sale and policies lapse',
    answer: 'A check-in for clients after their policy issues',
    needs: (r) => r.sequences.length > 0,
    names: (r) => r.sequences.map((s) => `${s.name} (${s.stepCount} steps by ${s.channel})`),
  },
  team_tracking: {
    problem: 'Contract levels, licensing and CE tracked by memory',
    answer: 'A team roster tracking contract level, licensing, CE and chargeback exposure',
    needs: (r) => r.trackTeam,
    names: () => [
      'Contract level and override per person',
      'States licensed, and CE status with a due date',
      'Chargeback exposure still inside the window',
    ],
  },
  client_data: {
    problem: 'Back-office numbers re-keyed by hand',
    answer: 'Fields on the record that hold them, so they are entered once',
    needs: (r) => r.customFields.length > 0 || r.modules.includes('life'),
    names: (r) => r.customFields.map((f) => f.label),
  },
};

/** A diagnosed problem, and what the build does about it. */
export interface RemedyLine {
  area: PainArea;
  problem: string;
  answer: string;
  /** The owner's own words about it. */
  evidence: string;
  severity: number;
  /** Empty when nothing in the build answers this problem. */
  builds: string[];
  addressed: boolean;
}

/**
 * The diagnosis and the build, side by side.
 *
 * Sorted by how much the owner said it hurts, so the thing they care most
 * about is the first line they read.
 */
export function remedyLines(
  painPoints: PainPoint[],
  requested: Requested,
): RemedyLine[] {
  return [...painPoints]
    .sort((a, b) => b.ownerSeverity - a.ownerSeverity)
    .map((p) => {
      const remedy = REMEDIES[p.area];
      const addressed = remedy.needs(requested);
      return {
        area: p.area,
        problem: remedy.problem,
        answer: remedy.answer,
        evidence: p.evidence,
        severity: p.ownerSeverity,
        builds: addressed ? remedy.names(requested) : [],
        addressed,
      };
    });
}

/**
 * Problems the owner called serious that the build does not answer.
 *
 * Severity 3 and up, because a 1 or a 2 is something they mentioned rather
 * than something they are asking to have fixed. Anything returned here is a
 * build that misses the point, and it is caught before the owner sees a plan.
 */
export function unaddressedPains(painPoints: PainPoint[], requested: Requested): RemedyLine[] {
  return remedyLines(painPoints, requested).filter((l) => !l.addressed && l.severity >= 3);
}

/**
 * Every requested follow-up under its own name.
 *
 * Seen in production: a text and an email follow-up both called "Bought lead
 * follow-up". A trigger starts a sequence by name, so the build failed looking
 * one up and found two. Done in code at approval — the owner has already read
 * the names, and adding "(text)" or "(email)" changes nothing they decided.
 */
export function distinctSequenceNames(requested: Requested): Requested {
  const count = new Map<string, number>();
  for (const s of requested.sequences) {
    const k = s.name.trim().toLowerCase();
    count.set(k, (count.get(k) ?? 0) + 1);
  }
  const taken = new Set<string>();
  const sequences = requested.sequences.map((s) => {
    let name = s.name.trim();
    if ((count.get(name.toLowerCase()) ?? 0) > 1) name = `${name} (${s.channel === 'sms' ? 'text' : 'email'})`;
    let unique = name;
    for (let i = 2; taken.has(unique.toLowerCase()); i++) unique = `${name} ${i}`;
    taken.add(unique.toLowerCase());
    return { ...s, name: unique };
  });
  return { ...requested, sequences };
}

/**
 * What every client's CRM has, whatever the conversation dwelt on.
 *
 * The architecture document names a core shared by every client: contacts
 * and lead capture, and a pipeline. A real build came out with neither a lead
 * form nor anywhere for a lead to arrive with consent, because the summary
 * had not asked for one. And for a life insurance agent who named a target,
 * the brief's success criterion is a dashboard that says where they stand
 * against it — so a stated target brings one.
 *
 * Added to the summary, where the owner sees it and can remove it; never
 * forced past their choice.
 */
export function withCore(requested: Requested, opts: { hasTargets: boolean; hasCrm?: boolean }): Requested {
  const out: Requested = { ...requested };
  // An account that already has its CRM gets only what was asked for.
  if (opts.hasCrm) return out;
  if (!out.pipelines.length) {
    out.pipelines = [{ name: 'Lead pipeline', stages: ['New lead', 'Contacted', 'Appointment set', 'Won', 'Lost'] }];
  }
  if (!out.forms.length) out.forms = [{ name: 'Lead capture form' }];
  if (opts.hasTargets && !out.dashboards.length) out.dashboards = ['Your numbers vs target'];
  return out;
}
