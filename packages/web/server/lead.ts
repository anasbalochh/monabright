import { withOrg, type OrgDb } from '@monabright/db';
import {
  channelFor,
  contactByPhone,
  hasOptedOut,
  inQuietHours,
  looksLikeEmail,
  messageKey,
  messageProvider,
  renderForContact,
  runClaimed,
  startSequence,
  textingSuspension,
  toE164,
  zoneFor,
  withoutStopLine,
} from '@monabright/messaging';
import type { MessageProvider, RefusalReason } from '@monabright/shared';
import { displayName, knownFields, type ContactRow } from './crm.js';
import type { ConsentRecord } from './sessions.js';

/**
 * One person, opened from the board.
 *
 * Clicking a lead opened nothing. What had been sent to them, whether it
 * arrived, what they replied, and why a follow-up was waiting were all rows in
 * the database that no screen showed, so an agent could not tell a follow-up
 * that was working from one that was not.
 *
 * The system decides who is written to and how. This page says what it decided
 * and why, in plain words, and takes the few facts only the agent knows: what
 * this person agreed to, that they answered by email, and what was said on a
 * call. When a message goes is the agent's too: now, or at a time they pick.
 */

export interface LeadMessage {
  id: string;
  at: string;
  direction: 'in' | 'out';
  channel: 'sms' | 'email';
  /** 'you' for an alert to the agent about this person. */
  to: 'them' | 'you';
  body: string;
  /** What became of it, in plain words. */
  status: string;
  tone: 'good' | 'wait' | 'bad' | 'plain';
}

export interface LeadFollowUp {
  id: string;
  sequenceId: string;
  name: string;
  status: 'running' | 'finished' | 'stopped';
  /** Messages behind them, out of the whole follow-up. */
  done: number;
  of: number;
  /** The message that is owed next. Null once it has finished. */
  next: { to: 'them' | 'you'; channel: 'sms' | 'email'; body: string; at: string } | null;
  /** Why the next one cannot go yet, or will not. Null when nothing is in its way. */
  held: string | null;
  /** A follow-up a newer build replaced can finish, but not be started. */
  retired: boolean;
}

export interface LeadEvent {
  id: string;
  at: string;
  kind: string;
  body: string;
}

export interface LeadDetail {
  /** The board's id for them. */
  id: string;
  contactId: string;
  name: string;
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  timezone: string;
  source: string;
  addedAt: string;
  custom: Record<string, unknown>;
  /** Null for somebody on file but not on the pipeline. */
  stage: string | null;
  optedOut: boolean;
  /** What they agree to today, by their latest answer. */
  agreed: { sms: boolean; email: boolean };
  /** Every answer, newest first, with the words they were shown. */
  consents: ConsentRecord[];
  followUps: LeadFollowUp[];
  /** Follow-ups they are not in, that could be started for them. */
  startable: { id: string; name: string }[];
  messages: LeadMessage[];
  history: LeadEvent[];
  meetings: { id: string; startsAt: string; kind: string; location: string | null; timezone: string; status: string }[];
}

/** The most recent messages and events shown. A follow-up is at most a dozen. */
const SHOWN = 100;

interface LeadContact extends ContactRow {
  timezone: string | null;
  source: string | null;
}

interface MessageRow {
  id: string;
  created_at: string;
  direction: 'in' | 'out';
  channel: 'sms' | 'email';
  audience: 'contact' | 'owner' | null;
  body: string;
  status: string;
  refused_reason: RefusalReason | null;
  delivery_status: string | null;
}

interface StepRow {
  position: number;
  wait_hours: number;
  channel: 'sms' | 'email';
  audience: 'contact' | 'owner' | null;
  body: string;
}

interface EnrollmentRow {
  id: string;
  sequence_id: string;
  contact_id: string;
  step_index: number;
  next_run_at: string;
  status: 'active' | 'done' | 'stopped' | 'failed';
  run?: number;
  created_at?: string;
}

