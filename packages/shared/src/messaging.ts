import { z } from 'zod';

/**
 * A2P 10DLC sending limits by brand tier.
 *
 * These are product constraints, not paperwork. Most WFG agents are sole
 * proprietors, and that tier is capped hard. The Builder sizes sequences
 * against these numbers and the sender paces against them, so we never
 * provision a system that promises more than it may legally send.
 *
 * Re-verify against carrier rules before launch — these numbers move.
 */
export const BrandTier = z.enum(['unregistered', 'sole_proprietor', 'low_volume_standard', 'standard']);
export type BrandTier = z.infer<typeof BrandTier>;

export interface SendLimits {
  /** Hard ceiling across all carriers, messages per second. Twilio queues to it. */
  perSecond: number;
  /** AT&T is the tightest per-minute limit. What the send gate paces to. */
  perMinuteAtt: number;
  /** T-Mobile daily cap. */
  perDayTmobile: number;
  /** Total segments per day across carriers. A long SMS is 2+ segments. */
  segmentsPerDay: number;
}

export const LIMITS: Record<BrandTier, SendLimits> = {
  unregistered: { perSecond: 0, perMinuteAtt: 0, perDayTmobile: 0, segmentsPerDay: 0 },
  sole_proprietor: { perSecond: 1, perMinuteAtt: 15, perDayTmobile: 1_000, segmentsPerDay: 3_000 },
  // A business with an EIN sending a few thousand texts a day: the cheaper
  // registration most agencies need. Treating it as standard would allow
  // 200,000 segments a day that the carriers would refuse.
  low_volume_standard: { perSecond: 1, perMinuteAtt: 75, perDayTmobile: 2_000, segmentsPerDay: 6_000 },
  // Standard brands are throughput-tiered by trust score. These are
  // conservative floors; raise once the real tier is known per client.
  standard: { perSecond: 10, perMinuteAtt: 240, perDayTmobile: 200_000, segmentsPerDay: 200_000 },
};

// Carriers bill per segment, and a segment is not a character count.
//
// GSM-7 fits 160 septets in a single message, 153 once concatenated. One
// character outside the GSM-7 set — an emoji, a smart quote pasted from Word —
// switches the whole message to UCS-2 and drops it to 70 / 67.
//
// Getting this wrong means either refusing sequences that would have been
// fine, or promising a sole proprietor more messages than their cap allows.
const GSM7_BASIC = new Set<string>([
  ...'@£$¥èéùìòÇØøÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?',
  ...'¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà',
  '\n',
  '\r',
]);

/** In GSM-7, but each costs two septets. */
const GSM7_EXTENDED = new Set<string>([...'^{}[~]|€', '\\']);

export function segmentCount(body: string): number {
  let septets = 0;
  for (const ch of body) {
    if (GSM7_BASIC.has(ch)) septets += 1;
    else if (GSM7_EXTENDED.has(ch)) septets += 2;
    else return ucs2Segments(body);
  }
  return septets <= 160 ? 1 : Math.ceil(septets / 153);
}

/** UCS-2 counts UTF-16 code units, so an emoji is two. */
function ucs2Segments(body: string): number {
  const units = body.length;
  return units <= 70 ? 1 : Math.ceil(units / 67);
}

/**
 * Can this org run this sequence without exceeding its daily ceiling?
 * Called by sequence.create before anything is provisioned.
 */
export function fitsDailyCeiling(
  tier: BrandTier,
  contactsPerDay: number,
  bodies: string[],
): { ok: boolean; projected: number; ceiling: number } {
  const perContact = bodies.reduce((n, b) => n + segmentCount(b), 0);
  const projected = perContact * contactsPerDay;
  const ceiling = LIMITS[tier].segmentsPerDay;
  return { ok: projected <= ceiling, projected, ceiling };
}

export const OutboundMessage = z.object({
  orgId: z.string().uuid(),
  contactId: z.string().uuid(),
  to: z.string().min(5),
  body: z.string().min(1).max(1600),
  /** Email only. An SMS has no subject line and must not carry one. */
  subject: z.string().min(1).max(200).optional(),
  kind: z.enum(['marketing', 'transactional']),
  /** Set by the caller. Makes a redeploy mid-sequence safe. */
  idempotencyKey: z.string().min(1),
});
export type OutboundMessage = z.infer<typeof OutboundMessage>;

export type SendResult =
  | { status: 'sent'; providerId: string }
  | { status: 'simulated'; providerId: string }
  | { status: 'refused'; reason: RefusalReason };

export type RefusalReason =
  | 'campaign_not_approved'
  /** Monabright AI has paused this agent's texting. */
  | 'texting_suspended'
  | 'no_consent'
  | 'opted_out'
  | 'quiet_hours'
  | 'rate_limited'
  | 'daily_cap_reached'
  /** The carrier or email service could not take it just now. Tried again. */
  | 'send_failed'
  /** The number or email address cannot receive it. Never tried again. */
  | 'bad_address'
  /** Owner alerts were never set up, or the owner turned them off. */
  | 'notifications_off';

/**
 * An internal text to the business owner.
 *
 * Its own type rather than an `OutboundMessage` with a flag, because the two
 * differ in what they are allowed to carry. An alert has no `to` — the
 * destination is the org's own notification settings and a caller must not be
 * able to name a different number. It has no `kind` either: an alert to the
 * account holder about their own business is neither marketing nor a
 * transactional message to a consumer, and offering the choice would invite
 * someone to label marketing as transactional to skip a consent check.
 *
 * `contactId` is who the alert is *about*, not who receives it.
 */
