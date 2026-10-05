import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  A2PUseCase,
  compliantConsent,
  defineAction,
  fitsDailyCeiling,
  missingSmsClauses,
  registrationGaps,
  type BrandTier,
  type Effect,
} from '@monabright/shared';

/** The registration-relevant columns on orgs, written from the Diagnosis. */
interface OrgRegistrationRow {
  legal_name: string | null;
  entity_type: string | null;
  ein: string | null;
  address_line1: string | null;
  address_line2: string | null;
  city: string | null;
  state: string | null;
  postal_code: string | null;
  website: string | null;
  contact_name: string | null;
  contact_email: string | null;
  contact_phone: string | null;
}

/**
 * The build action catalog.
 *
 * Each action is small on purpose. The Builder composes them; it never
 * generates configuration freely. Adding a capability is a new file here.
 */

export const pipelineCreate = defineAction({
  id: 'pipeline.create',
  description: 'Create a sales pipeline with ordered stages.',
  input: z.object({
    name: z.string().min(1).max(80),
    stages: z.array(z.string().min(1).max(40)).min(2).max(10),
  }),
  preview: ({ name, stages }) =>
    `Create a pipeline called "${name}" with ${stages.length} stages: ${stages.join(' → ')}.`,
  async apply(ctx, { name, stages }): Promise<Effect[]> {
    const pipeline = await ctx.db.insert('pipelines', { name });
    const rows = await ctx.db.insertMany(
      'stages',
      stages.map((s, i) => ({ pipeline_id: pipeline.id, name: s, position: i })),
    );
    return [
      { entity: 'pipelines', entityId: pipeline.id },
      ...rows.map((r) => ({ entity: 'stages', entityId: r.id })),
    ];
  },
});

/** Columns on contacts, as letters only, so "First Name", first_name and firstname all match. */
const BUILT_IN_CONTACT_FIELDS = new Set([
  'firstname',
  'lastname',
  'name',
  'fullname',
  'email',
  'emailaddress',
  'phone',
  'phonenumber',
  'mobile',
  'mobilenumber',
  'timezone',
  'source',
]);

export const fieldDefine = defineAction({
  id: 'field.define',
  description:
    'Add a custom field to contact records. Every contact already has first name, last name, ' +
    'email, phone, timezone and source — never define those; define only what is specific to this business.',
  input: z
    .object({
      key: z.string().regex(/^[a-z][a-z0-9_]{1,38}$/, 'key must be lower_snake_case'),
      label: z.string().min(1).max(60),
      kind: z.enum(['text', 'number', 'date', 'select', 'boolean']),
      options: z.array(z.string()).max(20).default([]),
    })
    /**
     * A field the contact already has.
     *
     * Seen in production: a plan that defined "First Name" and "Last Name" as
     * custom fields. The contact has those as columns, so the build would
     * have put a second, empty name box on every record, and forms and
     * messages would have read one while the owner filled in the other.
     * Checked on the key and the label both — "fname" labelled "First Name"
     * is the same mistake.
     */
    .superRefine((input, ctx) => {
      const builtIn = [input.key, input.label]
        .map((s) => s.toLowerCase().replace(/[^a-z]/g, ''))
        .find((s) => BUILT_IN_CONTACT_FIELDS.has(s));
      if (builtIn) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['key'],
          message:
            `"${input.label}" is already on every contact (first name, last name, email, phone, ` +
            'timezone and source are built in). Remove this step.',
        });
      }
    }),
  preview: ({ label, kind }) => `Add a ${kind} field "${label}" to every contact.`,
  async apply(ctx, input): Promise<Effect[]> {
    // Unique on (org_id, key). A field already defined is a field already
    // defined — a second build should find it and move on, not fail and take
    // the rest of the plan down with it.
    const existing = await ctx.db.selectOne<{ id: string }>('custom_fields', { key: input.key });
    if (existing) return [];

    const row = await ctx.db.insert('custom_fields', input);
    return [{ entity: 'custom_fields', entityId: row.id }];
  },
});

/**
 * Consent must exist before anything can send, so every messaging action
 * declares this as a dependency and the executor orders it first.
 */
/** The owner's wording when it is complete, the compliant wording when it is not. */
export function withCompliantWording(
  input: { marketingText?: string; transactionalText?: string },
  businessName: string,
): { marketingText: string; transactionalText: string } {
  const given = `${input.marketingText ?? ''}\n${input.transactionalText ?? ''}`;
  if (input.marketingText && input.transactionalText && missingSmsClauses(given).length === 0) {
    return { marketingText: input.marketingText, transactionalText: input.transactionalText };
  }
  return compliantConsent(businessName);
}

export const consentEnable = defineAction({
  id: 'consent.enable',
  description:
    'Turn on consent capture and publish the Privacy Policy and Terms pages. The wording is ' +
    'written by code with every clause carriers require — pass an empty input: {}.',
  input: z.object({
    marketingText: z.string().optional(),
    transactionalText: z.string().optional(),
  }),
  preview: () =>
    'Publish your Privacy Policy and Terms pages with the SMS wording carriers require, and turn on consent capture.',
  async apply(ctx, rawInput): Promise<Effect[]> {
    /**
     * Wording that is missing a clause is replaced, not refused.
     *
     * A page still cannot go live missing a clause — that is the carrier
     * rejection this prevents. But refusing meant the whole build failed at
     * its first step, in production, because a model left out "message
     * frequency". The compliant wording is boilerplate with the business name
     * in it, so code writes it, and nothing incomplete is ever published.
     */
    const org = await ctx.db.selectOne<{ legal_name: string | null; name: string | null }>('orgs', {
      id: ctx.orgId,
    });
    const input = withCompliantWording(rawInput, org?.legal_name ?? org?.name ?? '');
    const missing = missingSmsClauses(`${input.marketingText}\n${input.transactionalText}`);
    if (missing.length) {
      throw new Error(`Consent text is missing required SMS clauses: ${missing.join(', ')}`);
    }

    /**
     * Already on? Then this step is done, and doing nothing is the correct
     * outcome rather than a failure.
     *
     * Consent is a per-org singleton and it is in every plan that sends, so
     * without this an owner's SECOND build — adding a sequence a month later —
     * hits the unique index on (org_id, slug), throws, and the executor rolls
     * back everything else in that plan. Found by running the executor against
     * the real database; MemoryDb has no unique indexes, so it could not have
     * surfaced there.
     *
     * Note what is NOT returned: an effect. An effect is what rollback
     * deletes, so claiming a row this run did not create would mean a later
     * failure wiping the consent record the client has been collecting
     * against. Existing rows are left alone in both directions.
     */
    const existing = await ctx.db.selectOne<{ id: string }>('forms', { slug: 'consent' });
    if (existing) return [];

    const row = await ctx.db.insert('forms', {
      slug: 'consent',
      name: 'Consent',
      fields: [],
      consent_text: input.marketingText,
    });
    return [{ entity: 'forms', entityId: row.id }];
  },
});

