import { withOrg, type OrgDb } from '@monabright/db';
import {
  looksLikeEmail,
  optedOutContacts,
  personOnFile,
  resolveSegment,
  startSequence,
  toE164,
  zoneFor,
  type SegmentFilters,
} from '@monabright/messaging';
import {
  ALERT_CONSENT_TEXT,
  ALERT_PRIVACY_URL,
  ALERT_TERMS_URL,
  computeSignals,
} from '@monabright/shared';
import type { Board, ConsentRecord, ContactField, Lead } from './sessions.js';

/**
 * The CRM, reading and writing the database the build wrote to.
 *
 * This closes a gap that made the whole product a demonstration of itself.
 * `applyPlan` genuinely created pipelines, stages and sequences in Postgres —
 * that part was real and is tested against the live database. But nothing ever
 * read any of it back. The board an owner looked at after their build was
 * assembled from the *plan's arguments* and held in session memory, seeded
 * with two invented leads, and every lead they added afterwards went into an
 * in-memory array that died with the session.
 *
 * So a build produced rows nobody could see, under a screen that looked like
 * it worked. `opportunities` — the table that holds where a lead has got to —
 * had never had a single row written to it.
 *
 * Everything here is org-scoped through withOrg, so a read cannot reach
 * another tenant: the handle applies org_id before any of this code sees it.
 */

interface PipelineRow {
  id: string;
  name: string;
  created_at?: string;
}
interface StageRow {
  id: string;
  pipeline_id: string;
  name: string;
  position: number;
}
export interface ContactRow {
  id: string;
  first_name: string | null;
  last_name: string | null;
  email: string | null;
  phone: string | null;
  created_at: string;
  custom?: Record<string, unknown> | null;
}
interface OpportunityRow {
  id: string;
  contact_id: string;
  pipeline_id: string;
  stage_id: string;
  created_at: string;
}
interface ConsentRow {
  contact_id: string;
  channel: 'sms' | 'email';
  kind: 'marketing' | 'transactional';
  granted: boolean;
  source: string;
  text_shown: string;
  created_at: string;
}

/** The pipeline a lead belongs on: the first one the build created. */
export async function firstPipeline(
  db: OrgDb,
  /** Read alongside the stages, when the caller needs them too. */
  alsoOpportunities = false,
): Promise<{ pipeline: PipelineRow; stages: StageRow[]; opportunities: OpportunityRow[] } | null> {
  /**
   * The newest pipeline, not whichever the database returns first.
   *
   * An owner who builds a second time gets a new pipeline, and the board
   * showed the old one — seen in the Chrome run: a fresh build's
   * "new → contacted → follow-up" board appeared as last week's stages.
   */
  const pipelines = await db.selectMany<PipelineRow>('pipelines', {});
  const pipeline = [...pipelines].sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')))[0];
  if (!pipeline) return null;

  const [stageRows, opportunities] = await Promise.all([
    db.selectMany<StageRow>('stages', { pipeline_id: pipeline.id }),
    alsoOpportunities
      ? db.selectAll<OpportunityRow>('opportunities', { pipeline_id: pipeline.id })
      : Promise.resolve([]),
  ]);
  const stages = stageRows.sort((a, b) => a.position - b.position);
  return { pipeline, stages, opportunities };
}