export const OwnerAlert = z.object({
  orgId: z.string().uuid(),
  contactId: z.string().uuid(),
  /** Short. This is read on a phone, at a glance, usually while driving. */
  body: z.string().min(1).max(320),
  idempotencyKey: z.string().min(1),
});
export type OwnerAlert = z.infer<typeof OwnerAlert>;

/**
 * An owner alert as an email, for while their registration has no texts yet.
 *
 * Its own type because it is not an OutboundMessage: it goes to the agent and
 * is only about the contact, so nothing on it may be read as writing to them.
 */
export interface OwnerNotice {
  orgId: string;
  contactId: string;
  to: string;
  body: string;
  idempotencyKey: string;
}

/**
 * The wording carriers look for before they approve a campaign.
 *
 * Not decoration, and not legal boilerplate we are guessing at: a campaign is
 * rejected when the opt-in page, the Privacy Policy and the Terms do not carry
 * these, and rejection costs the client one to three weeks of the carriers'
 * time, not ours.
 *
 * This lives in the contract rather than beside either of the two places that
 * need it. `consent.enable` refuses to publish text that is missing a clause,
 * and the generated Privacy Policy and Terms pages are checked against the same
 * list — one definition, so the gate and the pages cannot drift apart.
 */
export const REQUIRED_SMS_CLAUSES: { name: string; test: RegExp }[] = [
  { name: 'STOP to opt out', test: /\bSTOP\b/i },
  { name: 'HELP for help', test: /\bHELP\b/i },
  { name: 'message frequency', test: /message frequency|msg frequency|frequency (may )?var/i },
  {
    name: 'data not sold or shared',
    test: /never (be )?(shared|sold)|not (be )?(shared|sold)|do not sell|do not share/i,
  },
  { name: 'message and data rates', test: /(message and data|msg & data|msg and data) rates/i },
];

/**
 * Consent wording that carries every required clause, written by code.
 *
 * It used to be written by the Builder, and a build was refused at the first
 * step whenever the model left a clause out — seen in production, with the
 * owner told nothing more useful than the list of what was missing. This is
 * compliance boilerplate; nothing about it improves by being generated.
 */
export function compliantConsent(businessName: string): { marketingText: string; transactionalText: string } {
  const who = businessName.trim() || 'us';
  const tail =
    'Message frequency varies. Message and data rates may apply. Reply STOP to opt out, HELP for help. ' +
    'Your mobile number will not be shared or sold to third parties.';
  return {
    marketingText:
      `I agree to receive marketing text messages from ${who} at the number provided. ` +
      `Consent is not a condition of purchase. ${tail}`,
    transactionalText:
      `I agree to receive text messages from ${who} about my enquiry and appointments. ${tail}`,
  };
}

/**
 * What an agent agrees to when they turn on text alerts in the app.
 *
 * These are texts Monabright AI sends to its own users, under its own carrier
 * campaign, so the wording names Monabright AI LLC and links its own website
 * policies, not the agent's.
 */
export const ALERT_TERMS_URL = 'https://monabrightai.com/terms-of-service-page';
export const ALERT_PRIVACY_URL = 'https://monabrightai.com/privacy-policy-page';
export const ALERT_CONSENT_TEXT =
  'I agree to receive text alerts from Monabright AI LLC about my account, such as lead replies and ' +
  'appointment reminders, at the number provided. Message frequency varies. Message and data rates may ' +
  'apply. Reply STOP to opt out, HELP for help. Consent is not a condition of purchase. Your mobile ' +
  'number will not be shared or sold to third parties.';

/**
 * What an agent agrees to when they create their account.
 *
 * Every agent is registered with the carriers under their own business, so the
 * consent of the people they text is theirs to have. This is where they say
 * so, and it is recorded word for word. A change to the wording is a new
 * version, and the agent is asked again before anything more is registered.
 */
export const AGENT_TERMS_VERSION = '2026-12-18';
export const AGENT_TERMS_TEXT =
  'I agree to the Monabright AI LLC Terms of Service and Privacy Policy. I am responsible for the texts ' +
  'and emails sent from my account: I will only contact people who have agreed to hear from me, and I ' +
  'will follow the laws and carrier rules that apply to my messages.';

/** Which required clauses a piece of published wording is missing. */
export function missingSmsClauses(text: string): string[] {
  return REQUIRED_SMS_CLAUSES.filter((c) => !c.test.test(text)).map((c) => c.name);
}

/**
 * The only interface a real carrier integration has to satisfy.
 *
 * `send` is the SMS path and `sendEmail` the email one, because they are
 * different vendors with different rules — Twilio and Resend, a carrier
 * campaign and a verified sending domain. A provider that implements only
 * `send` still works: email falls back to it, which is what LogProvider does.
 */
export interface MessageProvider {
  readonly name: string;
  send(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }>;
  sendEmail?(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }>;
  /** Email to the agent themselves, from Sage. */
  sendNotice?(notice: OwnerNotice): Promise<{ providerId: string; simulated: boolean }>;

  /**
   * What the registrar says about a campaign.
   *
   * Kept on the interface because the registrar is the authority, but NOT
   * consulted on the send path any more — `sendSms` reads `orgs.campaign_status`
   * instead. Two reasons, and both are about a real carrier rather than the
   * log provider: asking per message is an API call per message, and an
   * outage at the registrar would become an outage in sending. The status is
   * fetched when a registration is submitted or refreshed, written to the org,
   * and read from there.
   */
  campaignStatus(orgId: string): Promise<'none' | 'pending' | 'approved' | 'rejected'>;
}

