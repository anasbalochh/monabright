import { withOrg } from '@monabright/db';
import type { MessageProvider } from '@monabright/shared';
import { LogProvider } from './log.js';
import { TwilioProvider, type OrgTwilioIds } from './twilio.js';
import { ResendEmail, resendConfigured, unsubscribeSecret, type Sender } from './resend.js';

/**
 * Which provider is in use.
 *
 * One decision, in one place, so nothing above it knows or cares. The rest of
 * the product talks to `MessageProvider` and the checks in sendSms run
 * identically either way — which is the whole reason LogProvider is not a mock.
 *
 * Twilio is chosen only when it is actually configured. The alternative,
 * defaulting to it and failing at the first send, would mean a deployment that
 * looks live and refuses every message.
 */
function textProvider(): MessageProvider {
  const accountSid = process.env.TWILIO_ACCOUNT_SID;
  const authToken = process.env.TWILIO_AUTH_TOKEN;

  if (accountSid && authToken) {
    return new TwilioProvider({
      accountSid,
      authToken,
      resolveOrg: twilioIdsForOrg,
    });
  }

  // LogProvider is not a mock. Every consent, STOP, quiet-hours and cap check
  // runs against it for real; messages record as simulated, and registration
  // goes through the same submit-and-write-back path it does in production.
  return new LogProvider(
    (process.env.CAMPAIGN_STATUS as 'none' | 'pending' | 'approved' | 'rejected') ?? 'none',
  );
}

/** True when a real carrier is behind this. Used to say so on screen. */
export const usingRealCarrier = (): boolean =>
  Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN);

/**
 * This org's Twilio identifiers, from its approved registration.
 *
 * Per org, never one for the deployment. Every client here is their own legal
 * entity, so each has their own brand, campaign and Messaging Service — and
 * sending one client's traffic down another's registration would put the wrong
 * sender on a recipient's phone and describe the wrong programme to the
 * carrier that approved it.
 */
async function twilioIdsForOrg(orgId: string): Promise<OrgTwilioIds | null> {
  return withOrg(orgId, async (db) => {
    const row = await db.selectOne<{
      messaging_service_sid: string | null;
      brand_id: string | null;
      campaign_id: string | null;
      customer_profile_sid: string | null;
    }>('a2p_registrations', { status: 'approved' });

    if (!row) return null;
    return {
      messagingServiceSid: row.messaging_service_sid,
      brandSid: row.brand_id,
      campaignSid: row.campaign_id,
      customerProfileSid: row.customer_profile_sid,
    };
  });
}

/**
 * Text messages from one provider, email from another.
 *
 * Email goes out through Resend as soon as it is configured, independent of
 * whether a text carrier is — the owner asked for everything but Twilio to be
 * real, and there is no reason one should wait for the other.
 */
export function messageProvider(): MessageProvider {
  const base = textProvider();
  if (!resendConfigured()) return base;

  const email = new ResendEmail({
    apiKey: process.env.RESEND_API_KEY!,
    domain: process.env.EMAIL_DOMAIN!,
    publicBaseUrl: process.env.PUBLIC_BASE_URL!,
    secret: unsubscribeSecret(),
    sender: senderForOrg,
  });

  return {
    name: `${base.name}+resend`,
    send: (msg) => base.send(msg),
    sendEmail: (msg) => email.sendEmail(msg),
    campaignStatus: (orgId) => base.campaignStatus(orgId),
    ...(base.submitRegistration ? { submitRegistration: (s: unknown) => base.submitRegistration!(s) } : {}),
    ...(base.registrationStatus
      ? { registrationStatus: (b: string, c: string) => base.registrationStatus!(b, c) }
      : {}),
  };
}

export const sendingRealEmail = (): boolean => resendConfigured();

/** Who an org's emails come from, read from what the owner confirmed. */
async function senderForOrg(orgId: string): Promise<Sender> {
  return withOrg(orgId, async (db) => {
    const org = await db.selectOne<{
      name: string | null;
      legal_name: string | null;
      contact_name: string | null;
      contact_email: string | null;
      address_line1: string | null;
      city: string | null;
      state: string | null;
      postal_code: string | null;
    }>('orgs', { id: orgId });
    const businessName = org?.legal_name || org?.name || 'Our office';
    return {
      displayName: org?.contact_name || businessName,
      replyTo: org?.contact_email ?? null,
      businessName,
      postalAddress: [org?.address_line1, [org?.city, org?.state].filter(Boolean).join(', '), org?.postal_code]
        .filter(Boolean)
        .join(', '),
    };
  });
}