export const displayName = (c: ContactRow) =>
  [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || c.phone || c.email || 'Unnamed';

/**
 * The board, from the database.
 *
 * Returns null when no pipeline exists — which means no build has run, and is
 * different from a build that produced an empty board. The caller says so.
 */
export async function boardFor(orgId: string): Promise<Board | null> {
  return withOrg(orgId, async (db) => {
    /**
     * Every read at once: the pipeline (then its stages and leads) alongside
     * the contacts, consents and fields, which do not depend on it. The
     * queries one after another were most of the time the board took.
     */
    const [found, contacts, consents, stopped, fieldRows, arrivals] = await Promise.all([
      firstPipeline(db, true),
      db.selectAll<ContactRow>('contacts', {}),
      db.selectAll<ConsentRow>('consents', {}),
      optedOutContacts(db),
      db.selectMany<{ key: string; label: string; kind: ContactField['kind']; options: string[] | null }>(
        'custom_fields',
        {},
      ),
      arrivalRows(db),
    ]);
    if (!found) return null;
    const { pipeline, stages, opportunities } = found;
    const byContact = new Map(contacts.map((c) => [c.id, c]));

    const stageName = new Map(stages.map((s) => [s.id, s.name]));

    // Consent travels with the lead, because the question an owner asks about
    // a row on this board is usually "may I text this person" — and the honest
    // answer is the wording they were shown, not a tick.
    const consentByContact = new Map<string, ConsentRecord[]>();
    for (const row of consents) {
      const list = consentByContact.get(row.contact_id) ?? [];
      list.push({
        channel: row.channel,
        kind: row.kind,
        granted: row.granted,
        source: row.source,
        textShown: row.text_shown,
        at: new Date(row.created_at).getTime(),
      });
      consentByContact.set(row.contact_id, list);
    }

    const leads: Lead[] = [];
    for (const o of opportunities) {
      const contact = byContact.get(o.contact_id);
      // An opportunity whose contact is gone is a broken row, not a lead.
      if (!contact) continue;

      const consentsFor = consentByContact.get(o.contact_id);
      leads.push({
        // The opportunity id, not the contact's: this is a lead's position on
        // the board, and moving it is an update to the opportunity.
        id: o.id,
        name: displayName(contact),
        contact: contact.phone ?? contact.email ?? '',
        stage: stageName.get(o.stage_id) ?? stages[0]?.name ?? 'New',
        // Nothing here is seeded. Every row is somebody who actually arrived.
        sample: false,
        createdAt: new Date(o.created_at).getTime(),
        // Always present for a real lead, empty when they agreed to nothing:
        // an absent list showed no chip at all, where the card should say
        // "Call only".
        consents: consentsFor ?? [],
        ...(stopped.has(o.contact_id) ? { optedOut: true } : {}),
      });
    }
    /**
     * People who are not on the sales pipeline: a recruit added so their
     * check-in starts, a client added for a birthday text. A workflow built on
     * a date field reaches them through that field, and putting them on the
     * pipeline would start the sales follow-up on them too.
     */
    const onBoard = new Set(opportunities.map((o) => o.contact_id));
    for (const c of contacts) {
      if (onBoard.has(c.id)) continue;
      leads.push({
        id: `contact:${c.id}`,
        name: displayName(c),
        contact: c.phone ?? c.email ?? '',
        stage: '',
        sample: false,
        createdAt: new Date(c.created_at ?? Date.now()).getTime(),
        consents: consentByContact.get(c.id) ?? [],
        ...(stopped.has(c.id) ? { optedOut: true } : {}),
        onPipeline: false,
        custom: (c.custom ?? {}) as Record<string, unknown>,
      });
    }
    leads.sort((a, b) => b.createdAt - a.createdAt);

    const fields = fieldRows.map((f) => ({ key: f.key, label: f.label, kind: f.kind, options: f.options ?? [] }));

    const arriving = stages[0] ? startedByArriving(stages[0].name, arrivals) : [];
    return {
      pipeline: pipeline.name,
      stages: stages.map((s) => s.name),
      leads,
      fields,
      starts: arriving.map((s) => s.name),
      paused: arriving.filter((s) => s.paused_at).map((s) => s.name),
    };
  });
}

export interface NewLead {
  name: string;
  /**
   * A phone or an email, however the owner typed it into one box.
   *
   * The board's own "add a lead" has a single field, so this is parsed. A
   * form has separate fields and should pass them below instead — guessing at
   * a value somebody already told us apart is how an email ends up in a phone
   * column.
   */
  contact?: string;
  firstName?: string;
  lastName?: string;
  phone?: string;
  email?: string;
  source?: string;
  consents?: ConsentRecord[];
  meta?: { ip?: string; userAgent?: string };
  /** Values for fields the build defined. Unknown keys and bad dates are dropped. */
  custom?: Record<string, unknown>;
  /** False puts them on file without starting the sales pipeline. */
  onPipeline?: boolean;
  /** When their follow-up's first message is due: at once unless said, and null starts none. */
  startAt?: Date | null;
}

/**
 * What is wrong with a phone or an email, said to whoever typed it.
 *
 * "aaa" was saved as a mobile number. Nothing said so, the lead looked fine on
 * the board, and their follow-up could never reach them.
 */
export function contactProblem(phone: string | null, email: string | null): string | null {
  if (phone && !toE164(phone)) {
    return 'That phone number does not look right. Use ten digits with the area code, like (214) 555-0101.';
  }
  if (email && !looksLikeEmail(email)) return 'That email address does not look right. It should be like name@example.com.';
  return null;
}

/**
 * Puts a person on the board.
 *
 * Two rows, not one: a `contact` is the person, an `opportunity` is their
 * position in a pipeline. Keeping them apart is what lets the same person
 * come back next year as a second opportunity without becoming a second
 * person — and it is why the phone number is unique per org while the
 * opportunity is not.
 */
export async function addLead(
  orgId: string,
  lead: NewLead,
): Promise<{ ok: true; lead: Lead } | { ok: false; error: string }> {
  const name = lead.name.trim();
  if (!name) return { ok: false, error: 'A lead needs a name.' };

  return withOrg(orgId, async (db) => {
    const found = await firstPipeline(db);
    if (!found) return { ok: false as const, error: 'Nothing is built yet.' };
    const { pipeline, stages } = found;

    const first = stages[0];
    if (!first) return { ok: false as const, error: 'That pipeline has no stages.' };

    // Explicit fields win. Only the single-box case is parsed.
    const [parsedFirst, ...rest] = name.split(/\s+/);
    const raw = (lead.contact ?? '').trim();
    const isEmail = raw.includes('@');

    const firstName = lead.firstName?.trim() || parsedFirst || name;
    const lastName = lead.lastName?.trim() || rest.join(' ') || null;
    const phone = lead.phone?.trim() || (!isEmail && raw ? raw : null) || null;
    const email = lead.email?.trim() || (isEmail ? raw : null) || null;
    const wrong = contactProblem(phone, email);
    if (wrong) return { ok: false as const, error: wrong };

    /**
     * Somebody already on file keeps their record.
     *
     * contacts is unique on (org_id, phone), so a returning lead would
     * otherwise fail the insert and take the request down. Reusing the contact
     * is also the right answer on its own terms: their consent history and
     * their STOP are attached to it, and a second row would silently lose both.
     */
    const existing = await personOnFile(db, { firstName, phone, email });
    const timezone = zoneFor(phone);
    const custom = await knownFields(db, lead.custom);

    const contactId =
      existing?.id ??
      (
        await db.insert('contacts', {
          first_name: firstName,
          last_name: lastName,
          phone,
          email,
          source: lead.source ?? 'manual',
          ...(timezone ? { timezone } : {}),
          ...(Object.keys(custom).length ? { custom } : {}),
        })
      ).id;
    if (existing) {
      // What they told us this time that was missing. An email left on the
      // form by somebody on file with only a number was thrown away, and their
      // email follow-up then stopped for want of an address.
      const learned = {
        ...(!existing.phone && phone ? { phone, ...(timezone ? { timezone } : {}) } : {}),
        ...(!existing.email && email ? { email } : {}),
        ...(!existing.last_name && lastName ? { last_name: lastName } : {}),
        ...(Object.keys(custom).length ? { custom: { ...(existing.custom ?? {}), ...custom } } : {}),
      };
      if (Object.keys(learned).length) await db.update('contacts', existing.id, learned);
    }

    const onPipeline = lead.onPipeline !== false;
    const opportunity = onPipeline
      ? await db.insert('opportunities', {
          contact_id: contactId,
          pipeline_id: pipeline.id,
          stage_id: first.id,
        })
      : { id: `contact:${contactId}` };

    // Consent is append-only and belongs to the person, not the opportunity.
    if (lead.consents?.length) {
      await db.insertMany(
        'consents',
        lead.consents.map((c) => ({
          contact_id: contactId,
          channel: c.channel,
          kind: c.kind,
          granted: c.granted,
          source: c.source,
          text_shown: c.textShown,
          ip: lead.meta?.ip ?? null,
          user_agent: lead.meta?.userAgent ?? null,
        })),
      );
    }

    if (onPipeline && lead.startAt !== null) await startNewLead(db, first.name, contactId, lead.startAt);

    return {
      ok: true as const,
      lead: {
        id: opportunity.id,
        name,
        contact: phone ?? email ?? raw,
        stage: onPipeline ? first.name : '',
        sample: false,
        createdAt: Date.now(),
        ...(lead.consents?.length ? { consents: lead.consents } : {}),
        ...(onPipeline ? {} : { onPipeline: false, custom }),
      } satisfies Lead,
    };
  });
}

/**
 * Moves a lead to another stage.
 *
 * Takes the stage by name because that is what the board shows and what the
 * owner clicked. Resolving it here rather than trusting an id from the browser
 * also means a stage from another pipeline cannot be set by hand.
 */
export async function moveLead(
  orgId: string,
  opportunityId: string,
  stageName: string,
): Promise<{ ok: boolean; error?: string; started?: string[] }> {
  return withOrg(orgId, async (db) => {
    const opportunity = await db.selectOne<OpportunityRow>('opportunities', { id: opportunityId });
    if (!opportunity) return { ok: false, error: 'That lead is not on the board.' };

    const stages = await db.selectMany<StageRow>('stages', {
      pipeline_id: opportunity.pipeline_id,
    });
    const target = stages.find((s) => s.name === stageName);
    if (!target) return { ok: false, error: `"${stageName}" is not a stage on this pipeline.` };

    /**
     * Already there? Then nothing happened, and nothing should follow.
     *
     * This is the guard that makes stage triggers safe without an idempotency
     * table. A move is an event; setting a lead to the stage they are already
     * in is not one, so a double-click or a retried request does not start a
     * second follow-up. Entering a stage again *later* — Contacted, No Show,
     * Contacted — is a real event and does fire, which is the behaviour the
     * build library specifically complains about not having (WFB-GOT-003: an
     * old tag left on means the workflow can never fire again).
     */
    if (opportunity.stage_id === target.id) return { ok: true, started: [] };

    await db.update('opportunities', opportunityId, { stage_id: target.id });

    // What moved, and when. The activity log is what makes a board answer
    // "how long has this been sitting here" later on.
    await db.insert('activities', {
      contact_id: opportunity.contact_id,
      kind: 'stage_change',
      body: `Moved to ${target.name}`,
      meta: { opportunity_id: opportunityId, stage: target.name },
    });

    const { started } = await fireStageTriggers(db, target.name, opportunity.contact_id);
    return { ok: true, started };
  });
}

/**
 * The downline roster the build created.
 *
 * `team.enable` has always written these rows and nothing ever read them, so a
 * team leader whose diagnosed problem was "contract levels and CE tracked by
 * memory" got a table in Postgres and no way to look at it.
 *
 * Sorted by who needs attention rather than by name: an overdue CE is somebody
 * who cannot write business today, and a roster that buries that under
 * alphabetical order is a list rather than an answer.
 */
export interface TeamMember {
  id: string;
  name: string;
  contractLevel: string | null;
  overridePoints: number | null;
  statesLicensed: string[];
  ceDueOn: string | null;
  /** Worked out from the due date each time it is read: see ceStatusOf. */
  ceStatus: 'current' | 'due_soon' | 'overdue' | 'unknown';
  chargebackExposureUsd: number;
  status: 'active' | 'inactive' | 'onboarding';
}

/**
 * Where someone's CE stands today, from the date it is due.
 *
 * The database stores the same answer, but only when a row is written: a
 * person added in October with CE due in January was still "current" in
 * February, which is the one month the roster exists to catch. Same sixty-day
 * window as `team_ce_status` in the database.
 */
export function ceStatusOf(dueOn: string | null, now = new Date()): TeamMember['ceStatus'] {
  if (!dueOn) return 'unknown';
  const due = Date.parse(`${dueOn.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(due)) return 'unknown';
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  if (due < today) return 'overdue';
  return due < today + 60 * 86_400_000 ? 'due_soon' : 'current';
}

const CE_ORDER = { overdue: 0, due_soon: 1, unknown: 2, current: 3 } as const;

export async function teamFor(orgId: string): Promise<TeamMember[] | null> {
  return withOrg(orgId, async (db) => {
    const rows = await db.selectMany<{
      id: string;
      name: string;
      contract_level: string | null;
      override_points: number | null;
      states_licensed: string[] | null;
      ce_due_on: string | null;
      chargeback_exposure_usd: number | string | null;
      status: TeamMember['status'];
    }>('team_members', {});

    // Null, not empty: nothing built means no roster, which is different from
    // a roster with nobody on it yet.
    //
    // A build with team.enable and nobody named yet writes no rows, so the
    // roster is known to exist from the applied plan. Seen on a team leader's
    // build: "Set up team tracking" on the plan, then "Team tracking is not
    // set up" on the Team screen, with no way to add the first person.
    if (!rows.length) {
      const plans = await db.selectMany<{ actions: { actionId?: string }[] | null }>('build_plans', {
        status: 'applied',
      });
      const enabled = plans.some((p) => (p.actions ?? []).some((a) => a?.actionId === 'team.enable'));
      if (!enabled) return null;
    }

    return rows
      .map((r) => ({
        id: r.id,
        name: r.name,
        contractLevel: r.contract_level,
        overridePoints: r.override_points === null ? null : Number(r.override_points),
        statesLicensed: r.states_licensed ?? [],
        ceDueOn: r.ce_due_on,
        ceStatus: ceStatusOf(r.ce_due_on),
        chargebackExposureUsd: Number(r.chargeback_exposure_usd ?? 0),
        status: r.status,
      }))
      .sort(
        (a, b) =>
          CE_ORDER[a.ceStatus] - CE_ORDER[b.ceStatus] ||
          b.chargebackExposureUsd - a.chargebackExposureUsd ||
          a.name.localeCompare(b.name),
      );
  });
}

/**
 * The dashboard the build created, with its numbers worked out.
 *
 * The arithmetic is not done here and is not done by a model: `computeSignals`
 * in @monabright/shared does it and is unit tested. This reads the saved
 * question — which signals, against which targets — and hands it the snapshots.
 *
 * A dashboard with no snapshots yet is not an error. It is a dashboard on its
 * first day, and saying "nothing recorded yet" is more honest than an empty
 * chart that looks like zero.
 */
export interface DashboardView {
  name: string;
  source: 'manual';
  metrics: string[];
  signals: ReturnType<typeof computeSignals>;
  targets: { key: string; label: string; target: number; deadline: string | null }[];
  snapshotCount: number;
  /**
   * The last dozen readings, oldest first, for the small trend lines on the
   * overview. The readings as they were typed — no smoothing, no gaps filled.
   */
  readings: { takenAt: string; metrics: Record<string, number> }[];
}

/** The agent's own text alerts: where they go and whether they agreed. */
export interface AlertSettings {
  phone: string;
  enabled: boolean;
  consented: boolean;
  quietHours: boolean;
  optedOut: boolean;
  /** What the box says, and where the policies are: one place for both. */
  consentText: string;
  termsUrl: string;
  privacyUrl: string;
}

export async function alertSettingsFor(orgId: string): Promise<AlertSettings> {
  return withOrg(orgId, async (db) => {
    const row = await db.selectOne<{
      phone: string;
      enabled: boolean;
      quiet_hours: boolean;
      opted_out_at: string | null;
      consent_at: string | null;
    }>('notification_settings', { org_id: orgId });
    return {
      phone: row?.phone ?? '',
      enabled: Boolean(row?.enabled),
      consented: Boolean(row?.consent_at),
      quietHours: row?.quiet_hours ?? true,
      optedOut: Boolean(row?.opted_out_at),
      consentText: ALERT_CONSENT_TEXT,
      termsUrl: ALERT_TERMS_URL,
      privacyUrl: ALERT_PRIVACY_URL,
    };
  });
}

/**
 * Turning text alerts on or off, from the agent's own screen.
 *
 * On needs the box ticked: the consent and its exact wording are recorded.
 * Ticking it again after a STOP is the agent opting back in themselves, so
 * the opt-out is cleared then and only then. Off keeps the consent on record
 * and just stops the alerts.
 */
export async function saveAlertSettings(
  orgId: string,
  input: { phone?: unknown; consent?: unknown; quietHours?: unknown },
): Promise<{ ok: true; settings: AlertSettings } | { ok: false; error: string }> {
  const consent = input.consent === true;
  const phone = String(input.phone ?? '').trim();
  if (consent && phone.replace(/\D/g, '').length < 10) {
    return { ok: false, error: 'Enter the mobile number the alerts should go to.' };
  }
  await withOrg(orgId, async (db) => {
    const row = await db.selectOne<{ id: string }>('notification_settings', { org_id: orgId });
    const now = new Date().toISOString();
    const patch: Record<string, unknown> = consent
      ? {
          phone,
          enabled: true,
          consent_at: now,
          consent_text: ALERT_CONSENT_TEXT,
          opted_out_at: null,
          quiet_hours: input.quietHours !== false,
          updated_at: now,
        }
      : { enabled: false, updated_at: now };
    if (row) await db.update('notification_settings', row.id, patch);
    else if (consent) await db.insert('notification_settings', patch);
  });
  return { ok: true, settings: await alertSettingsFor(orgId) };
}

export async function dashboardFor(orgId: string): Promise<DashboardView | null> {
  return withOrg(orgId, async (db) => {
    // The newest, as with pipelines: after a second build the old dashboard
    // was as likely to be shown as the new one.
    // The three reads at once; one after another they were three round trips.
    const [dashboards, targetRows, snapshots] = await Promise.all([
      db.selectMany<{
        name: string;
        source: 'manual';
        metrics: string[] | null;
        created_at?: string;
      }>('dashboards', {}),
      db.selectMany<{
        key: string;
        label: string;
        target: number | string;
        deadline: string | null;
      }>('targets', {}),
      db.selectMany<{ metrics: Record<string, number>; taken_at: string }>('snapshots', {}),
    ]);
    const dashboard = [...dashboards].sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')))[0];
    if (!dashboard) return null;

    const targets = targetRows.map((t) => ({
      key: t.key,
      label: t.label,
      target: Number(t.target),
      deadline: t.deadline,
    }));

    return {
      name: dashboard.name,
      source: dashboard.source,
      metrics: dashboard.metrics ?? [],
      signals: computeSignals(
        snapshots.map((s) => ({ metrics: s.metrics, takenAt: new Date(s.taken_at) })) as never,
        // The pace check does date arithmetic on the deadline, so it gets a
        // Date. Passing the column's string broke the whole dashboard
        // ("t.deadline.getTime is not a function") for any target with a
        // deadline once there were two readings to measure pace from.
        targets.map((t) => ({ ...t, deadline: t.deadline ? new Date(`${t.deadline}T00:00:00Z`) : undefined })) as never,
      ),
      targets,
      snapshotCount: snapshots.length,
      readings: [...snapshots]
        .sort((x, y) => String(x.taken_at).localeCompare(String(y.taken_at)))
        .slice(-12)
        .map((s) => ({ takenAt: s.taken_at, metrics: s.metrics })),
    };
  });
}

interface StageTriggerRow {
  id: string;
  name: string;
  sequence_id: string;
}

/**
 * Starts whatever this stage is supposed to start.
 *
 * Fired inline rather than by a sweep, because unlike a date this event has a
 * moment: the lead moved, now. A sweep would mean a lead marked as a no-show
 * at 09:00 getting their recovery message whenever the next tick came round,
 * and the whole value of that pattern is that it arrives while the missed
 * appointment is still fresh.
 *
 * It never throws into the caller. A trigger that cannot start is worth
 * recording and worth not turning into a failed drag-and-drop on somebody's
 * board — the move itself is already committed and is the thing the owner
 * asked for.
 */
async function fireStageTriggers(
  db: OrgDb,
  stageName: string,
  contactId: string,
  /** When the first message is due. */
  at?: Date,
): Promise<{ fired: number; started: string[] }> {
  let fired = 0;
  const started: string[] = [];
  try {
    const triggers = await db.selectMany<StageTriggerRow>('triggers', {
      kind: 'stage_change',
      on_stage: stageName,
      active: true,
    });

    for (const trigger of triggers) {
      try {
        await db.insert('trigger_fires', {
          trigger_id: trigger.id,
          contact_id: contactId,
          // The stage is the occurrence. Re-entering it later is a different
          // event and the unique index must not stand in the way, so the
          // timestamp is part of what makes this row distinct.
          occurrence: `${stageName}:${Date.now()}`,
        });
        const outcome = await startSequence(db, trigger.sequence_id, contactId, at);
        fired += 1;
        // Somebody already in it is left where they are, which starts nothing.
        if (outcome === 'enrolled') {
          const sequence = await db.selectOne<{ name: string }>('sequences', { id: trigger.sequence_id });
          started.push(sequence?.name ?? trigger.name);
        }
      } catch (err) {
        await db.insert('activities', {
          contact_id: contactId,
          kind: 'trigger_failed',
          body: `"${trigger.name}" did not start`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
  } catch (err) {
    // Reading the triggers failed. The move still happened.
    await db.insert('activities', {
      contact_id: contactId,
      kind: 'trigger_failed',
      body: 'Could not check what this stage should start',
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  return { fired, started };
}

/**
 * What a new lead starts, by arriving.
 *
 * Arriving is entering the first stage, so that stage's triggers fire. They
 * did not before: triggers ran only on a move, and a new lead is placed rather
 * than moved — so "start the follow-up when someone lands in New Lead" never
 * fired for anybody, and a lead typed in by hand started nothing at all.
 *
 * When no first-stage trigger exists, the sequences nothing else starts are
 * the new-lead follow-up — an SMS and an email for the same new lead is an
 * ordinary request. A sequence with a trigger of its own (a birthday, a
 * no-show) is never started this way. This replaces
 * the form's old rule — "the first active sequence" — which with several
 * sequences could put a brand-new enquiry into a birthday message.
 */
async function startNewLead(db: OrgDb, firstStage: string, contactId: string, at?: Date): Promise<string[]> {
  const { fired, started } = await fireStageTriggers(db, firstStage, contactId, at);
  if (fired) return started;

  const starting = startedByArriving(firstStage, await arrivalRows(db));
  for (const s of starting) await startSequence(db, s.id, contactId, at);
  return starting.map((s) => s.name);
}

export interface ArrivalRows {
  sequences: { id: string; name: string; paused_at?: string | null }[];
  triggers: { sequence_id: string; kind?: string; on_stage?: string | null; active?: boolean }[];
  current: Set<string> | null;
}

export async function arrivalRows(db: OrgDb): Promise<ArrivalRows> {
  const [sequences, triggers, current] = await Promise.all([
    db.selectMany<ArrivalRows['sequences'][number]>('sequences', { active: true }),
    db.selectMany<ArrivalRows['triggers'][number]>('triggers', {}),
    newestBuildSequences(db),
  ]);
  return { sequences, triggers, current };
}

/**
 * The follow-ups a new lead goes into, worked out in one place: what starts
 * them, and what the screen says will start, cannot then disagree. The add-lead
 * form promised "the follow-up for that stage starts" to an agent who had
 * none, and they waited for an email nothing was going to send.
 */
export function startedByArriving(firstStage: string, { sequences, triggers, current }: ArrivalRows) {
  const byStage = new Set(
    triggers
      .filter((t) => t.kind === 'stage_change' && t.on_stage === firstStage && t.active !== false)
      .map((t) => t.sequence_id),
  );
  const staged = sequences.filter((s) => byStage.has(s.id));
  if (staged.length) return staged;
  /**
   * Only the newest build's follow-ups.
   *
   * An owner who builds twice has two sets of untriggered sequences, and a
   * new lead was put into all four — seen in the Chrome run. The latest
   * applied build is the system they are running now; an older build's
   * sequences stay where they are, with whoever is already in them.
   */
  return sequences.filter((s) => !triggers.some((t) => t.sequence_id === s.id) && (!current || current.has(s.id)));
}

/** Sequence ids the most recently applied build created, or null if unknown. */
async function newestBuildSequences(db: OrgDb): Promise<Set<string> | null> {
  const plans = await db.selectMany<{ id: string; created_at: string }>('build_plans', { status: 'applied' });
  const newest = [...plans].sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)))[0];
  if (!newest) return null;
  const effects = await db.selectMany<{ entity_id: string }>('build_effects', {
    build_plan_id: newest.id,
    entity: 'sequences',
  });
  return effects.length ? new Set(effects.map((e) => e.entity_id)) : null;
}

/**
 * Adding somebody to the roster, or correcting what is on it.
 *
 * The roster was written once, at build time, from what the owner told the
 * Coach — and then never again. A team leader who recruits somebody in
 * November had nowhere to put them, and a contract level that changed was
 * wrong forever. That is not a roster, it is a photograph.
 *
 * An id updates, no id inserts. Both go through the same validation, because
 * the ways this goes wrong are the same either way: a CE date nobody can
 * parse, a state code that is not a state, a negative exposure.
 */
export interface TeamMemberInput {
  /** Present when correcting somebody already on the roster. */
  id?: string;
  name: string;
  contractLevel?: string | null;
  overridePoints?: number | null;
  statesLicensed?: string[];
  /** YYYY-MM-DD. The CE status is worked out from it, never entered. */
  ceDueOn?: string | null;
  chargebackExposureUsd?: number;
  status?: TeamMember['status'];
}

export async function saveTeamMember(
  orgId: string,
  input: TeamMemberInput,
): Promise<{ ok: true; id: string } | { ok: false; error: string }> {
  const name = (input.name ?? '').trim();
  if (!name) return { ok: false, error: 'Who is this? A roster row needs a name.' };

  /**
   * The date, checked here rather than trusted.
   *
   * A CE date that does not parse is the whole point of the row — the status
   * is computed from it, so a bad one makes somebody look current when they
   * are overdue. An earlier version of this validation used a regex with its
   * backslashes eaten, which matched the literal text "dddd-dd-dd" and no real
   * date at all; hence both checks below rather than a pattern alone.
   */
  let ceDueOn: string | null = null;
  if (input.ceDueOn) {
    const text = String(input.ceDueOn).trim();
    const parsed = new Date(`${text}T00:00:00Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(parsed.getTime())) {
      return { ok: false, error: `"${text}" is not a date I can read. Use YYYY-MM-DD.` };
    }
    ceDueOn = text;
  }

  const states = (input.statesLicensed ?? [])
    .map((s) => String(s).trim().toUpperCase())
    .filter(Boolean);
  const wrong = states.find((s) => !/^[A-Z]{2}$/.test(s));
  if (wrong) return { ok: false, error: `"${wrong}" is not a two-letter state code.` };

  const exposure = Number(input.chargebackExposureUsd ?? 0);
  if (!Number.isFinite(exposure) || exposure < 0) {
    return { ok: false, error: 'Chargeback exposure has to be a number, and not a negative one.' };
  }

  const points = input.overridePoints === null || input.overridePoints === undefined
    ? null
    : Number(input.overridePoints);
  if (points !== null && !Number.isFinite(points)) {
    return { ok: false, error: 'Override points have to be a number.' };
  }

  return withOrg(orgId, async (db) => {
    const row = {
      name,
      contract_level: input.contractLevel?.trim() || null,
      override_points: points,
      states_licensed: states,
      ce_due_on: ceDueOn,
      chargeback_exposure_usd: exposure,
      status: input.status ?? 'active',
    };

    if (input.id) {
      // Scoped, so an id from another org finds nothing rather than updating
      // it. The read is what turns that into an honest answer.
      const existing = await db.selectOne<{ id: string }>('team_members', { id: input.id });
      if (!existing) return { ok: false as const, error: 'That person is not on this roster.' };
      await db.update('team_members', input.id, row);
      return { ok: true as const, id: input.id };
    }

    const created = await db.insert('team_members', row);
    return { ok: true as const, id: created.id };
  });
}