/** The person behind a board id: a place on the pipeline, or `contact:<id>`. */
async function personFor(db: OrgDb, leadId: string): Promise<{ contact: LeadContact; stageId: string | null } | null> {
  if (leadId.startsWith('contact:')) {
    const contact = await db.selectOne<LeadContact>('contacts', { id: leadId.slice('contact:'.length) });
    return contact && { contact, stageId: null };
  }
  const place = await db.selectOne<{ contact_id: string; stage_id: string }>('opportunities', { id: leadId });
  const contact = place && (await db.selectOne<LeadContact>('contacts', { id: place.contact_id }));
  return contact ? { contact, stageId: place!.stage_id } : null;
}

/**
 * Why a message did not go. In the past tense, because a row outlives its
 * reason: "waiting for approval" was still on a message after the approval.
 * What is waiting now is said on the follow-up itself.
 */
function notSent(reason: RefusalReason | null, channel: 'sms' | 'email'): string {
  const why: Record<RefusalReason, string> = {
    campaign_not_approved: 'texting was not approved yet',
    texting_suspended: 'texting was paused',
    no_consent: channel === 'email' ? 'they had not agreed to email' : 'they had not agreed to texts',
    opted_out: 'they opted out',
    quiet_hours: 'it was between 9 pm and 8 am for them',
    rate_limited: 'too many texts were going out at once',
    daily_cap_reached: 'the daily text limit was reached',
    send_failed: channel === 'email' ? 'the email service could not take it' : 'the carrier could not take it',
    bad_address: channel === 'email' ? 'that email address does not work' : 'that number cannot receive texts',
    notifications_off: 'your text alerts are off',
  };
  return `Not sent: ${reason ? (why[reason] ?? 'it could not go') : 'it could not go'}`;
}

/** What became of one message. Delivery news comes from the carrier, so only a text has it. */
export function outcomeOf(m: Pick<MessageRow, 'direction' | 'channel' | 'status' | 'refused_reason' | 'delivery_status'>): {
  status: string;
  tone: LeadMessage['tone'];
} {
  if (m.direction === 'in') return { status: 'Received', tone: 'plain' };
  if (m.status === 'refused') return { status: notSent(m.refused_reason, m.channel), tone: 'bad' };
  if (m.status === 'simulated') return { status: 'Test mode: nothing was really sent', tone: 'wait' };
  if (m.status === 'sending') return { status: 'On its way', tone: 'wait' };
  if (m.delivery_status === 'delivered') return { status: 'Delivered', tone: 'good' };
  if (m.delivery_status === 'undelivered' || m.delivery_status === 'failed') {
    return { status: 'Sent, but the carrier could not deliver it', tone: 'bad' };
  }
  return { status: 'Sent', tone: 'good' };
}

/**
 * The messages worth reading, newest first.
 *
 * One held back by a pending approval leaves a row that says so, and the same
 * words then go out by email or as a text later. Shown side by side, it reads
 * as two messages and one of them failed.
 */
export function readable(rows: MessageRow[]): LeadMessage[] {
  const words = (m: MessageRow) => `${m.audience ?? 'contact'}:${withoutStopLine(m.body)}`;
  const went = new Set(rows.filter((m) => m.direction === 'out' && m.status !== 'refused').map(words));
  return rows
    .filter((m) => m.status !== 'refused' || !went.has(words(m)))
    .map((m) => ({
      id: m.id,
      at: m.created_at,
      direction: m.direction,
      channel: m.channel,
      to: m.audience === 'owner' ? ('you' as const) : ('them' as const),
      body: m.body,
      ...outcomeOf(m),
    }));
}

interface Standing {
  contact: LeadContact;
  optedOut: boolean;
  suspended: boolean;
  approved: boolean;
  agreed: { sms: boolean; email: boolean };
  consents: ConsentRecord[];
}

async function standingOf(db: OrgDb, contact: LeadContact): Promise<Standing> {
  const [consents, optedOut, suspension, org] = await Promise.all([
    consentsOf(db, contact.id),
    hasOptedOut(db, contact.id),
    textingSuspension(db),
    db.selectOne<{ campaign_status: string }>('orgs', { id: db.orgId }),
  ]);
  return {
    contact,
    optedOut,
    suspended: Boolean(suspension),
    approved: org?.campaign_status === 'approved',
    agreed: agreedTo(consents),
    consents,
  };
}