export const formCreate = defineAction({
  id: 'form.create',
  description: 'Create a hosted lead capture form with consent built in.',
  requires: ['consent.enable'],
  input: z.object({
    name: z.string().min(1).max(80),
    slug: z.string().regex(/^[a-z0-9-]{2,40}$/),
    fields: z
      .array(z.object({ key: z.string(), label: z.string(), required: z.boolean().default(false) }))
      .max(15),
  }),
  preview: ({ name, fields }) =>
    `Create a lead capture form "${name}" with ${fields.length} fields, plus two optional consent boxes.`,
  async apply(ctx, input): Promise<Effect[]> {
    // Idempotent on the slug, which is unique per org. A second build naming
    // the same form should find it rather than fail the whole plan.
    const existing = await ctx.db.selectOne<{ id: string }>('forms', { slug: input.slug });
    if (existing) return [];

    // Consent boxes are added by the renderer, always unchecked and always
    // optional. There is no field in this schema that could make one
    // pre-ticked or required — that is deliberate, and it is why this
    // rejection cause cannot occur.
    const row = await ctx.db.insert('forms', {
      slug: input.slug,
      name: input.name,
      fields: input.fields,
      consent_text: 'See consent.enable',
      /**
       * The public address, decided here and stored on the row.
       *
       * It used to be generated at publish time and held in a Map in the web
       * server, so the URL a client put on their business card stopped
       * working the moment a session expired. On the row it lasts as long as
       * the form does.
       *
       * Not the slug: the slug is unique per org, and this URL is public
       * across all of them.
       */
      public_key: publicKey(),
    });
    return [{ entity: 'forms', entityId: row.id }];
  },
});

/**
 * A public form key.
 *
 * Twelve hex characters, so the address cannot be found by trying but can
 * still be read out over the phone. It is not a secret — the page behind it is
 * meant to be public. It needs only to be unguessable enough that one client's
 * leads do not wander into another's.
 */
const publicKey = (): string => randomUUID().replace(/-/g, '').slice(0, 12);

/**
 * Follow-up sequence.
 *
 * Sized against the org's A2P brand tier. Most WFG agents are sole
 * proprietors, capped at roughly 3,000 segments a day — so a sequence that
 * would exceed the ceiling is refused here rather than provisioned and left
 * to fail silently after launch.
 */
export const sequenceCreate = defineAction({
  id: 'sequence.create',
  description: 'Create an automated follow-up sequence of SMS or email messages.',
  requires: ['consent.enable', 'notify.enable'],
  input: z.object({
    name: z.string().min(1).max(80),
    channel: z.enum(['sms', 'email']),
    steps: z
      .array(
        z.object({
          waitHours: z.number().int().min(0).max(24 * 30),
          subject: z.string().max(120).optional(),
          body: z.string().min(1).max(1200),
          /**
           * Who the step is addressed to.
           *
           * `owner` is the internal text — it goes to the agent's own phone
           * about this contact, not to the contact. Use `{first_name}` in the
           * body and the contact's name is put in; it is the only merge field,
           * because the alert is useless without a name and dangerous with
           * arbitrary record access.
           *
           * An owner step is always an SMS whatever the sequence's channel is.
           * A nudge that lands in an inbox is a nudge that gets read tomorrow.
           */
          audience: z.enum(['contact', 'owner']).default('contact'),
        }),
      )
      .min(1)
      .max(12),
    /** Used to check the sequence fits the sending ceiling. */
    expectedContactsPerDay: z.number().int().min(1).max(10_000).default(50),
  }),
  preview: ({ name, channel, steps }) => {
    const toOwner = steps.filter((s) => s.audience === 'owner').length;
    const toContact = steps.length - toOwner;
    const days = Math.round(steps.reduce((h, s) => h + s.waitHours, 0) / 24);
    // The owner steps are named separately because they are the ones the agent
    // will actually feel — a text arriving on their own phone.
    const nudges = toOwner
      ? `, plus ${toOwner} text${toOwner === 1 ? '' : 's'} to you when someone needs a call`
      : '';
    return (
      `Create a ${toContact}-step ${channel.toUpperCase()} follow-up called "${name}"${nudges}, ` +
      `finishing ${days} days after it starts.`
    );
  },
  async apply(ctx, input): Promise<Effect[]> {
    const ownerSteps = input.steps.filter((s) => s.audience === 'owner');

    // An owner step cannot go anywhere without somewhere to send it. `requires`
    // orders notify.enable first when it is in the plan, but it does not make
    // it present — so this is the check that stops a sequence being provisioned
    // with a nudge that could only ever be refused.
    if (ownerSteps.length) {
      const settings = await ctx.db.selectOne<{ id: string }>('notification_settings', {
        org_id: ctx.orgId,
      });
      if (!settings) {
        throw new Error(
          `"${input.name}" has ${ownerSteps.length} step(s) addressed to you, but alerts to ` +
            'your phone are not set up. Add notify.enable to this plan, or make those steps ' +
            'messages to the contact instead.',
        );
      }
    }

    /**
     * Everything that costs a carrier segment.
     *
     * Owner alerts are ordinary SMS over the same registered number, so they
     * count — including inside an email sequence, which is the case that would
     * otherwise slip through: the old check ran only when the sequence channel
     * was sms, and an email sequence with three owner nudges would have been
     * measured as zero.
     */
    const smsBodies = input.steps
      .filter((s) => s.audience === 'owner' || input.channel === 'sms')
      .map((s) => s.body);

    if (smsBodies.length) {
      const org = await ctx.db.selectOne<{ brand_tier: BrandTier }>('orgs', { id: ctx.orgId });
      const tier = org?.brand_tier ?? 'unregistered';
      const fit = fitsDailyCeiling(tier, input.expectedContactsPerDay, smsBodies);
      if (!fit.ok) {
        throw new Error(
          `This sequence would send about ${fit.projected} message segments a day, ` +
            `over the ${fit.ceiling} allowed for a ${tier.replace('_', ' ')} sender. ` +
            `Shorten the messages, reduce the steps, or register an EIN for a higher limit.`,
        );
      }
    }

    const seq = await ctx.db.insert('sequences', { name: input.name, active: true });
    const steps = await ctx.db.insertMany(
      'sequence_steps',
      input.steps.map((s, i) => ({
        sequence_id: seq.id,
        position: i,
        wait_hours: s.waitHours,
        // An owner alert is always a text, whatever the sequence is built on.
        channel: s.audience === 'owner' ? 'sms' : input.channel,
        audience: s.audience,
        subject: s.audience === 'owner' ? null : s.subject ?? null,
        body: s.body,
      })),
    );
    /**
     * A workflow built again replaces the one before it.
     *
     * Seen in a Chrome run: an agent asked for a recruit check-in a second
     * time. The first "New Recruit Check-In" and its date trigger were still
     * active, the new trigger found two sequences by that name and the build
     * failed — and had it not, every new recruit would have been welcomed
     * twice. The old one is retired, not deleted (contacts already in it
     * finish it), and a failed build puts it back.
     */
    const retired: Effect[] = [];
    const before = await ctx.db.selectMany<{ id: string }>('sequences', { name: input.name, active: true });
    for (const old of before.filter((s) => s.id !== seq.id)) {
      await ctx.db.update('sequences', old.id, { active: false });
      retired.push({ entity: 'sequences', entityId: old.id, restore: { active: true } });
      const triggers = await ctx.db.selectMany<{ id: string }>('triggers', { sequence_id: old.id, active: true });
      for (const t of triggers) {
        await ctx.db.update('triggers', t.id, { active: false });
        retired.push({ entity: 'triggers', entityId: t.id, restore: { active: true } });
      }
    }
    return [
      { entity: 'sequences', entityId: seq.id },
      ...steps.map((s) => ({ entity: 'sequence_steps', entityId: s.id })),
      ...retired,
    ];
  },
});