/**
 * Recording where the business actually stands today.
 *
 * Nothing wrote snapshots. The dashboard read them, computeSignals ranked
 * them, the screen showed them — and the table was empty on day one and every
 * day after. So the dashboard was a frame around nothing.
 *
 * The owner types their numbers in; nothing is read from the IMO (the
 * client's decision, 2026-12-14). Two readings a week apart is all computeSignals
 * needs to say whether they are on pace.
 *
 * Snapshots are append-only in the database — there is a policy that refuses
 * UPDATE — so a correction is a new reading, not a rewrite. That is deliberate:
 * a dashboard whose history can be edited is one nobody can be held to.
 */
export async function recordSnapshot(
  orgId: string,
  metrics: Record<string, unknown>,
): Promise<{ ok: true; recorded: number } | { ok: false; error: string }> {
  const entries = Object.entries(metrics ?? {});
  if (!entries.length) return { ok: false, error: 'Nothing to record.' };

  const numbers: Record<string, number> = {};
  for (const [key, raw] of entries) {
    // An empty box is "I do not have that number today", which is different
    // from zero and must not be recorded as one.
    if (raw === '' || raw === null || raw === undefined) continue;
    const value = Number(raw);
    if (!Number.isFinite(value)) {
      return { ok: false, error: `"${raw}" is not a number I can record for ${humanKey(key)}.` };
    }
    numbers[key] = value;
  }
  if (!Object.keys(numbers).length) return { ok: false, error: 'Nothing to record.' };

  return withOrg(orgId, async (db) => {
    // Any of the account's dashboards may track the key; an account built twice has two.
    const dashboards = await db.selectMany<{ metrics: string[] | null }>('dashboards', {});
    if (!dashboards.length) return { ok: false as const, error: 'No dashboard was built.' };
    const dashboard = { metrics: dashboards.flatMap((d) => d.metrics ?? []) };

    /**
     * Only the things this dashboard tracks.
     *
     * A typo in a key would be stored happily and then read by nobody —
     * computeSignals looks up targets by key, so "ponts" produces no signal
     * and no error. Refused here, naming what is known, because a number the
     * owner typed and cannot find again is worse than being told no.
     */
    const targets = await db.selectMany<{ key: string }>('targets', {});
    const known = new Set([...(dashboard.metrics ?? []), ...targets.map((t) => t.key)]);
    const unknown = Object.keys(numbers).filter((k) => !known.has(k));
    if (unknown.length) {
      return {
        ok: false as const,
        error: `This dashboard does not track ${unknown.join(', ')}. It tracks: ${[...known].join(', ') || '(nothing yet)'}.`,
      };
    }

    await db.insert('snapshots', { source: 'manual', metrics: numbers });
    return { ok: true as const, recorded: Object.keys(numbers).length };
  });
}