/**
 * What stands in the way of the next message, if anything.
 *
 * The send gate decides; this explains it, from the same facts in the same
 * order of importance to the reader. A person who agreed to nothing is told
 * apart from a text that is only waiting for the carriers, because the first
 * needs the agent and the second needs nobody.
 */
function inTheWay(channel: 'sms' | 'email', who: Standing): string | null {
  const { contact, agreed } = who;
  if (who.optedOut) return 'They opted out, so nothing more goes to them.';
  if (!agreed.sms && !agreed.email) {
    return 'They have not agreed to texts or email, so nothing is sent. If they did agree, record it below.';
  }
  if (channel === 'email') {
    if (!looksLikeEmail(contact.email)) return 'There is no working email address on file for them.';
    return agreed.email ? null : 'They have not agreed to email.';
  }
  if (!contact.phone) {
    return agreed.email ? 'There is no mobile number or working email on file for them.' : 'There is no mobile number on file for them.';
  }
  if (who.suspended) return 'Your texting is paused by Monabright AI.';
  if (!agreed.sms) return 'They agreed to email only, and there is no working email address on file for them.';
  if (!who.approved) {
    return agreed.email
      ? 'Waiting for your texting to be approved. Add a working email address and it can go by email now.'
      : 'Waiting for your texting to be approved. They agreed to texts only, so it does not go by email.';
  }
  return null;
}

/** Their latest answer per channel, for follow-ups, which is what the gate reads. */
function agreedTo(consents: ConsentRecord[]): { sms: boolean; email: boolean } {
  const latest = (channel: 'sms' | 'email') =>
    consents.filter((c) => c.channel === channel && c.kind === 'marketing').sort((a, b) => b.at - a.at)[0]?.granted === true;
  return { sms: latest('sms'), email: latest('email') };
}

async function consentsOf(db: OrgDb, contactId: string): Promise<ConsentRecord[]> {
  const rows = await db.selectMany<{
    channel: 'sms' | 'email';
    kind: 'marketing' | 'transactional';
    granted: boolean;
    source: string;
    text_shown: string;
    created_at: string;
  }>('consents', { contact_id: contactId });
  return rows
    .map((r) => ({
      channel: r.channel,
      kind: r.kind,
      granted: r.granted,
      source: r.source,
      textShown: r.text_shown,
      at: new Date(r.created_at).getTime(),
    }))
    .sort((a, b) => b.at - a.at);
}

/** Newest first, as many as are shown. */
async function latest<T>(db: OrgDb, table: string, contactId: string): Promise<T[]> {
  const { data, error } = await db
    .scoped(table, '*')
    .match({ contact_id: contactId })
    .order('created_at', { ascending: false })
    .limit(SHOWN);
  if (error) throw new Error(`${table} for a lead: ${error.message}`);
  return (data ?? []) as unknown as T[];
}

/**
 * A move is stored as an instant. Said on the clock kept for the lead, which is
 * what a meeting was agreed in, and with that clock named: for somebody with no
 * phone on file it is only our default.
 */
function eventWords(e: { kind: string; body: string | null }, timezone: string): string {
  const what = { appointment_moved: 'Meeting', message_moved: 'Next message' }[e.kind];
  const moved = what ? /^Moved to (.+)$/.exec(e.body ?? '')?.[1] : undefined;
  const when = moved ? new Date(moved) : null;
  if (when && !Number.isNaN(when.getTime())) {
    const at = when.toLocaleString('en-US', {
      month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone: timezone, timeZoneName: 'short',
    });
    return `${what} moved to ${at}`;
  }
  if (e.kind.startsWith('appointment_')) return `Meeting: ${(e.body ?? '').toLowerCase()}`;
  return e.body ?? '';
}

export async function leadDetail(orgId: string, leadId: string): Promise<LeadDetail | null> {
  return withOrg(orgId, (db) => detailWith(db, leadId));
}