/**
 * The downline.
 *
 * A team leader under an IMO is paid on other people's production, which means
 * four facts about each of them decide their income: what contract level the
 * person is on (that is the override), whether they are licensed in the state
 * they are selling into, whether their CE is current, and how much advanced
 * commission is still inside the chargeback window.
 *
 * Those four are columns, not notes. Everything else about a downline is the
 * IMO's business and none of ours.
 *
 * Members are optional. A team leader who says "I have four people but I'd have
 * to look up their levels" gets the roster with four names and blanks to fill,
 * which is more useful than nothing and honest about what we were told.
 */
export const teamEnable = defineAction({
  id: 'team.enable',
  description:
    'Set up downline tracking: who is on the team, their contract level and override, ' +
    'licensing, CE status and chargeback exposure. Use when the owner leads a team.',
  input: z.object({
    members: z
      .array(
        z.object({
          name: z.string().min(1).max(120),
          contractLevel: z.string().max(60).optional(),
          overridePoints: z.number().min(0).max(150).optional(),
          statesLicensed: z.array(z.string().length(2)).default([]),
          /** ISO date. Omitted when the owner did not know it. */
          /**
           * ISO date, e.g. 2027-03-14.
           *
           * The pattern used to read `/^d{4}-d{2}-d{2}$/` — no backslashes —
           * which matches the literal text "dddd-dd-dd" and nothing else. So
           * every real date was refused and a roster with CE dates on it,
           * which is the whole point of the roster, could never be built. It
           * survived because MemoryDb exercised the path with dates omitted.
           */
          ceDueOn: z
            .string()
            .regex(/^\d{4}-\d{2}-\d{2}$/, 'must be an ISO date like 2027-03-14')
            .optional(),
          chargebackExposureUsd: z.number().min(0).optional(),
          status: z.enum(['active', 'inactive', 'onboarding']).default('active'),
        }),
      )
      .max(200)
      .default([]),
  }),
  preview: ({ members }) =>
    members.length
      ? `Set up team tracking for ${members.length} ${members.length === 1 ? 'person' : 'people'} — ` +
        'contract level, licensing, CE status and chargeback exposure for each.'
      : 'Set up team tracking — contract level, licensing, CE status and chargeback exposure, ready for you to add your people.',
  async apply(ctx, input): Promise<Effect[]> {
    if (!input.members.length) return [];

    // ce_status is set by a trigger from ce_due_on, so it is never written
    // here — a status typed by hand goes stale the day after it is typed.
    const rows = await ctx.db.insertMany(
      'team_members',
      input.members.map((m) => ({
        name: m.name,
        contract_level: m.contractLevel ?? null,
        override_points: m.overridePoints ?? null,
        states_licensed: m.statesLicensed,
        ce_due_on: m.ceDueOn ?? null,
        chargeback_exposure_usd: m.chargebackExposureUsd ?? 0,
        status: m.status,
      })),
    );
    return rows.map((r) => ({ entity: 'team_members', entityId: r.id }));
  },
});

/**
 * The back-office dashboard.
 *
 * A dashboard here is a saved question, not a page: which signals to compute,
 * and where the numbers come from. The arithmetic lives in
 * packages/shared/src/insight.ts and is unit tested, because no model does
 * arithmetic on an agent's business — the model only writes the sentence over
 * the top of numbers code produced.
 *
 * The source defaults to manual, and that is the honest default rather than a
 * placeholder. WFG has no public API; the extraction layer is a later stage. A
 * dashboard the agent can fill in themselves says something true on day one,
 * and switching it to 'wfg' later changes where the snapshots come from and
 * nothing else.
 *
 * Targets are written with it. A dashboard without one cannot say whether
 * someone is behind — only what happened — and "you wrote 6 cases" is a number,
 * not an insight.
 */