/** "premiums_due" -> "premiums due". Only for error messages. */
function humanKey(key: string): string {
  return key.replace(/_/g, ' ');
}

/**
 * The person behind a card on the board.
 *
 * The board deals in opportunity ids — a lead's position in a pipeline — and
 * everything that messages somebody deals in contact ids. Booking a meeting
 * needs the second, and the screen only ever had the first, so the crossing is
 * made here rather than by widening what the board hands out. A lead whose
 * contact is gone is a broken row, not a person to book.
 */
export async function contactForLead(
  orgId: string,
  opportunityId: string,
): Promise<{ id: string; name: string } | null> {
  return withOrg(orgId, async (db) => {
    const opportunity = await db.selectOne<{ contact_id: string }>('opportunities', {
      id: opportunityId,
    });
    if (!opportunity) return null;

    const contact = await db.selectOne<ContactRow>('contacts', { id: opportunity.contact_id });
    return contact ? { id: contact.id, name: displayName(contact) } : null;
  });
}

/**
 * The sends that come round, and who each one reaches.
 *
 * Here for the reason the board is here. A recurring send is provisioned into
 * Postgres and then fires months later with nobody having seen it since the
 * build — and the thing an owner most needs to check is not that it exists but
 * who is in it. "Every 25 December, to 214 people" is a sentence somebody can
 * disagree with. A row in a triggers table is not.
 *
 * The audience is counted live rather than stored, because the count is the
 * answer to "who will actually get this", and that changes every time someone
 * becomes a client.
 */
