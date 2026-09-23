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
}

interface ContactRow {
  phone: string | null;
  timezone: string;
}

interface NotificationSettingsRow {
  phone: string;
  enabled: boolean;
  timezone: string;
  quiet_hours: boolean;
  opted_out_at: string | null;
}

const QUIET_START_HOUR = 21; // 9pm local
const QUIET_END_HOUR = 8; //   8am local

/** Statuses that actually reached a carrier. Mirrors sms_segments_since(). */
const DISPATCHED = ['sent', 'sending', 'simulated'];

export async function sendSms(deps: SendDeps, msg: OutboundMessage): Promise<SendResult> {
  const { db, provider } = deps;
  const now = deps.now?.() ?? new Date();

  const org = await db.selectOne<OrgRow>('orgs', { id: msg.orgId });
  const contact = await db.selectOne<ContactRow>('contacts', { id: msg.contactId });
  if (!org || !contact) return refuse(db, msg, 'no_consent');

  // 1. Carrier registration. No approved campaign, no traffic.
  //
  //    Read from the org rather than asked of the registrar, and the
  //    difference matters once a real carrier is behind this. Asking per
  //    message is an API call per message, and it makes an outage at the
  //    registrar into an outage in sending. The status is fetched when a
  //    registration is submitted or refreshed, written to the org by
  //    submitRegistration(), and read from here.
  if (org.campaign_status !== 'approved') return refuse(db, msg, 'campaign_not_approved');

  // 2. Consent on record for this channel and kind.
  if (!(await hasConsent(db, msg.contactId, 'sms', msg.kind))) {
    return refuse(db, msg, 'no_consent');
  }

  // 3. STOP takes precedence over everything, including transactional.
  if (await hasOptedOut(db, msg.contactId)) return refuse(db, msg, 'opted_out');

  // 4. Quiet hours in the contact's timezone, not the server's.
  if (inQuietHours(now, contact.timezone)) return refuse(db, msg, 'quiet_hours');

  // 5. Sending limits for this org's brand tier. Sole proprietors are capped
  //    hard, so this is a real constraint and not a formality.
  const cap = await checkCaps(db, org.brand_tier, msg, now);
  if (cap) return refuse(db, msg, cap);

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
    if (isUniqueViolation(err)) return { status: 'refused', reason: 'rate_limited' };
    throw err;
  }

  const { providerId, simulated } = await provider.send(msg);
  await db.update('messages', messageId, {
    status: simulated ? 'simulated' : 'sent',
    provider_id: providerId,
  });

  return simulated ? { status: 'simulated', providerId } : { status: 'sent', providerId };
}

/** Latest consent row wins. The log is append-only, so this is the truth. */
async function hasConsent(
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

async function hasOptedOut(db: OrgDb, contactId: string): Promise<boolean> {
  const { count, error } = await db
    .scoped('messages', 'id', { count: 'exact', head: true })
    .match({ contact_id: contactId, direction: 'in' })
    .ilike('body', 'stop%');
  if (error) throw new Error(`opt-out lookup: ${error.message}`);
  return (count ?? 0) > 0;
}

/** 9pm–8am in the contact's own timezone. */
function inQuietHours(now: Date, timezone: string): boolean {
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
 * Daily segment cap and per-second pacing.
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

  // Per-second pacing. This one IS a row count: the carrier limit is one
  // message per second, not one segment. The runner spaces work out; this is
  // the backstop that catches a burst the runner did not.
  const oneSecondAgo = new Date(now.getTime() - 1000).toISOString();
  const { count: recent, error } = await db
    .scoped('messages', 'id', { count: 'exact', head: true })
    .match({ channel: 'sms', direction: 'out' })
    .in('status', DISPATCHED)
    .gte('created_at', oneSecondAgo);
  if (error) throw new Error(`pacing lookup: ${error.message}`);
  if ((recent ?? 0) >= limits.perSecond) return 'rate_limited';

  return null;
}

/** A refusal is a row, not a thrown error. Visible, countable, explainable. */
async function refuse(
  db: OrgDb,
  msg: OutboundMessage,
  reason: RefusalReason,
  channel: 'sms' | 'email' = 'sms',
): Promise<SendResult> {
  await db.insert('messages', {
    contact_id: msg.contactId,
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
 *   - **No segment cap and no per-second pacing.** Both are SMS billing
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

  const contact = await db.selectOne<ContactRow>('contacts', { id: msg.contactId });
  if (!contact) return refuse(db, msg, 'no_consent', 'email');

  // Consent for THIS channel. Someone who agreed to texts did not agree to
  // email, and the consent rows are written per channel for exactly this.
  if (!(await hasConsent(db, msg.contactId, 'email', msg.kind))) {
    return refuse(db, msg, 'no_consent', 'email');
  }

  // STOP is the person saying stop. They said it on one channel; honouring it
  // on both is the reading that cannot be complained about.
  if (await hasOptedOut(db, msg.contactId)) return refuse(db, msg, 'opted_out', 'email');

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
    if (isUniqueViolation(err)) return { status: 'refused', reason: 'rate_limited' };
    throw err;
  }

  // A provider with no email path simulates through its SMS one rather than
  // throwing — LogProvider is the case, and an unsent email should look like
  // an unsent email, not an outage.
  const dispatch = provider.sendEmail?.bind(provider) ?? provider.send.bind(provider);
  const { providerId, simulated } = await dispatch(msg);
  await db.update('messages', messageId, {
    status: simulated ? 'simulated' : 'sent',
    provider_id: providerId,
  });

  return simulated ? { status: 'simulated', providerId } : { status: 'sent', providerId };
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
 *   - **The campaign check stays.** This is the tempting one to drop, because
 *     an unregistered org then cannot even alert its own owner. It stays
 *     because an alert is ordinary A2P traffic over the same 10DLC number:
 *     sending it unregistered gets that number filtered, which damages the
 *     client's actual campaign to protect a convenience.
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
    return refuseAlert(db, alert, 'notifications_off');
  }
  if (settings.opted_out_at) return refuseAlert(db, alert, 'opted_out');

  const org = await db.selectOne<OrgRow>('orgs', { id: alert.orgId });
  if (org?.campaign_status !== 'approved') {
    return refuseAlert(db, alert, 'campaign_not_approved');
  }

  if (settings.quiet_hours && inQuietHours(now, settings.timezone)) {
    return refuseAlert(db, alert, 'quiet_hours');
  }

  const cap = await checkCaps(
    db,
    org?.brand_tier ?? 'unregistered',
    { ...alert, to: settings.phone, kind: 'transactional' } as OutboundMessage,
    now,
  );
  if (cap) return refuseAlert(db, alert, cap);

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
    if (isUniqueViolation(err)) return { status: 'refused', reason: 'rate_limited' };
    throw err;
  }

  const { providerId, simulated } = await provider.send({
    orgId: alert.orgId,
    contactId: alert.contactId,
    to: settings.phone,
    body: alert.body,
    kind: 'transactional',
    idempotencyKey: alert.idempotencyKey,
  });
  await db.update('messages', messageId, {
    status: simulated ? 'simulated' : 'sent',
    provider_id: providerId,
  });

  return simulated ? { status: 'simulated', providerId } : { status: 'sent', providerId };
}

/** A refused alert is recorded like any other refusal. Never a silent drop. */
async function refuseAlert(
  db: OrgDb,
  alert: OwnerAlert,
  reason: RefusalReason,
): Promise<SendResult> {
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