export async function detailWith(db: OrgDb, leadId: string): Promise<LeadDetail | null> {
  const person = await personFor(db, leadId);
  if (!person) return null;
  const { contact, stageId } = person;

  const [stage, who, enrollments, sequences, messages, events, meetings] = await Promise.all([
    stageId ? db.selectOne<{ name: string }>('stages', { id: stageId }) : null,
    standingOf(db, contact),
    db.selectMany<EnrollmentRow>('enrollments', { contact_id: contact.id }),
    db.selectMany<{ id: string; name: string; active: boolean; paused_at?: string | null }>('sequences', {}),
    latest<MessageRow>(db, 'messages', contact.id),
    latest<{ id: string; kind: string; body: string | null; created_at: string }>(db, 'activities', contact.id),
    db.selectMany<{ id: string; starts_at: string; kind: string; location: string | null; timezone: string; status: string }>(
      'appointments',
      { contact_id: contact.id },
    ),
  ]);

  const named = new Map(sequences.map((s) => [s.id, s]));
  const timezone = contact.timezone ?? 'America/New_York';

  const followUps = await Promise.all(
    enrollments.map(async (e): Promise<LeadFollowUp> => {
      const steps = (await db.selectMany<StepRow>('sequence_steps', { sequence_id: e.sequence_id })).sort(
        (a, b) => a.position - b.position,
      );
      const status = e.status === 'active' ? 'running' : e.status === 'done' ? 'finished' : 'stopped';
      const step = status === 'finished' ? undefined : steps[e.step_index];
      const toYou = step?.audience === 'owner';
      const channel = step?.channel === 'sms' && !toYou ? await channelFor(db, contact, 'marketing') : (step?.channel ?? 'sms');
      const said = step ? renderForContact(step.body, contact) : '';
      return {
        id: e.id,
        sequenceId: e.sequence_id,
        name: named.get(e.sequence_id)?.name ?? 'A follow-up',
        status,
        done: Math.min(e.step_index, steps.length),
        of: steps.length,
        next: step
          ? {
              to: toYou ? 'you' : 'them',
              channel,
              body: channel === 'email' && step.channel === 'sms' ? withoutStopLine(said) : said,
              at: e.next_run_at,
            }
          : null,
        held:
          !step || status !== 'running'
            ? null
            : named.get(e.sequence_id)?.paused_at
              ? 'You paused this follow-up on the Automations page. They keep their place in it.'
              : toYou
                ? null
                : inTheWay(channel, who),
        retired: named.get(e.sequence_id)?.active === false,
      };
    }),
  );
  const order = { running: 0, stopped: 1, finished: 2 };
  followUps.sort((a, b) => order[a.status] - order[b.status]);
  const inOne = new Set(enrollments.map((e) => e.sequence_id));

  return {
    id: leadId,
    contactId: contact.id,
    name: displayName(contact),
    firstName: contact.first_name ?? '',
    lastName: contact.last_name ?? '',
    phone: contact.phone ?? '',
    email: contact.email ?? '',
    timezone,
    source: contact.source ?? '',
    addedAt: contact.created_at,
    custom: contact.custom ?? {},
    stage: stage?.name ?? null,
    optedOut: who.optedOut,
    agreed: who.agreed,
    consents: who.consents,
    followUps,
    startable: sequences.filter((s) => s.active && !inOne.has(s.id)).map((s) => ({ id: s.id, name: s.name })),
    messages: readable(messages),
    history: events.map((e) => ({ id: e.id, at: e.created_at, kind: e.kind, body: eventWords(e, timezone) })),
    meetings: meetings
      .map((m) => ({ id: m.id, startsAt: m.starts_at, kind: m.kind, location: m.location, timezone: m.timezone, status: m.status }))
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt)),
  };
}

export type LeadChange =
  | { do: 'edit'; firstName?: unknown; lastName?: unknown; phone?: unknown; email?: unknown; custom?: unknown }
  | { do: 'note'; body?: unknown }
  | { do: 'consent'; channel?: unknown; granted?: unknown }
  /** `at` is when the first message goes: 'now', a time, or left out for the next run. */
  | { do: 'start'; sequenceId?: unknown; at?: unknown }
  | { do: 'stop'; enrollmentId?: unknown; replied?: unknown }
  /** `step` is the message they were looking at, so a second press cannot send the one after it. */
  | { do: 'send_now'; enrollmentId?: unknown; step?: unknown }
  | { do: 'send_at'; enrollmentId?: unknown; step?: unknown; at?: unknown };