export interface ScheduledSend {
  id: string;
  name: string;
  /** "Every 25 December", "Every Tuesday". */
  when: string;
  sequence: string;
  /** The group's name, or null for every contact. */
  audience: string | null;
  /** How many people that is today. */
  reach: number;
  timezone: string;
}

export interface SegmentSummary {
  id: string;
  name: string;
  /** The filter in words, not JSON — an owner has to be able to disagree with it. */
  means: string;
  size: number;
}

/**
 * A follow-up the build made, and what it is doing.
 *
 * The Automations screen listed only sends on a calendar, so a build with
 * four follow-ups, each started by a stage, showed "Nothing is on a
 * calendar yet" — the owner could not see the automation they had just
 * approved, what starts it, or who is in it.
 */
export interface FollowUp {
  id: string;
  name: string;
  channel: 'sms' | 'email' | 'mixed';
  messages: number;
  /** Of those, how many go to the owner's phone rather than the lead. */
  toOwner: number;
  days: number;
  startsWhen: string;
  /** Something still starts it: not only by hand, nor for a stage that has gone. */
  itself: boolean;
  running: number;
  finished: number;
  stopped: number;
  /** Paused by the agent: everyone keeps their place, and nothing is sent. */
  paused: boolean;
  /** Replaced by a newer build. Listed only while somebody is still in it. */
  retired: boolean;
  /** In it now, with a message that is already due: what resuming sends at once. */
  due: number;
  /** What it says, in order. */
  steps: { waitHours: number; channel: 'sms' | 'email'; to: 'them' | 'you'; subject: string | null; body: string }[];
  /** Who is in it now, whoever is next first. At most PEOPLE_SHOWN of them. */
  people: { leadId: string; name: string; nextAt: string }[];
}