export const dashboardCreate = defineAction({
  id: 'dashboard.create',
  description:
    'Create the back-office dashboard: which signals to track and the targets to measure them ' +
    'against. Use when the owner cannot see where they stand.',
  input: z.object({
    name: z.string().min(1).max(80),
    source: z.enum(['manual', 'wfg']).default('manual'),
    metrics: z.array(z.string().min(1).max(40)).min(1).max(12),
    targets: z
      .array(
        z.object({
          key: z.string().min(1).max(40),
          label: z.string().min(1).max(80),
          target: z.number(),
          /** ISO date. Only when the owner gave a deadline. */
          // \d, not d: the pattern was missing its backslashes and refused every
          // real date ("2026-12-31") while accepting "dddd-dd-dd".
          deadline: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        }),
      )
      .max(12)
      .default([]),
  }),
  preview: ({ name, metrics, targets, source }) =>
    `Create a dashboard "${name}" tracking ${metrics.length} ` +
    `${metrics.length === 1 ? 'signal' : 'signals'}` +
    (targets.length ? ` against ${targets.length} of your own targets` : ' (no targets yet)') +
    (source === 'manual' ? ', from numbers you enter yourself.' : ', from your back office.'),
  async apply(ctx, input): Promise<Effect[]> {
    // Unique on (org_id, name). A dashboard by this name already exists, so
    // the targets below are the only part of this step left to do — and those
    // are keyed separately, so they are still worth running.
    // (It used to return here, skipping the targets the comment above says
    // are still worth running.)
    const already = await ctx.db.selectOne<{ id: string }>('dashboards', { name: input.name });
    const effects: Effect[] = [];

    if (!already) {
      const dashboard = await ctx.db.insert('dashboards', {
        name: input.name,
        source: input.source,
        metrics: input.metrics,
      });
      effects.push({ entity: 'dashboards', entityId: dashboard.id });
    }

    /**
     * The source row is what a later extraction run writes snapshots against.
     * Created disconnected, because nothing is connected yet and saying
     * otherwise would make the dashboard look broken rather than empty.
     *
     * One per kind per org (unique), so an account's second build — a second
     * dashboard — reuses it. Inserting again failed the whole build and rolled
     * it back; found building twice into one account in production.
     */
    const existingSource = await ctx.db.selectOne<{ id: string }>('data_sources', { kind: input.source });
    if (!existingSource) {
      const source = await ctx.db.insert('data_sources', {
        kind: input.source,
        status: 'disconnected',
      });
      effects.push({ entity: 'data_sources', entityId: source.id });
    }

    /**
     * Targets are unique per org by key, so a second build naming the same
     * target updated nothing and failed the insert — rolling back the whole
     * build. One that exists is updated in place (and is not an effect: this
     * build did not create it, so a later failure must not delete it).
     */
    for (const t of input.targets) {
      const row = {
        key: t.key,
        label: t.label,
        target: t.target,
        deadline: t.deadline ?? null,
        // Never 'imo': we have not read anything from an IMO. A target the
        // owner stated is the only kind this product currently has.
        origin: 'agent',
      };
      const existing = await ctx.db.selectOne<{ id: string }>('targets', { key: t.key });
      if (existing) {
        await ctx.db.update('targets', existing.id, row);
      } else {
        const inserted = await ctx.db.insert('targets', row);
        effects.push({ entity: 'targets', entityId: inserted.id });
      }
    }

    return effects;
  },
});

/**
 * Alerts to the owner's own phone.
 *
 * The build library ends nearly every pattern the same way: the automation
 * does what it can, then it tells the agent to pick up the phone. It is blunt
 * about the mechanism too — never a task, always a text, because agents work
 * from their phones and a task list does not get done.
 *
 * Without this, a no-show recovery is two messages that stop, with the step
 * that actually recovers the meeting missing and nobody told.
 *
 * The phone is the owner's own, taken word for word from the approved
 * Diagnosis. Not model-generated and not tidied: this is the number the A2P
 * registration was filed with, and it is the one number in the system where
 * getting a digit wrong means the alerts go to a stranger.
 */
export const notifyEnable = defineAction({
  id: 'notify.enable',
  description:
    "Turn on internal alerts to the owner's own phone, so a sequence can tell them when " +
    'someone needs a call. Required before any follow-up step addressed to the owner. The ' +
    'phone must be the one from the diagnosis, exactly as it was given.',
  input: z.object({
    phone: z.string().min(7).max(32),
    /** The owner's own zone, so a 9pm cut-off means 9pm where they are. */
    timezone: z.string().min(3).max(64).default('America/New_York'),
    /**
     * Whether to hold alerts overnight.
     *
     * On unless the owner asked otherwise. The library's argument for the
     * internal text is that it lands when the agent can act, which is an
     * argument for off — but a 3am text about a no-show helps nobody, and the
     * owner is the one who gets to decide that about their own phone.
     */
    quietHours: z.boolean().default(true),
  }),
  preview: ({ phone, quietHours }) =>
    `Send alerts to your own phone at ${phone} when someone needs a call from you` +
    (quietHours ? ', held overnight until 8am.' : ', at any hour.'),
  async apply(ctx, input): Promise<Effect[]> {
    /**
     * One row per org, so a second build finds it already there.
     *
     * Left exactly as it is rather than updated, and that is the safer of the
     * two. The row carries `enabled` and `opted_out_at` — a preference the
     * owner may have turned off, and a withdrawal that is not ours to undo.
     * A build that overwrote them would quietly switch alerts back on for
     * somebody who had switched them off, which is worse than a build that
     * changes nothing.
     */
    const existing = await ctx.db.selectOne<{ id: string }>('notification_settings', {
      org_id: ctx.orgId,
    });
    if (existing) return [];

    const row = await ctx.db.insert('notification_settings', {
      phone: input.phone,
      timezone: input.timezone,
      quiet_hours: input.quietHours,
      enabled: true,
      // Never written here. An owner who sent STOP has withdrawn something,
      // and a later build must not be able to quietly undo that.
    });
    return [{ entity: 'notification_settings', entityId: row.id }];
  },
});

/**
 * A date coming round, and the follow-up it starts.
 *
 * The only thing that could start a sequence before this was a person
 * enrolling somebody. That left every pattern in the build library which
 * begins on its own with nowhere to go — a policy up for renewal, a birthday,
 * a licensing deadline ninety days out.
 *
 * Two kinds, and birthday is separate rather than a flag on the other because
 * the matching rule genuinely differs: a birthday ignores the year. The
 * library already paid for that distinction (WFB-GOT-004 — a date reminder
 * does not see a date of birth), and collapsing them is how that bug returns.
 *
 * What this cannot do is fire on something changing. A stage moving, an exam
 * result being entered — those need a surface that notices, and there is none
 * yet. Saying so here is cheaper than a plan that promises one.
 */