/** `sent` says how a message went, when the change was to send one: 'test' when no real service is set up. */
type Done = { ok: true; sent?: 'sms' | 'email' | 'test' } | { ok: false; error: string };
const no = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** One change to one person. Whatever it was, it is kept in their history. */
export async function changeLead(orgId: string, leadId: string, change: LeadChange): Promise<Done> {
  return withOrg(orgId, (db) => changeWith(db, leadId, change));
}

export async function changeWith(
  db: OrgDb,
  leadId: string,
  change: LeadChange,
  now = new Date(),
  provider: () => MessageProvider = messageProvider,
): Promise<Done> {
  const person = await personFor(db, leadId);
  if (!person) return no('That lead is not on file any more.');
  const { contact } = person;
  const log = (kind: string, body: string, meta: Record<string, unknown> = {}) =>
    db.insert('activities', { contact_id: contact.id, kind, body, meta });

  switch (change.do) {
    case 'edit':
      return edit(db, contact, change, log);
    case 'note': {
      const body = String(change.body ?? '').trim().slice(0, 4000);
      if (!body) return no('Write the note first.');
      await log('note', body);
      return { ok: true };
    }
    case 'consent':
      return recordConsent(db, contact, change, log, now);
    case 'start': {
      const sequenceId = String(change.sequenceId ?? '');
      const first = change.at === undefined || change.at === 'now' ? now : timeFrom(change.at, now);
      if (typeof first === 'string') return no(first);
      const started = await startFollowUp(db, contact, sequenceId, log, now, first);
      if (!started.ok || change.at !== 'now') return started;
      const e = await db.selectOne<EnrollmentRow>('enrollments', { sequence_id: sequenceId, contact_id: contact.id });
      return e ? sendNext(db, contact, e, log, now, provider()) : started;
    }
    case 'send_now':
    case 'send_at': {
      const e = await db.selectOne<EnrollmentRow>('enrollments', {
        id: String(change.enrollmentId ?? ''),
        contact_id: contact.id,
      });
      if (!e || e.status !== 'active') return no('That follow-up is not running for them.');
      if (Number(change.step) !== e.step_index) return no('That message has already gone. This is the one after it.');
      return change.do === 'send_now'
        ? sendNext(db, contact, e, log, now, provider())
        : moveNext(db, contact, e, change.at, log, now);
    }
    case 'stop': {
      const running = await db.selectOne<EnrollmentRow>('enrollments', {
        id: String(change.enrollmentId ?? ''),
        contact_id: contact.id,
      });
      if (!running || running.status !== 'active') return no('That follow-up is not running for them.');
      await db.update('enrollments', running.id, { status: 'stopped' });
      const name = await sequenceName(db, running.sequence_id);
      await log('followup_stopped', change.replied === true ? `They replied. “${name}” stopped.` : `“${name}” stopped`);
      return { ok: true };
    }
    default:
      return no('That is not something this page can do.');
  }
}

type Log = (kind: string, body: string, meta?: Record<string, unknown>) => Promise<unknown>;

const sequenceName = async (db: OrgDb, id: string) =>
  (await db.selectOne<{ name: string }>('sequences', { id }))?.name ?? 'Follow-up';