/** People named under one follow-up. The count beside them is everybody. */
const PEOPLE_SHOWN = 25;

export interface ScheduleView {
  sends: ScheduledSend[];
  groups: SegmentSummary[];
  followUps: FollowUp[];
}

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function inWords(filters: SegmentFilters): string {
  const parts: string[] = [];
  if (filters.stage) parts.push(`at "${filters.stage}"`);
  if (filters.source) parts.push(`came in through ${filters.source.replace(/:$/, '')}`);
  if (filters.custom) parts.push(`${filters.custom.key.replace(/_/g, ' ')} is ${filters.custom.equals}`);
  if (filters.notCustom) {
    parts.push(`${filters.notCustom.key.replace(/_/g, ' ')} is not ${filters.notCustom.equals}`);
  }
  return parts.length ? parts.join(', and ') : 'everyone';
}

/** The names of the people shown, and the lead each one opens. */
async function whoIsIn(db: OrgDb, contactIds: string[]): Promise<Map<string, { leadId: string; name: string }>> {
  if (!contactIds.length) return new Map();
  const [contacts, places] = await Promise.all([
    db.scoped('contacts', '*').in('id', contactIds),
    db.scoped('opportunities', 'id,contact_id,created_at').in('contact_id', contactIds),
  ]);
  if (contacts.error) throw new Error(`people in a follow-up: ${contacts.error.message}`);
  if (places.error) throw new Error(`their place on the pipeline: ${places.error.message}`);
  const latest = new Map<string, { id: string; created_at: string }>();
  for (const p of (places.data ?? []) as unknown as { id: string; contact_id: string; created_at: string }[]) {
    const seen = latest.get(p.contact_id);
    if (!seen || String(p.created_at) > String(seen.created_at)) latest.set(p.contact_id, p);
  }
  return new Map(
    ((contacts.data ?? []) as unknown as ContactRow[]).map((c) => [
      c.id,
      { leadId: latest.get(c.id)?.id ?? `contact:${c.id}`, name: displayName(c) },
    ]),
  );
}