export const triggerCreate = defineAction({
  id: 'trigger.create',
  description:
    'Start a follow-up automatically. Either when a date on the contact record comes round ' +
    '(a renewal, a deadline, a birthday), or when a lead is moved into a pipeline stage — ' +
    'marked a no-show, moved to thinking it over, won. Needs the sequence to exist.',
  requires: ['sequence.create', 'pipeline.create'],
  input: z.object({
    name: z.string().min(1).max(80),
    /**
     * What starts it.
     *
     * `stage_change` is the one most of the proven patterns run on: something
     * happened to this lead and a follow-up should begin because of it.
     * `birthday` is its own kind rather than a dated field with a flag,
     * because it ignores the year and collapsing the two is how that bug
     * comes back.
     */
    kind: z.enum([
      'date_field',
      'birthday',
      'stage_change',
      /**
       * Two kinds that ask the calendar rather than the contact.
       *
       * A yearly send lands on a fixed date — the holiday text, the annual
       * review nudge. A weekly one lands on a weekday — the training night
       * reminder. Neither reads anything off a contact record, which is why
       * they take a segment: without one they go to everybody, including the
       * downline.
       */
      'recurring_yearly',
      'recurring_weekly',
    ]),
    /** The contact field holding the date. Date kinds only. */
    sourceField: z
      .string()
      .regex(/^[a-z][a-z0-9_]{1,38}$/, 'must be a lower_snake_case field key')
      .optional(),
    /**
     * The stage whose arrival starts it. `stage_change` only.
     *
     * Named exactly as the pipeline names it. A stage that does not exist is
     * a trigger that can never fire, so this is checked against the pipeline
     * at build time rather than discovered by nothing happening.
     */
    onStage: z.string().min(1).max(40).optional(),
    /**
     * Negative fires before the date, positive after, zero on the day.
     *
     * Bounded at a year either way. A reminder two years out is not a
     * reminder, and the bound catches a sign error that would otherwise be
     * discovered by nothing happening.
     */
    offsetDays: z.number().int().min(-365).max(365).default(0),
    /** The month it lands on, 1–12. `recurring_yearly` only. */
    onMonth: z.number().int().min(1).max(12).optional(),
    /** The day of that month. `recurring_yearly` only. */
    onDay: z.number().int().min(1).max(31).optional(),
    /** The weekday it lands on, 0 = Sunday. `recurring_weekly` only. */
    onWeekday: z.number().int().min(0).max(6).optional(),
    /**
     * Who it goes to, by the name a `segment.create` step gave it.
     *
     * Recurring kinds only, and left off deliberately means everybody. The
     * build is expected to say — a holiday text to "everybody" in a business
     * that recruits is a holiday text to your own agents.
     */
    segmentName: z.string().min(1).max(60).optional(),
    /** Which sequence starts. Named, because ids are assigned at build time. */
    sequenceName: z.string().min(1).max(80),
    timezone: z.string().min(3).max(64).default('America/New_York'),
  }),
  preview: ({ name, kind, sourceField, onStage, offsetDays, sequenceName, onMonth, onDay, onWeekday, segmentName }) => {
    const field = (sourceField ?? 'date').replace(/_/g, ' ');
    const months = ['January','February','March','April','May','June','July','August','September','October','November','December'];
    const days = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
    const when =
      kind === 'recurring_yearly'
        ? `every ${months[(onMonth ?? 1) - 1]} ${onDay}`
        : kind === 'recurring_weekly'
          ? `every ${days[onWeekday ?? 0]}`
          : kind === 'stage_change'
            ? `whenever you move someone to "${onStage}"`
            : offsetDays === 0
              ? kind === 'birthday'
                ? 'on their birthday'
                : `on the day their ${field} falls`
              : offsetDays < 0
                ? `${Math.abs(offsetDays)} days before their ${field}`
                : `${offsetDays} days after their ${field}`;
    // Who it reaches only needs saying for the kinds that could reach
    // everybody. A dated trigger is already about one person.
    const who =
      kind === 'recurring_yearly' || kind === 'recurring_weekly'
        ? segmentName
          ? ` for everyone in "${segmentName}"`
          : ' for every contact you have'
        : '';
    return `Start "${sequenceName}" automatically ${when}${who} — the "${name}" trigger.`;
  },
  async apply(ctx, input): Promise<Effect[]> {
    // Sequences are named in the plan and given ids at build time, so this
    // resolves by name. A trigger pointing at nothing would be a row that
    // silently never fires, which is the failure this whole catalog exists to
    // avoid — so it is an error the owner sees instead.
    // The active one: a workflow built again retires the one it replaces,
    // and both keep the name.
    const named = await ctx.db.selectMany<{ id: string; created_at?: string }>('sequences', {
      name: input.sequenceName,
      active: true,
    });
    const sequence = [...named].sort((a, b) => String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))[0];
    if (!sequence) {
      throw new Error(
        `The "${input.name}" trigger is meant to start "${input.sequenceName}", but no ` +
          'sequence by that name was built. Add it to this plan, or point the trigger at one ' +
          'of the sequences it does create.',
      );
    }

    const recurring = input.kind === 'recurring_yearly' || input.kind === 'recurring_weekly';

    /**
     * Every kind needs its own input, and a missing one is a trigger that can
     * never fire. Refused here rather than written and left silent.
     */
    if (input.kind === 'stage_change') {
      if (!input.onStage) {
        throw new Error(
          `The "${input.name}" trigger starts on a stage change but no stage was named. ` +
            'Say which stage a lead has to arrive at.',
        );
      }

      // A stage that does not exist would be a trigger nothing ever matches.
      // Checked against what was actually built, not against what was meant.
      const stages = await ctx.db.selectMany<{ name: string }>('stages', {});
      if (!stages.some((s) => s.name === input.onStage)) {
        throw new Error(
          `The "${input.name}" trigger watches for "${input.onStage}", which is not a stage ` +
            `on any pipeline this build created. The stages are: ` +
            `${stages.map((s) => s.name).join(', ') || '(none — build a pipeline first)'}.`,
        );
      }
    } else if (input.kind === 'recurring_yearly') {
      if (input.onMonth === undefined || input.onDay === undefined) {
        throw new Error(
          `The "${input.name}" trigger comes round every year but no date was given. ` +
            'Say which month and day it lands on.',
        );
      }

      /**
       * A date that does not exist never arrives.
       *
       * 31 April and 30 February both pass the column checks — one is a month
       * range, the other a day range, and neither knows about the other. A
       * trigger set for 31 April would simply never fire, and the owner would
       * find out a year later. 29 February is allowed: it is a real date, and
       * in the three years between leap years the send does not land, which is
       * what picking that date means.
       */
      const daysInMonth = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][input.onMonth - 1];
      if (input.onDay > daysInMonth) {
        throw new Error(
          `The "${input.name}" trigger is set for ${input.onMonth}/${input.onDay}, which is not ` +
            'a date on the calendar, so it would never fire.',
        );
      }
    } else if (input.kind === 'recurring_weekly') {
      if (input.onWeekday === undefined) {
        throw new Error(
          `The "${input.name}" trigger comes round every week but no day was given. ` +
            'Say which day of the week it lands on (0 is Sunday).',
        );
      }
    } else if (!input.sourceField) {
      throw new Error(
        `The "${input.name}" trigger fires on a date but no field was named. Say which ` +
          'field on the contact record holds it.',
      );
    }

    /**
     * A segment on a dated trigger would do nothing.
     *
     * The dated kinds ask the database which contacts have a date coming up,
     * and that query knows nothing about segments — so an audience named here
     * would be accepted, stored, and ignored. Refusing is the difference
     * between a build that cannot express something and a build that lies
     * about what it did.
     */
    let segmentId: string | null = null;
    if (input.segmentName) {
      if (!recurring) {
        throw new Error(
          `The "${input.name}" trigger names the group "${input.segmentName}", but a trigger ` +
            'that fires off a date on the contact record is already about one person. Groups ' +
            'are for the sends that come round on a calendar.',
        );
      }

      // Named, because ids are assigned at build time — the same reasoning as
      // the sequence above. A group that was never built is an audience of
      // nobody, and a holiday send to nobody looks like the product is broken.
      const segment = await ctx.db.selectOne<{ id: string }>('segments', {
        name: input.segmentName,
      });
      if (!segment) {
        const all = await ctx.db.selectMany<{ name: string }>('segments', {});
        throw new Error(
          `The "${input.name}" trigger sends to "${input.segmentName}", but no group by that ` +
            `name was built. The groups are: ${all.map((s) => s.name).join(', ') || '(none)'}.`,
        );
      }
      segmentId = segment.id;
    }

    const row = await ctx.db.insert('triggers', {
      name: input.name,
      kind: input.kind,
      source_field: input.sourceField ?? null,
      on_stage: input.onStage ?? null,
      on_month: input.onMonth ?? null,
      on_day: input.onDay ?? null,
      on_weekday: input.onWeekday ?? null,
      segment_id: segmentId,
      offset_days: input.offsetDays,
      sequence_id: sequence.id,
      timezone: input.timezone,
      active: true,
    });
    return [{ entity: 'triggers', entityId: row.id }];
  },
});

