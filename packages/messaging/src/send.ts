import {
  LIMITS,
  segmentCount,
  type BrandTier,
  type MessageProvider,
  type OutboundMessage,
  type OwnerAlert,
  type RefusalReason,
  type SendResult,
} from '@monabright/shared';
import type { OrgDb } from '@monabright/db';
import { notSentReason } from './not-sent.js';

/**
 * The single chokepoint.
 *
 * This is the ONLY module permitted to import a carrier SDK. Enforced by the
 * eslint no-restricted-imports rule in the repo root, not by convention —
 * conventions do not survive a deadline.
 *
 * Every outbound message passes these checks, in this order, and a failure is
 * a recorded, visible refusal. Never a silent drop: a message nobody can
 * account for is a compliance problem, not a bug.
 */

export interface SendDeps {
  db: OrgDb;
  provider: MessageProvider;
  now?: () => Date;
}

interface OrgRow {
  brand_tier: BrandTier;
  campaign_status: 'none' | 'pending' | 'approved' | 'rejected';
  contact_email?: string | null;
}

interface ContactRow {
  phone: string | null;
  timezone: string;
}

interface NotificationSettingsRow {
  id: string;
  phone: string;
  enabled: boolean;
  timezone: string;
  quiet_hours: boolean;
  opted_out_at: string | null;
  /** When the agent agreed to text alerts in the app. Null: they have not. */
  consent_at?: string | null;
}

/**
 * Whether Monabright AI has paused this agent's texting. Read before every
 * text, so a pause takes effect on the very next one.
 */
export async function textingSuspension(db: OrgDb): Promise<{ reason: string } | null> {
  return db.selectOne<{ reason: string }>('texting_suspensions', { active: true });
}

/**
 * Pauses this agent's texting, and nobody else's. Their account, CRM and email
 * carry on, and a lead's STOP is still received and recorded. `by` is the
 * platform admin's user id; the reason is shown to the agent.
 */
export async function suspendTexting(db: OrgDb, reason: string, by: string): Promise<void> {
  if (await textingSuspension(db)) return;
  await db.insert('texting_suspensions', { reason, suspended_by: by });
}

/** Lifts the pause. Follow-ups that were waiting go out on the next run. */
export async function resumeTexting(db: OrgDb, by: string): Promise<void> {
  const row = await db.selectOne<{ id: string }>('texting_suspensions', { active: true });
  if (!row) return;
  await db.update('texting_suspensions', row.id, {
    active: false,
    lifted_by: by,
    lifted_at: new Date().toISOString(),
  });
}

/** Refusals about the person or their address. No later attempt can change one. */
export const FINAL_REFUSALS: readonly RefusalReason[] = ['no_consent', 'opted_out', 'bad_address'];

const QUIET_START_HOUR = 21; // 9pm local
const QUIET_END_HOUR = 8; //   8am local

/** Statuses that actually reached a carrier. Mirrors sms_segments_since(). */
const DISPATCHED = ['sent', 'sending', 'simulated'];

export async function sendSms(deps: SendDeps, msg: OutboundMessage): Promise<SendResult> {
  const { db, provider } = deps;
  const now = deps.now?.() ?? new Date();

  const org = await db.selectOne<OrgRow>('orgs', { id: msg.orgId });
  const contact = await db.selectOne<ContactRow>('contacts', { id: msg.contactId });
  if (!org || !contact) return refuse(db, msg, 'no_consent', now);

  // 0. Paused by us. Before everything else: nothing about this message can
  //    make it sendable while its sender is suspended.
  if (await textingSuspension(db)) return refuse(db, msg, 'texting_suspended', now);

  // 1. Carrier registration. No approved campaign, no traffic.
  //
  //    Read from the org rather than asked of the registrar, and the
  //    difference matters once a real carrier is behind this. Asking per
  //    message is an API call per message, and it makes an outage at the
  //    registrar into an outage in sending. The status is fetched when a
  //    registration is submitted or refreshed, written to the org by
  //    advanceRegistration(), and read from here.
  if (org.campaign_status !== 'approved') return refuse(db, msg, 'campaign_not_approved', now);

  // 2. Consent on record for this channel and kind.
  if (!(await hasConsent(db, msg.contactId, 'sms', msg.kind))) {
    return refuse(db, msg, 'no_consent', now);
  }

  // 3. STOP takes precedence over everything, including transactional.
  if (await hasOptedOut(db, msg.contactId)) return refuse(db, msg, 'opted_out', now);

  // 4. Quiet hours in the contact's timezone, not the server's.
  if (inQuietHours(now, contact.timezone)) return refuse(db, msg, 'quiet_hours', now);

  // 5. Sending limits for this org's brand tier. Sole proprietors are capped
  //    hard, so this is a real constraint and not a formality.
  const cap = await checkCaps(db, org.brand_tier, msg, now);
  if (cap) return refuse(db, msg, cap, now);

  // Reserve the idempotency key BEFORE dispatch. The unique index on
  // (org_id, idempotency_key) is what makes a redeploy mid-sequence safe:
  // a duplicate attempt loses the insert and never reaches the carrier.
  let messageId: string;
  try {
    const row = await db.insert('messages', {
      contact_id: msg.contactId,
      channel: 'sms',
      direction: 'out',
      body: msg.body,
      status: 'sending',
      segments: segmentCount(msg.body),
      idempotency_key: msg.idempotencyKey,
    });
    messageId = row.id;
  } catch (err) {
    if (isUniqueViolation(err)) return priorAttempt(db, msg.idempotencyKey, now);
    throw err;
  }

  const result = await dispatch(db, messageId, () => provider.send(msg));
  // They said STOP to the carrier and it never reached us. Written down the
  // same way, so the gate stops email to them as well.
  if (result.status === 'refused' && result.reason === 'opted_out') {
    await db.insert('messages', {
      contact_id: msg.contactId,
      channel: 'sms',
      direction: 'in',
      body: 'STOP (reported by the carrier)',
      status: 'received',
      segments: 1,
    });
  }
  return result;
}