export async function scheduleFor(orgId: string, now = new Date()): Promise<ScheduleView> {
  return withOrg(orgId, async (db) => {
    const segments = await db.selectMany<{ id: string; name: string; filters: SegmentFilters | null }>(
      'segments',
      {},
    );

    const groups: SegmentSummary[] = [];
    const reachByGroup = new Map<string, number>();
    for (const s of segments) {
      const size = (await resolveSegment(db, s.filters ?? {})).length;
      reachByGroup.set(s.id, size);
      groups.push({ id: s.id, name: s.name, means: inWords(s.filters ?? {}), size });
    }

    const triggers = await db.selectMany<{
      id: string;
      name: string;
      kind: string;
      on_month: number | null;
      on_day: number | null;
      on_weekday: number | null;
      on_stage: string | null;
      source_field: string | null;
      segment_id: string | null;
      sequence_id: string;
      timezone: string;
      active: boolean;
    }>('triggers', { active: true });

    const sequences = await db.selectMany<{
      id: string;
      name: string;
      active: boolean;
      paused_at?: string | null;
      created_at?: string;
    }>('sequences', {});
    const steps = await db.selectMany<{
      sequence_id: string;
      position: number;
      wait_hours: number;
      channel: 'sms' | 'email';
      audience?: string;
      subject?: string | null;
      body: string;
    }>('sequence_steps', {}, 5000);
    const enrollments = await db.selectAll<{ sequence_id: string; contact_id: string; status: string; next_run_at: string }>(
      'enrollments',
      {},
    );
    /** Who is in each one now, whoever is next first. */
    const inNow = new Map<string, { contact_id: string; next_run_at: string }[]>();
    for (const e of enrollments) {
      if (e.status !== 'active') continue;
      const list = inNow.get(e.sequence_id) ?? [];
      list.push(e);
      inNow.set(e.sequence_id, list);
    }
    for (const list of inNow.values()) list.sort((a, b) => String(a.next_run_at).localeCompare(String(b.next_run_at)));
    const named = await whoIsIn(db, [
      ...new Set([...inNow.values()].flatMap((list) => list.slice(0, PEOPLE_SHOWN).map((e) => e.contact_id))),
    ]);
    // A field shown by the label the owner reads, not the key it is stored under.
    const fieldLabel = new Map(
      (await db.selectMany<{ key: string; label: string }>('custom_fields', {})).map((f) => [f.key, f.label]),
    );
    // The board's pipeline — the newest — and the sequences a new lead on it
    // starts by arriving (startNewLead). Seen in a Chrome run: a second
    // build's untriggered follow-up read "When you start it", though every
    // lead added to the new board went straight into it.
    const board = await firstPipeline(db);
    const firstStage = board?.stages[0]?.name;
    const arriving = await newestBuildSequences(db);

    const followUps: FollowUp[] = sequences
      .filter((s) => s.active || inNow.has(s.id))
      .sort((a, b) => Number(b.active) - Number(a.active) || String(b.created_at ?? '').localeCompare(String(a.created_at ?? '')))
      .map((s) => {
        const own = steps.filter((st) => st.sequence_id === s.id).sort((a, b) => a.position - b.position);
        const people = inNow.get(s.id) ?? [];
        const channels = new Set(own.filter((st) => st.audience !== 'owner').map((st) => st.channel));
        const starts = triggers.filter((t) => t.sequence_id === s.id);
        const works = (t: (typeof starts)[number]) =>
          t.kind !== 'stage_change' || !board || board.stages.some((stage) => stage.name === t.on_stage);
        const when = starts.map((t) =>
          t.kind === 'stage_change'
            ? t.on_stage === firstStage
              ? `When a lead arrives in “${t.on_stage}”`
              : works(t)
                ? `When you move someone to “${t.on_stage}”`
                : // An older build's: it used to read as if it still started.
                  `Starts nobody now: “${t.on_stage}” is not a stage on your current pipeline`
            : t.kind === 'birthday'
              ? 'On their birthday'
              : t.kind === 'date_field'
                ? `From the date in “${fieldLabel.get(t.source_field ?? '') ?? (t.source_field ?? '').replace(/_/g, ' ')}”`
                : 'On a calendar',
        );
        const mine = enrollments.filter((e) => e.sequence_id === s.id);
        return {
          id: s.id,
          name: s.name,
          channel: channels.size > 1 ? 'mixed' : ((channels.values().next().value as 'sms' | 'email' | undefined) ?? 'sms'),
          messages: own.length,
          toOwner: own.filter((st) => st.audience === 'owner').length,
          days: Math.round(own.reduce((t, st) => t + st.wait_hours, 0) / 24),
          startsWhen: !s.active
            ? 'Replaced by a newer one. The people in it finish it'
            : when.length
              ? [...new Set(when)].join(' · ')
              : arriving?.has(s.id) && firstStage
                ? `When a lead arrives in “${firstStage}”`
                : 'When you start it',
          itself: s.active && (starts.length ? starts.some(works) : Boolean(arriving?.has(s.id) && firstStage)),
          running: people.length,
          finished: mine.filter((e) => e.status === 'done').length,
          stopped: mine.filter((e) => e.status === 'stopped' || e.status === 'failed').length,
          paused: Boolean(s.paused_at),
          retired: !s.active,
          due: people.filter((e) => new Date(e.next_run_at) <= now).length,
          steps: own.map((st) => ({
            waitHours: st.wait_hours,
            channel: st.channel,
            to: st.audience === 'owner' ? ('you' as const) : ('them' as const),
            subject: st.subject ?? null,
            body: st.body,
          })),
          people: people
            .slice(0, PEOPLE_SHOWN)
            .map((e) => ({ leadId: `contact:${e.contact_id}`, name: 'A lead', ...named.get(e.contact_id), nextAt: e.next_run_at })),
        };
      });

    const recurring = triggers.filter(
      (t) => t.kind === 'recurring_yearly' || t.kind === 'recurring_weekly',
    );
    if (!recurring.length) return { sends: [], groups, followUps };

    const sequenceName = new Map(sequences.map((s) => [s.id, s.name]));
    const groupName = new Map(segments.map((s) => [s.id, s.name]));

    // Everyone, for the sends that name no group. Counted once rather than per
    // trigger, and it is the number that should make an owner look twice.
    const everyone = (await db.selectAll<{ id: string }>('contacts', {})).length;

    const sends = recurring.map((t) => ({
      id: t.id,
      name: t.name,
      when:
        t.kind === 'recurring_yearly'
          ? `Every ${t.on_day} ${MONTHS[(t.on_month ?? 1) - 1]}`
          : `Every ${WEEKDAYS[t.on_weekday ?? 0]}`,
      sequence: sequenceName.get(t.sequence_id) ?? 'a follow-up',
      audience: t.segment_id ? (groupName.get(t.segment_id) ?? null) : null,
      reach: t.segment_id ? (reachByGroup.get(t.segment_id) ?? 0) : everyone,
      timezone: t.timezone,
    }));

    return { sends, groups, followUps };
  });
}