/**
 * A named audience.
 *
 * The reason this exists is the holiday text. A recurring send with nobody
 * named goes to every contact, and for a business that recruits, every contact
 * includes the downline — so the owner's Christmas message to their clients
 * also lands on the twenty agents underneath them. The build library says this
 * outright in two separate patterns.
 *
 * A segment is stored as a filter rather than a list of people, because a list
 * is right once. Somebody who becomes a client in November has to be in the
 * December send without anyone remembering to add them.
 */
export const segmentCreate = defineAction({
  id: 'segment.create',
  description:
    'Save a named group of contacts — "clients but not our own agents", "everyone who came ' +
    'in through the website" — so a recurring send can be aimed at them instead of at the ' +
    'whole list.',
  // The filters name stages and custom fields, so both must be built first.
  requires: ['pipeline.create', 'field.define'],
  input: z.object({
    name: z.string().min(1).max(60),
    /** Currently at this pipeline stage, named exactly as the pipeline names it. */
    stage: z.string().min(1).max(40).optional(),
    /** contacts.source starts with this. "form:" catches every hosted form. */
    source: z.string().min(1).max(60).optional(),
    /** A field this build defined, equal to a value. */
    custom: z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9_]{1,38}$/, 'must be a lower_snake_case field key'),
        equals: z.string().min(1).max(60),
      })
      .optional(),
    /** The same, inverted — which is how "not our own agents" is said. */
    notCustom: z
      .object({
        key: z.string().regex(/^[a-z][a-z0-9_]{1,38}$/, 'must be a lower_snake_case field key'),
        equals: z.string().min(1).max(60),
      })
      .optional(),
  }),
  preview: ({ name, stage, source, custom, notCustom }) => {
    const parts: string[] = [];
    if (stage) parts.push(`are at "${stage}"`);
    if (source) parts.push(`came from ${source}`);
    if (custom) parts.push(`have ${custom.key.replace(/_/g, ' ')} = ${custom.equals}`);
    if (notCustom) parts.push(`do NOT have ${notCustom.key.replace(/_/g, ' ')} = ${notCustom.equals}`);
    return `Save a group called "${name}": contacts who ${parts.join(' and ')}.`;
  },
  async apply(ctx, input): Promise<Effect[]> {
    const filters: Record<string, unknown> = {};
    if (input.stage) filters.stage = input.stage;
    if (input.source) filters.source = input.source;
    if (input.custom) filters.custom = input.custom;
    if (input.notCustom) filters.notCustom = input.notCustom;

    /**
     * A segment with no filters is every contact, which is the one thing a
     * segment is for avoiding. If a send really is for everybody, the trigger
     * names no segment at all — that path already exists and says so.
     */
    if (!Object.keys(filters).length) {
      throw new Error(
        `The "${input.name}" group says nothing about who is in it, so it would select every ` +
          'contact. Give it at least one filter, or leave the segment off the trigger if the ' +
          'send really is for the whole list.',
      );
    }

    // A stage that does not exist selects nobody, and an empty audience on a
    // holiday morning looks exactly like the product being broken. Checked
    // against what was built, the same way a stage trigger is.
    if (input.stage) {
      const stages = await ctx.db.selectMany<{ name: string }>('stages', {});
      if (!stages.some((s) => s.name === input.stage)) {
        throw new Error(
          `The "${input.name}" group is defined by the "${input.stage}" stage, which is not ` +
            `on any pipeline this build created. The stages are: ` +
            `${stages.map((s) => s.name).join(', ') || '(none — build a pipeline first)'}.`,
        );
      }
    }

    // Same for a custom field. A filter on a field nobody ever fills in
    // matches nothing, forever, quietly.
    const keys = [input.custom?.key, input.notCustom?.key].filter(Boolean) as string[];
    if (keys.length) {
      const fields = await ctx.db.selectMany<{ key: string }>('custom_fields', {});
      const known = new Set(fields.map((f) => f.key));
      const unknown = keys.filter((k) => !known.has(k));
      if (unknown.length) {
        throw new Error(
          `The "${input.name}" group filters on ${unknown.join(' and ')}, which no field on the ` +
            `contact record holds. The fields are: ${[...known].join(', ') || '(none defined)'}.`,
        );
      }
    }

    /**
     * Unique on (org_id, name), and the two cases are genuinely different.
     *
     * The same definition again is the same group: a re-run, and doing nothing
     * is right. A DIFFERENT definition under a name already in use is not
     * idempotent at all — it would change who an existing recurring send goes
     * to, silently, and the owner would find out when the wrong people got a
     * text. That one is refused out loud.
     *
     * Neither path returns an effect, because rollback deletes effects and a
     * segment this run did not create is an audience somebody is already
     * sending to.
     */
    const existing = await ctx.db.selectOne<{ id: string; filters: Record<string, unknown> | null }>(
      'segments',
      { name: input.name },
    );
    if (existing) {
      const same = JSON.stringify(existing.filters ?? {}) === JSON.stringify(filters);
      if (same) return [];
      throw new Error(
        `A group called "${input.name}" already exists and means something different. ` +
          'Give this one another name — changing the old one would quietly redirect whatever ' +
          'is already sending to it.',
      );
    }

    const row = await ctx.db.insert('segments', { name: input.name, filters });
    return [{ entity: 'segments', entityId: row.id }];
  },
});