/** How long a message at "sending" is taken to be on its way in another run. */
const IN_FLIGHT_MINUTES = 10;

/**
 * What became of a message whose key is already taken.
 *
 * Gone is gone: the answer is the first attempt's, so the follow-up moves on.
 * This used to say "rate limited" whatever had happened, and a follow-up whose
 * message had already been sent asked for it again every five minutes for ever.
 *
 * One still at "sending" after ten minutes got no answer, or the run ended
 * before it was written down. It may have gone, and it is not sent twice.
 */
async function priorAttempt(db: OrgDb, key: string, now: Date): Promise<SendResult> {
  const prior = await db.selectOne<{ status: string; provider_id: string | null; created_at: string }>('messages', {
    idempotency_key: key,
  });
  const onItsWay =
    prior?.status === 'sending' &&
    now.getTime() - new Date(prior.created_at).getTime() < IN_FLIGHT_MINUTES * 60_000;
  if (!prior || onItsWay) return { status: 'refused', reason: 'rate_limited' };
  return { status: prior.status === 'simulated' ? 'simulated' : 'sent', providerId: prior.provider_id ?? '' };
}

/**
 * Hands a reserved message over, and writes down what came of it.
 *
 * A failure is an answer, never a throw: one lead's bad number used to end the
 * run for every other lead due with it, and leave its own message at "sending"
 * with the key taken. A message that certainly did not go gives its key back,
 * so it can be sent later. One nobody can be sure of keeps it.
 */
async function dispatch(
  db: OrgDb,
  messageId: string,
  send: () => Promise<{ providerId: string; simulated: boolean }>,
): Promise<SendResult> {
  let went: { providerId: string; simulated: boolean };
  try {
    went = await send();
  } catch (err) {
    const why = notSentReason(err);
    // The message's id and nothing from the error: Twilio quotes the number.
    console.error(`message ${messageId}: ${why ?? 'no answer, so it may have gone'}`);
    await db.update('messages', messageId, {
      delivery_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
      ...(why ? { status: 'refused', refused_reason: why, idempotency_key: null } : {}),
    });
    return { status: 'refused', reason: why ?? 'send_failed' };
  }

  const { providerId, simulated } = went;
  await db.update('messages', messageId, {
    status: simulated ? 'simulated' : 'sent',
    provider_id: providerId,
  });
  return simulated ? { status: 'simulated', providerId } : { status: 'sent', providerId };
}

/** Latest consent row wins. The log is append-only, so this is the truth. */
export async function hasConsent(
  db: OrgDb,
  contactId: string,
  channel: 'sms' | 'email',
  kind: 'marketing' | 'transactional',
): Promise<boolean> {
  const { data, error } = await db
    .scoped('consents', 'granted')
    .match({ contact_id: contactId, channel, kind })
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`consent lookup: ${error.message}`);
  // The client is untyped, so narrow the single selected column here.
  return (data as { granted: boolean } | null)?.granted === true;
}