async function edit(db: OrgDb, contact: LeadContact, change: Extract<LeadChange, { do: 'edit' }>, log: Log): Promise<Done> {
  // Only what was sent is touched, so a screen that shows less cannot erase more.
  const given = (v: unknown, now: string | null) => (v === undefined ? (now ?? '') : String(v).trim().slice(0, 200));
  const firstName = given(change.firstName, contact.first_name);
  const lastName = given(change.lastName, contact.last_name);
  const phone = given(change.phone, contact.phone);
  const email = given(change.email, contact.email);

  if (!firstName) return no('A lead needs a first name.');
  if (phone && phone !== contact.phone && !toE164(phone)) return no('That is not a phone number we can text. Use ten digits, like (214) 555-0101.');
  if (email && email !== contact.email && !looksLikeEmail(email)) return no('That is not an email address.');
  if (phone && phone !== contact.phone) {
    // One person is one contact: their STOP is kept against it.
    const other = await contactByPhone(db, phone);
    if (other && other.id !== contact.id) {
      return no(`${displayName(other as unknown as ContactRow)} already has that number.`);
    }
  }

  const sent = (change.custom && typeof change.custom === 'object' ? change.custom : {}) as Record<string, unknown>;
  const custom = { ...(contact.custom ?? {}), ...(await knownFields(db, sent)) };
  for (const [key, value] of Object.entries(sent)) if (value === '') delete custom[key];

  const changed = [
    ...(firstName !== (contact.first_name ?? '') || lastName !== (contact.last_name ?? '') ? ['name'] : []),
    ...(phone !== (contact.phone ?? '') ? ['mobile'] : []),
    ...(email !== (contact.email ?? '') ? ['email'] : []),
    ...(JSON.stringify(custom) !== JSON.stringify(contact.custom ?? {}) ? ['details'] : []),
  ];
  if (!changed.length) return { ok: true };

  // The old values are kept: a consent was given for the number of the day.
  const from = { phone: contact.phone, email: contact.email };
  const timezone = phone !== (contact.phone ?? '') ? zoneFor(phone) : null;
  await db.update('contacts', contact.id, {
    first_name: firstName,
    last_name: lastName || null,
    phone: phone || null,
    email: email || null,
    custom,
    ...(timezone ? { timezone } : {}),
  });
  await log('details_changed', `Changed their ${changed.join(', ')}`, { from });
  return { ok: true };
}

/**
 * What the agent says this person agreed to, or withdrew.
 *
 * A row is added, never changed, and it says the agent said so. A STOP is
 * different: that is the person's own word, and no tick here undoes it.
 */
async function recordConsent(
  db: OrgDb,
  contact: LeadContact,
  change: Extract<LeadChange, { do: 'consent' }>,
  log: Log,
  now: Date,
): Promise<Done> {
  const { channel, granted } = change;
  if ((channel !== 'sms' && channel !== 'email') || typeof granted !== 'boolean') return no('Say what they agreed to.');
  const word = channel === 'sms' ? 'text message' : 'email';

  if (granted) {
    if (await hasOptedOut(db, contact.id)) return no('They opted out themselves. That cannot be undone from here.');
    if (channel === 'sms' && !contact.phone) return no('Add their mobile number first.');
    if (channel === 'email' && !looksLikeEmail(contact.email)) return no('Add their email address first.');
  }

  await db.insertMany(
    'consents',
    (['marketing', 'transactional'] as const).map((kind) => ({
      contact_id: contact.id,
      channel,
      kind,
      granted,
      source: 'manual:owner_attested',
      text_shown: granted
        ? `Recorded by the account owner: this person agreed to be contacted by ${word}.`
        : `Recorded by the account owner: this person asked not to be contacted by ${word}.`,
    })),
  );
  await log('consent_recorded', granted ? `Agreed to be contacted by ${word}` : `Asked not to be contacted by ${word}`);

  const enrollments = await db.selectMany<EnrollmentRow>('enrollments', { contact_id: contact.id });
  if (granted) {
    // A follow-up that stopped only because nobody had recorded this carries
    // on by itself. One that stopped for any other reason stays stopped.
    const last = (await latest<MessageRow>(db, 'messages', contact.id)).find((m) => m.direction === 'out' && m.audience !== 'owner');
    if (last?.status === 'refused' && last.refused_reason === 'no_consent') {
      for (const e of enrollments.filter((x) => x.status === 'stopped')) await carryOn(db, e, now);
    }
    return { ok: true };
  }
  const left = agreedTo(await consentsOf(db, contact.id));
  if (!left.sms && !left.email) {
    for (const e of enrollments.filter((x) => x.status === 'active')) await db.update('enrollments', e.id, { status: 'stopped' });
  }
  return { ok: true };
}

/** From the message it stopped at, and no sooner than that one was due. */
async function carryOn(db: OrgDb, e: EnrollmentRow, now: Date): Promise<void> {
  const due = new Date(e.next_run_at);
  await db.update('enrollments', e.id, {
    status: 'active',
    next_run_at: (due > now ? due : now).toISOString(),
  });
}