/**
 * Carrier registration.
 *
 * The step that makes everything else able to leave the building. Until a
 * brand and a campaign are registered, `sendSms` refuses every message —
 * correctly — and a client has a CRM that provisions follow-up it can never
 * deliver.
 *
 * Note how little this action takes as input. The legal details are not
 * arguments: they are read from the org, where code put them verbatim from the
 * approved Diagnosis. A registrar matches a legal name against tax records
 * character for character, so the model is kept out of that path entirely.
 * What the Builder does supply is the two fields that are genuinely a
 * judgement — what this messaging programme is, and how someone comes to be on
 * the list — and a reviewer reads both.
 *
 * The sample messages are not supplied either. They are lifted from the
 * sequences that were actually built, because a reviewer compares them against
 * real traffic and samples written for the registrar read like samples written
 * for the registrar.
 *
 * Nothing here talks to a carrier. It produces a submission; `submitRegistration`
 * in packages/messaging is the only thing allowed to send it, for the same
 * reason sendSms is the only thing allowed to send a message.
 */
export const a2pRegister = defineAction({
  id: 'a2p.register',
  description:
    'Register the business with the carriers (A2P 10DLC) so text messages can actually be ' +
    'delivered. Required for any client who will send SMS. Reads the legal details from the ' +
    'approved diagnosis — do not pass them.',
  // Consent first: the campaign submission carries the URLs of the published
  // Privacy Policy and Terms, and a reviewer opens both.
  requires: ['consent.enable', 'sequence.create'],
  input: z.object({
    /**
     * Which programme this is.
     *
     * `mixed` is the honest answer for most of these clients — a follow-up
     * sequence to a lead who asked to be contacted is not purely one or the
     * other — and claiming `customer_care` for what is really marketing is a
     * rejection when a reviewer reads the samples.
     */
    useCase: A2PUseCase.default('mixed'),
    /** What the programme is, in plain terms. A reviewer reads this. */
    description: z.string().min(40).max(1024),
    /** How someone comes to be on the list. The most scrutinised field there is. */
    optInDescription: z.string().min(40).max(1024),
  }),
  preview: ({ useCase }) =>
    `Register your business with the carriers so your texts can be delivered — a ${useCase.replace('_', ' ')} campaign. ` +
    'Review usually takes one to three weeks, and nothing can send until it clears.',
  async apply(ctx, input): Promise<Effect[]> {
    const org = await ctx.db.selectOne<OrgRegistrationRow>('orgs', { id: ctx.orgId });

    // Real messages from the sequences that were built, in the order they go
    // out. Capped at five because that is what a registrar takes, and a
    // reviewer reading five is reading the programme.
    const steps = await ctx.db.selectMany<{ body: string; position: number }>(
      'sequence_steps',
      { audience: 'contact' },
    );
    const sampleMessages = [...steps]
      .sort((a, b) => a.position - b.position)
      .map((s) => s.body)
      .slice(0, 5);

    // The consent form published by consent.enable. Its wording is what a
    // reviewer checks the policy pages against.
    const consent = await ctx.db.selectOne<{ slug: string; consent_text: string }>('forms', {
      slug: 'consent',
    });
    /**
     * Where the policy pages live.
     *
     * The capture form's slug, not the consent record's, and not a form found
     * by guessing at the name the Builder chose — a name is the model's to
     * pick, so matching on one would be a URL that silently moved whenever the
     * wording did.
     *
     * The honest limitation, because a wrong URL here is the expensive kind of
     * wrong: the public pages are served today from session state keyed by a
     * value of its own, so this path is the intended shape rather than a
     * verified address. `registrationGaps` refuses anything that is not
     * publicly reachable, which catches the localhost case — but a submission
     * should not go out until someone has opened both links.
     */
    const publicBase = (process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
    const forms = await ctx.db.selectMany<{ slug: string; name: string }>('forms', {});
    const capture = forms.find((f) => f.slug !== 'consent');
    const key = capture?.slug ?? '';
    const privacyUrl = publicBase && key ? `${publicBase}/f/${key}/privacy` : '';
    const termsUrl = publicBase && key ? `${publicBase}/f/${key}/terms` : '';

    /**
     * Every reason this would be refused, found before it is sent.
     *
     * This is the whole value of the action. Carrier review is one to three
     * weeks, so a submission that goes out missing a website comes back three
     * weeks later, and the client has lost three weeks to something that was
     * knowable on day one. Refusing here costs a conversation.
     */
    const gaps = registrationGaps({
      legalName: org?.legal_name,
      entityType: org?.entity_type,
      ein: org?.ein,
      addressLine1: org?.address_line1,
      city: org?.city,
      state: org?.state,
      postalCode: org?.postal_code,
      website: org?.website,
      contactName: org?.contact_name,
      email: org?.contact_email,
      phone: org?.contact_phone,
      consentText: consent?.consent_text,
      privacyUrl,
      termsUrl,
      sampleMessages,
    });

    /**
     * One live attempt per org. A later build finds it and leaves it — or, if
     * it was waiting on something, brings it up to date.
     */
    for (const status of ['draft', 'submitted', 'pending', 'approved']) {
      if (await ctx.db.selectOne<{ id: string }>('a2p_registrations', { status })) return [];
    }
    const waiting = await ctx.db.selectOne<{ id: string }>('a2p_registrations', { status: 'blocked' });

    /**
     * Something is missing: record what, and let the rest of the build stand.
     *
     * This used to throw, and the executor rolled back everything with it — an
     * owner with no website got no pipeline, no form and no follow-up. Seen in
     * production. Texts cannot go out until a registration clears whatever
     * happens (the send gate checks), so refusing the CRM protected nothing.
     * A 'blocked' row is never submitted.
     */
    const blockedOn = gaps.length
      ? [
          ...gaps.filter((g) => g.blocks === 'owner').map((g) => g.says),
          ...gaps.filter((g) => g.blocks === 'build').map((g) => g.says),
        ].join('\n')
      : null;

    const fields = {
      status: blockedOn ? 'blocked' : 'draft',
      blocked_on: blockedOn,
      use_case: input.useCase,
      description: input.description,
      opt_in_description: input.optInDescription,
      sample_messages: sampleMessages,
      privacy_url: privacyUrl,
      terms_url: termsUrl,
      // Kept whole. Three weeks later, "what did they object to" is a question
      // only the exact submission can answer.
      payload: {
        brand: {
          legalName: org?.legal_name ?? null,
          entityType: org?.entity_type ?? null,
          ein: org?.ein ?? null,
          addressLine1: org?.address_line1 ?? null,
          addressLine2: org?.address_line2 ?? null,
          city: org?.city ?? null,
          state: org?.state ?? null,
          postalCode: org?.postal_code ?? null,
          website: org?.website ?? null,
          contactName: org?.contact_name ?? null,
          email: org?.contact_email ?? null,
          phone: org?.contact_phone ?? null,
        },
        campaign: {
          useCase: input.useCase,
          description: input.description,
          optInDescription: input.optInDescription,
          sampleMessages,
          privacyUrl,
          termsUrl,
        },
      },
    };

    if (waiting) {
      // Updated in place, and not returned as an effect: this build did not
      // create it, so a later failure must not delete it.
      await ctx.db.update('a2p_registrations', waiting.id, fields);
      return [];
    }
    const row = await ctx.db.insert('a2p_registrations', fields);
    return [{ entity: 'a2p_registrations', entityId: row.id }];
  },
});

/**
 * Appointment reminders.
 *
 * The one pattern in the build library that nothing else here could express.
 * Every other follow-up runs forwards from an enrolment — so many hours after
 * a lead arrived. A reminder runs backwards from a booked time: two hours
 * before, the day before. The library is specific that they count from the
 * real booked time, and a sequence cannot say that.
 *
 * So the offsets are negative minutes, and the schedule is stored once per
 * business. Each appointment lays out its own reminder rows from it when it is
 * booked, which is what lets a reschedule move the ones that have not gone and
 * leave the ones that have.
 */
export const appointmentEnable = defineAction({
  id: 'appointment.enable',
  description:
    'Set up appointment reminders: what goes out and how long before the meeting. Use when ' +
    'the owner books appointments. Offsets are negative minutes — -1440 is the day before, ' +
    '-120 is two hours before.',
  requires: ['consent.enable'],
  input: z.object({
    reminders: z
      .array(
        z.object({
          /**
           * Negative is before the meeting, which is nearly all of them.
           *
           * Bounded at a week either side. A reminder eight days out is not a
           * reminder, and the bound catches a sign error — +120 instead of
           * -120 — that would otherwise be discovered by a message arriving
           * two hours after somebody's meeting.
           */
          offsetMinutes: z.number().int().min(-10_080).max(10_080),
          /**
           * The wording. `{when}` becomes the full date and time in the
           * CONTACT's timezone, `{time}` just the time, `{first_name}` their
           * name, `{location}` the link or address.
           */
          body: z.string().min(1).max(1200),
        }),
      )
      .min(1)
      .max(6),
  }),
  preview: ({ reminders }) => {
    const describe = (m: number) => {
      const mins = Math.abs(m);
      const unit = mins >= 1440 ? `${Math.round(mins / 1440)} day` : mins >= 60 ? `${Math.round(mins / 60)} hour` : `${mins} minute`;
      const plural = unit.startsWith('1 ') ? unit : `${unit}s`;
      return m === 0 ? 'at the time' : m < 0 ? `${plural} before` : `${plural} after`;
    };
    return (
      `Remind people about their appointments ${reminders.map((r) => describe(r.offsetMinutes)).join(', ')}` +
      ', in their own timezone.'
    );
  },
  async apply(ctx, input): Promise<Effect[]> {
    /**
     * Written onto the org rather than as rows of its own.
     *
     * One schedule per business, so a table would be a table pretending to be
     * a column. It also means a rebuild replaces the schedule rather than
     * accumulating a second copy of it — and because appointments materialise
     * their own reminders at booking time, changing this affects the next
     * meeting booked and not the ones already arranged. That is the right way
     * round: somebody who has already been told when their reminder is coming
     * should not have it moved by a build they never saw.
     */
    await ctx.db.update('orgs', ctx.orgId, {
      appointment_reminders: input.reminders.map((r) => ({
        offsetMinutes: r.offsetMinutes,
        body: r.body,
      })),
    });

    // No effect row: this updates a column on a row that already exists and
    // was not created here. Rollback deletes effects, and deleting the org
    // would be a considerably worse outcome than a stale reminder schedule.
    return [];
  },
});

export const ALL_ACTIONS = [
  consentEnable,
  notifyEnable,
  a2pRegister,
  appointmentEnable,
  triggerCreate,
  pipelineCreate,
  fieldDefine,
  segmentCreate,
  formCreate,
  sequenceCreate,
  teamEnable,
  dashboardCreate,
];