export async function hasOptedOut(db: OrgDb, contactId: string): Promise<boolean> {
  const { count, error } = await db
    .scoped('messages', 'id', { count: 'exact', head: true })
    .match({ contact_id: contactId, direction: 'in' })
    .ilike('body', 'stop%');
  if (error) throw new Error(`opt-out lookup: ${error.message}`);
  return (count ?? 0) > 0;
}

/** Everyone who has said STOP, by the rule the gate uses, for the screens that list leads. */
export async function optedOutContacts(db: OrgDb): Promise<Set<string>> {
  const { data, error } = await db.scoped('messages', 'contact_id').match({ direction: 'in' }).ilike('body', 'stop%');
  if (error) throw new Error(`opt-out list: ${error.message}`);
  return new Set(((data ?? []) as unknown as { contact_id: string }[]).map((m) => m.contact_id));
}

/** 9pm–8am in the contact's own timezone. */
export function inQuietHours(now: Date, timezone: string): boolean {
  let hour: number;
  try {
    hour = Number(
      new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: timezone })
        .format(now),
    );
  } catch {
    // Unknown timezone: be conservative and use the contact-safe default.
    hour = Number(
      new Intl.DateTimeFormat('en-US', { hour: 'numeric', hour12: false, timeZone: 'America/New_York' })
        .format(now),
    );
  }
  return hour >= QUIET_START_HOUR || hour < QUIET_END_HOUR;
}

/**
 * Daily segment cap and per-minute pacing.
 *
 * One indexed count over today's rows. Cheap, and the numbers involved are
 * small by construction — a sole proprietor cannot exceed 3,000 segments.
 */
async function checkCaps(
  db: OrgDb,
  tier: BrandTier,
  msg: OutboundMessage,
  now: Date,
): Promise<RefusalReason | null> {
  const limits = LIMITS[tier];
  if (limits.segmentsPerDay === 0) return 'campaign_not_approved';

  const dayStart = new Date(now);
  dayStart.setUTCHours(0, 0, 0, 0);

  // Segments, not rows. The ceiling is a segment budget, so counting messages
  // here let a sole proprietor send two-segment messages at roughly twice
  // their legal daily volume — silently, which is the worst way to fail.
  // Summed in the database: this runs before every single send.
  const sentToday = Number(
    await db.rpcForOrg<number>('sms_segments_since', { p_since: dayStart.toISOString() }),
  );
  if (sentToday + segmentCount(msg.body) > limits.segmentsPerDay) return 'daily_cap_reached';

  // Per-minute pacing. This one IS a row count: the carrier limit is messages,
  // not segments. By the minute and not the second, because a whole run shares
  // one clock: counted over the last second, everything the run had already
  // sent was in the window, so each run sent one text and put the rest off for
  // five minutes. A holiday text to 300 people would have taken two days.
  // Twilio holds what is over the campaign's per-second rate in its own queue.
  const aMinuteAgo = new Date(now.getTime() - 60_000).toISOString();
  const { count: recent, error } = await db
    .scoped('messages', 'id', { count: 'exact', head: true })
    .match({ channel: 'sms', direction: 'out' })
    .in('status', DISPATCHED)
    .gte('created_at', aMinuteAgo);
  if (error) throw new Error(`pacing lookup: ${error.message}`);
  if ((recent ?? 0) >= limits.perMinuteAtt) return 'rate_limited';

  return null;
}

/**
 * A message refused again for the same reason keeps its one row, dated by the
 * last try.
 *
 * Every lead of an agent waiting on the carriers is tried hourly for one to
 * three weeks. A row each time was 6,500 rows for eight test follow-ups, and
 * would have filled the database in the first month of real agents.
 */
async function stillRefused(
  db: OrgDb,
  same: { contact_id: string; channel: string; audience: string; refused_reason: RefusalReason },
  body: string,
  now: Date,
): Promise<boolean> {
  const { data, error } = await db
    .scoped('messages', 'id, body')
    .match({ ...same, direction: 'out', status: 'refused' })
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw new Error(`refusal lookup: ${error.message}`);
  const row = ((data ?? []) as unknown as { id: string; body: string }[]).find((m) => m.body === body);
  if (!row) return false;
  await db.update('messages', row.id, { created_at: now.toISOString() });
  return true;
}