/**
 * Starts a follow-up for one person: from the beginning when they have never
 * been in it or finished it, and from where it stopped when it was stopped.
 */
async function startFollowUp(
  db: OrgDb,
  contact: LeadContact,
  sequenceId: string,
  log: Log,
  now: Date,
  first: Date,
): Promise<Done> {
  const sequence = await db.selectOne<{ id: string; name: string; active: boolean }>('sequences', { id: sequenceId });
  if (!sequence) return no('That follow-up is not there any more.');
  if (await hasOptedOut(db, contact.id)) return no('They opted out, so nothing can be sent to them.');
  const agreed = agreedTo(await consentsOf(db, contact.id));
  if (!agreed.sms && !agreed.email) return no('Record what they agreed to first. Nothing is sent without it.');

  const existing = await db.selectOne<EnrollmentRow>('enrollments', { sequence_id: sequenceId, contact_id: contact.id });
  if (existing?.status === 'active') return no(`“${sequence.name}” is already running for them.`);
  if (existing && existing.status !== 'done') {
    await carryOn(db, existing, now);
    await log('followup_started', `“${sequence.name}” carried on`);
    return { ok: true };
  }
  if (!sequence.active) return no(`“${sequence.name}” was replaced by a newer follow-up.`);
  await startSequence(db, sequenceId, contact.id, first);
  await log('followup_started', `“${sequence.name}” started`);
  return { ok: true };
}

/** A time the agent picked, or what is wrong with it. */
export function timeFrom(raw: unknown, now: Date): Date | string {
  const at = new Date(String(raw ?? ''));
  if (Number.isNaN(at.getTime())) return 'Choose the day and the time.';
  if (at <= now) return 'That time has already passed. Choose a later one.';
  if (at.getTime() - now.getTime() > 366 * 86_400_000) return 'Choose a time within the next year.';
  return at;
}

/** The message that is owed next, or why it cannot go: the reason their page shows, checked again. */
async function owed(
  db: OrgDb,
  contact: LeadContact,
  e: EnrollmentRow,
): Promise<{ step: StepRow; channel: 'sms' | 'email' } | { problem: string }> {
  const [steps, sequence, who] = await Promise.all([
    db.selectMany<StepRow>('sequence_steps', { sequence_id: e.sequence_id }),
    db.selectOne<{ paused_at?: string | null }>('sequences', { id: e.sequence_id }),
    standingOf(db, contact),
  ]);
  const step = steps.sort((a, b) => a.position - b.position)[e.step_index];
  if (!step) return { problem: 'There is no message left in this follow-up.' };
  if (sequence?.paused_at) return { problem: 'You paused this follow-up. Resume it on the Automations page first.' };
  if (step.audience === 'owner') return { step, channel: step.channel };
  const channel = step.channel === 'sms' ? await channelFor(db, contact, 'marketing') : step.channel;
  const held = inTheWay(channel, who);
  return held ? { problem: held } : { step, channel };
}

/** Longer than a send can take, so the scheduler leaves this one alone meanwhile. */
const HOLD_MS = 5 * 60_000;

/**
 * Sends the next message while the agent watches, instead of at its time.
 *
 * The same run and the same send gate as the scheduler uses, for one person:
 * consent, STOP, quiet hours and the daily limit still decide. The one after it
 * is then due its usual wait from now.
 */
async function sendNext(
  db: OrgDb,
  contact: LeadContact,
  e: EnrollmentRow,
  log: Log,
  now: Date,
  provider: MessageProvider,
): Promise<Done> {
  const message = await owed(db, contact, e);
  if ('problem' in message) return no(message.problem);

  const onItsWay = 'That message is going out right now.';
  // This message's own, taken before the follow-up moves on to the next one.
  const key = messageKey(e);
  // Taken from the scheduler, which may have picked it up this same minute.
  const ours = await db.updateIf(
    'enrollments',
    e.id,
    { status: 'active', step_index: e.step_index, next_run_at: e.next_run_at },
    { next_run_at: new Date(now.getTime() + HOLD_MS).toISOString() },
  );
  if (!ours) return no(onItsWay);
  const begun = await db.selectOne<{ status: string }>('messages', { idempotency_key: key });
  if (begun?.status === 'sending') return no(onItsWay);

  const result = await runClaimed(db, [e], { provider, now: () => now });
  if (!result.sent) return no(notNow(Object.keys(result.waiting)[0] as RefusalReason | undefined, message.channel));
  await log('message_sent_now', `“${await sequenceName(db, e.sequence_id)}”: you sent the next message yourself`);
  const went = await db.selectOne<{ status: string }>('messages', { idempotency_key: key });
  return { ok: true, sent: went?.status === 'simulated' ? 'test' : message.channel };
}