/**
 * Set or change one target, from the dashboard.
 *
 * A dashboard with no target cannot say where anyone stands, and the only way
 * a target arrived was the conversation. If the Coach missed it, or the goal
 * changed, the owner had no way to fix it short of another build.
 */
export async function setTarget(
  orgId: string,
  input: { key?: string; label: string; target: unknown; deadline?: string | null },
): Promise<{ ok: true } | { ok: false; error: string }> {
  const label = String(input.label ?? '').trim();
  if (!label) return { ok: false, error: 'Name the target.' };
  const target = Number(String(input.target ?? '').replace(/[,$\s]/g, ''));
  if (!Number.isFinite(target) || target <= 0) return { ok: false, error: 'The target needs to be a number above zero.' };
  const deadline = input.deadline ? String(input.deadline) : null;
  if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return { ok: false, error: 'The date is not a date.' };
  const key =
    (input.key && /^[a-z][a-z0-9_]{0,39}$/.test(input.key) ? input.key : null) ??
    label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  if (!key) return { ok: false, error: 'Name the target with at least one letter.' };

  return withOrg(orgId, async (db) => {
    const dashboards = await db.selectMany<{ id: string; metrics: string[] | null; created_at?: string }>('dashboards', {});
    const dashboard = [...dashboards].sort((x, y) => String(y.created_at ?? '').localeCompare(String(x.created_at ?? '')))[0];
    if (!dashboard) return { ok: false as const, error: 'No dashboard was built.' };
    const row = { key, label, target, deadline, origin: 'agent' };
    const existing = await db.selectOne<{ id: string }>('targets', { key });
    if (existing) await db.update('targets', existing.id, row);
    else await db.insert('targets', row);
    // Tracked as well as targeted, so today's numbers can be entered for it.
    const metrics = dashboard.metrics ?? [];
    if (!metrics.includes(key)) await db.update('dashboards', dashboard.id, { metrics: [...metrics, key] });
    return { ok: true as const };
  });
}

/**
 * Values for fields the build defined, and nothing else.
 *
 * A date field is what a date trigger reads, so a date must be a real
 * YYYY-MM-DD — the sweep skips anything it cannot parse, and a check-in that
 * silently never starts is worse than a refusal here.
 */
export async function knownFields(db: OrgDb, values: Record<string, unknown> | undefined): Promise<Record<string, unknown>> {
  if (!values || !Object.keys(values).length) return {};
  const defined = await db.selectMany<{ key: string; kind: string }>('custom_fields', {});
  const out: Record<string, unknown> = {};
  for (const f of defined) {
    const v = values[f.key];
    if (v === undefined || v === null || v === '') continue;
    if (f.kind === 'date') {
      const iso = String(v).slice(0, 10);
      if (/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(iso) && !Number.isNaN(Date.parse(iso))) out[f.key] = iso;
    } else if (f.kind === 'number') {
      const n = Number(v);
      if (Number.isFinite(n)) out[f.key] = n;
    } else if (f.kind === 'boolean') {
      out[f.key] = v === true || v === 'true' || v === 'yes';
    } else {
      out[f.key] = String(v).slice(0, 200);
    }
  }
  return out;
}