/** A refusal is a row, not a thrown error. Visible, countable, explainable. */
async function refuse(
  db: OrgDb,
  msg: OutboundMessage,
  reason: RefusalReason,
  now: Date,
  channel: 'sms' | 'email' = 'sms',
): Promise<SendResult> {
  const same = { contact_id: msg.contactId, channel, audience: 'contact', refused_reason: reason };
  if (await stillRefused(db, same, msg.body, now)) return { status: 'refused', reason };
  await db.insert('messages', {
    contact_id: msg.contactId,
    audience: 'contact',
    channel,
    direction: 'out',
    body: msg.body,
    status: 'refused',
    // Segments are a carrier billing unit. An email has none, and counting
    // one would put email traffic against the SMS daily cap.
    segments: channel === 'sms' ? segmentCount(msg.body) : 0,
    refused_reason: reason,
  });
  return { status: 'refused', reason };
}

/**
 * The email path.
 *
 * Same chokepoint, deliberately different gate, because the rules genuinely
 * differ and pretending otherwise would be its own bug:
 *
 *   - **No campaign check.** A2P 10DLC is a carrier registration for text
 *     messages. Email has no such thing, so blocking email on
 *     campaign_not_approved would leave an agent unable to send anything for
 *     the one to three weeks the carriers take.
 *
 *   - **No segment cap and no pacing.** Both are SMS billing
 *     concepts. Email volume is bounded by the email vendor, not by us, and
 *     inventing a number here would be a limit nobody can justify.
 *
 *   - **No quiet hours.** An email arriving at 10pm sits in an inbox. A text
 *     arriving at 10pm wakes someone up, which is why that rule exists.
 *
 * What does carry over is everything about the person: consent recorded for
 * the email channel specifically, STOP, and the idempotency key that makes a
 * redeploy mid-sequence safe.
 */
export async function sendEmail(deps: SendDeps, msg: OutboundMessage): Promise<SendResult> {
  const { db, provider } = deps;
  const now = deps.now?.() ?? new Date();

  const contact = await db.selectOne<ContactRow>('contacts', { id: msg.contactId });
  if (!contact) return refuse(db, msg, 'no_consent', now, 'email');

  // Consent for THIS channel. Someone who agreed to texts did not agree to
  // email, and the consent rows are written per channel for exactly this.
  if (!(await hasConsent(db, msg.contactId, 'email', msg.kind))) {
    return refuse(db, msg, 'no_consent', now, 'email');
  }

  // STOP is the person saying stop. They said it on one channel; honouring it
  // on both is the reading that cannot be complained about.
  if (await hasOptedOut(db, msg.contactId)) return refuse(db, msg, 'opted_out', now, 'email');

  // No email service behind this deployment yet: it waits, the way a text
  // waits for its campaign. It never goes to the text carrier instead.
  const viaEmail = provider.sendEmail?.bind(provider);
  if (!viaEmail) return refuse(db, msg, 'send_failed', now, 'email');

  let messageId: string;
  try {
    const row = await db.insert('messages', {
      contact_id: msg.contactId,
      channel: 'email',
      direction: 'out',
      body: msg.body,
      status: 'sending',
      segments: 0,
      idempotency_key: msg.idempotencyKey,
    });
    messageId = row.id;
  } catch (err) {
    if (isUniqueViolation(err)) return priorAttempt(db, msg.idempotencyKey, now);
    throw err;
  }

  return dispatch(db, messageId, () => viaEmail(msg));
}

/**
 * The internal text to the owner.
 *
 * A third gate, for the same reason email has its own: the rules differ, and
 * pretending they are the same would be a bug either way round. What changes
 * is that the recipient is the account holder rather than a consumer.
 *
 *   - **No consent lookup.** Consent rows are per contact, and the owner is
 *     not a contact — they are the business. What stands in for it is
 *     `notification_settings`: a row exists because a build created one from
 *     a phone number the owner confirmed as theirs, and `enabled` is their
 *     switch. No settings, no alerts. That is stricter than a default-on
 *     flag, not looser.
 *
 *   - **STOP is still absolute.** The carrier requires it and it does not
 *     matter that this is the owner's own system. `opted_out_at` is deliberately
 *     separate from `enabled`, and a build may set `enabled` but never clear an
 *     opt-out — a withdrawal is not ours to undo.
 *
 *   - **The campaign check stays.** An alert is ordinary A2P traffic over the
 *     same 10DLC number: sending it unregistered gets that number filtered,
 *     which damages the client's actual campaign to protect a convenience.
 *     Until the campaign is approved the alert goes to the agent's own email
 *     instead, the same as the messages to their leads.
 *
 *   - **Quiet hours are the owner's own call**, in the owner's zone rather
 *     than the contact's. The whole argument for the internal text is that it
 *     lands when the agent can act on it, so an owner may switch the window
 *     off — and it is on until they do.
 *
 *   - **Segments count.** These are real messages on the same number, and
 *     leaving them out of the daily total would mean a cap that quietly is not
 *     the cap.
 */