/** Why a message the agent asked for did not go, and what happens to it. */
function notNow(reason: RefusalReason | undefined, channel: 'sms' | 'email'): string {
  switch (reason) {
    case 'quiet_hours':
      return 'It is between 9 pm and 8 am for them, and no texts go out then. This one goes after 8 am their time.';
    case 'rate_limited':
      return 'Too many texts are going out this minute. This one is tried again in five minutes.';
    case 'daily_cap_reached':
      return 'Today’s text limit is reached. This one is tried again every hour.';
    case 'send_failed':
      return `${channel === 'email' ? 'The email service' : 'The carrier'} could not take it just now. It is tried again within the hour.`;
    case 'bad_address':
      return channel === 'email'
        ? 'That email address does not work, so the follow-up stopped. Correct it below, then carry on.'
        : 'That number cannot receive texts, so the follow-up stopped. Correct it below, then carry on.';
    case 'notifications_off':
      return 'Your text alerts are off, so that alert was passed over. You can turn them on in your profile.';
    default:
      return 'It could not go. The reason is under Messages.';
  }
}

/** Puts the next message at a time the agent picked. The ones after it keep their waits. */
async function moveNext(
  db: OrgDb,
  contact: LeadContact,
  e: EnrollmentRow,
  picked: unknown,
  log: Log,
  now: Date,
): Promise<Done> {
  const at = timeFrom(picked, now);
  if (typeof at === 'string') return no(at);
  const message = await owed(db, contact, e);
  if ('problem' in message) return no(message.problem);
  if (message.channel === 'sms' && message.step.audience !== 'owner' && inQuietHours(at, contact.timezone ?? 'America/New_York')) {
    return no('That is between 9 pm and 8 am for them, and no texts go out then. Choose another time.');
  }
  const moved = await db.updateIf('enrollments', e.id, { status: 'active', step_index: e.step_index }, { next_run_at: at.toISOString() });
  if (!moved) return no('That message has already gone. This is the one after it.');
  await log('message_moved', `Moved to ${at.toISOString()}`);
  return { ok: true };
}

/** What became of a new lead's first message, when the agent asked for it to go at once. */
export interface FirstMessage {
  sent: 'sms' | 'email' | null;
  /** Why it did not go. */
  problem: string | null;
}

/**
 * Sends the first message of whatever adding this lead just started. Somebody
 * who was already in a follow-up is left where they are in it.
 */
export async function sendFirst(orgId: string, leadId: string): Promise<FirstMessage | null> {
  return withOrg(orgId, (db) => sendFirstWith(db, leadId));
}

export async function sendFirstWith(
  db: OrgDb,
  leadId: string,
  now = new Date(),
  provider: () => MessageProvider = messageProvider,
): Promise<FirstMessage | null> {
  const person = await personFor(db, leadId);
  if (!person) return null;
  const { contact } = person;
  const log: Log = (kind, body, meta = {}) => db.insert('activities', { contact_id: contact.id, kind, body, meta });
  const active = await db.selectMany<EnrollmentRow>('enrollments', { contact_id: contact.id, status: 'active' });
  let first: FirstMessage | null = null;
  for (const e of active.filter((x) => x.step_index === 0 && new Date(x.next_run_at) <= now)) {
    const done = await sendNext(db, contact, e, log, now, provider());
    if (done.ok) {
      first = done.sent === 'test'
        ? { sent: null, problem: 'Test mode: nothing was really sent.' }
        : { sent: done.sent ?? null, problem: null };
    } else first ??= { sent: null, problem: done.error };
  }
  return first;
}