export async function notifyOwner(deps: SendDeps, alert: OwnerAlert): Promise<SendResult> {
  const { db, provider } = deps;
  const now = deps.now?.() ?? new Date();

  const settings = await db.selectOne<NotificationSettingsRow>('notification_settings', {
    org_id: alert.orgId,
  });
  if (!settings || !settings.enabled) {
    return refuseAlert(db, alert, 'notifications_off', now);
  }
  if (settings.opted_out_at) return refuseAlert(db, alert, 'opted_out', now);
  // Not agreed to in the app yet: the same as alerts being off. The lead's
  // follow-up carries on; only the nudge to the agent is skipped.
  if (!settings.consent_at) return refuseAlert(db, alert, 'notifications_off', now);

  // Alerts leave from the agent's own number, so a pause covers them too.
  if (await textingSuspension(db)) return refuseAlert(db, alert, 'texting_suspended', now);

  const org = await db.selectOne<OrgRow>('orgs', { id: alert.orgId });
  if (org?.campaign_status !== 'approved') {
    return alertByEmail(deps, alert, org?.contact_email ?? null, now);
  }

  if (settings.quiet_hours && inQuietHours(now, settings.timezone)) {
    return refuseAlert(db, alert, 'quiet_hours', now);
  }

  const cap = await checkCaps(
    db,
    org?.brand_tier ?? 'unregistered',
    { ...alert, to: settings.phone, kind: 'transactional' } as OutboundMessage,
    now,
  );
  if (cap) return refuseAlert(db, alert, cap, now);

  let messageId: string;
  try {
    const row = await db.insert('messages', {
      // Who it is ABOUT. The alert is useless without it — "someone replied"
      // is not a message anyone can act on.
      contact_id: alert.contactId,
      audience: 'owner',
      channel: 'sms',
      direction: 'out',
      body: alert.body,
      status: 'sending',
      segments: segmentCount(alert.body),
      idempotency_key: alert.idempotencyKey,
    });
    messageId = row.id;
  } catch (err) {
    if (isUniqueViolation(err)) return priorAttempt(db, alert.idempotencyKey, now);
    throw err;
  }

  const result = await dispatch(db, messageId, () =>
    provider.send({
      orgId: alert.orgId,
      contactId: alert.contactId,
      to: settings.phone,
      body: alert.body,
      kind: 'transactional',
      idempotencyKey: alert.idempotencyKey,
    }),
  );
  // The agent's own STOP, heard from the carrier. Theirs, not the lead's.
  if (result.status === 'refused' && result.reason === 'opted_out') {
    await db.update('notification_settings', settings.id, { opted_out_at: now.toISOString() });
  }
  return result;
}

/**
 * The alert as an email to the agent, for while their texts are not approved.
 * With no address or no email service it is a refusal, and the runner goes on
 * to the lead's next message rather than holding it behind this.
 */
async function alertByEmail(deps: SendDeps, alert: OwnerAlert, to: string | null, now: Date): Promise<SendResult> {
  const { db, provider } = deps;
  const viaEmail = provider.sendNotice?.bind(provider);
  if (!viaEmail || !to) return refuseAlert(db, alert, 'campaign_not_approved', now);

  let messageId: string;
  try {
    const row = await db.insert('messages', {
      contact_id: alert.contactId,
      audience: 'owner',
      channel: 'email',
      direction: 'out',
      body: alert.body,
      status: 'sending',
      segments: 0,
      idempotency_key: alert.idempotencyKey,
    });
    messageId = row.id;
  } catch (err) {
    if (isUniqueViolation(err)) return priorAttempt(db, alert.idempotencyKey, now);
    throw err;
  }
  return dispatch(db, messageId, () => viaEmail({ ...alert, to }));
}

/** A refused alert is recorded like any other refusal. Never a silent drop. */
async function refuseAlert(
  db: OrgDb,
  alert: OwnerAlert,
  reason: RefusalReason,
  now: Date,
): Promise<SendResult> {
  const same = { contact_id: alert.contactId, channel: 'sms', audience: 'owner', refused_reason: reason };
  if (await stillRefused(db, same, alert.body, now)) return { status: 'refused', reason };
  await db.insert('messages', {
    contact_id: alert.contactId,
    audience: 'owner',
    channel: 'sms',
    direction: 'out',
    body: alert.body,
    status: 'refused',
    segments: segmentCount(alert.body),
    refused_reason: reason,
  });
  return { status: 'refused', reason };
}

function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && String((err as Error).message).includes('duplicate key');
}
