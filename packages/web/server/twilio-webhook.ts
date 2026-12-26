import { createHmac, timingSafeEqual } from 'node:crypto';
import { orgForMessagingService, orgForTwilioAccount, withOrg } from '@monabright/db';
import { messageProvider, recordInbound, webhookToken } from '@monabright/messaging';
import type { Reply } from './routes.js';

/**
 * Twilio calling in: a text from a lead, or news of one we sent.
 *
 * One address each for the whole deployment, set on every Messaging Service:
 *
 *   /api/twilio/sms     a lead replied, asked for HELP, or sent STOP
 *   /api/twilio/status  a text we sent was delivered, or was not
 *
 * Anyone can post to a public URL, and the inbound one can opt a person out
 * and stop their follow-up, so nothing is believed until the signature checks
 * out: Twilio signs every request with the account's auth token, and a request
 * without a valid signature is refused before anything is read.
 *
 * Each agent's number is in their own Twilio sub-account, and Twilio signs
 * what comes from it with that sub-account's token, not ours. So the account a
 * request names is looked up first: our own, or a sub-account on one of our
 * registrations, whose token is read from Twilio. Any other account is refused
 * without asking Twilio anything.
 */

const TWIML_EMPTY = '<?xml version="1.0" encoding="UTF-8"?><Response></Response>';
const twiml = (status = 200): Reply => ({ status, text: TWIML_EMPTY, headers: { 'content-type': 'text/xml' } });

/**
 * Twilio's signature: HMAC-SHA1 over the URL it called with every POST
 * parameter appended, sorted by name, keyed with the auth token, in base64.
 */
export function twilioSignature(authToken: string, url: string, params: Record<string, string>): string {
  const data = url + Object.keys(params).sort().map((k) => k + params[k]).join('');
  return createHmac('sha1', authToken).update(Buffer.from(data, 'utf8')).digest('base64');
}

/**
 * The addresses Twilio may have been given for this path. The configured
 * public address first, then the host the request arrived at: Twilio signs the
 * URL it was configured with, and either may be the one it was given.
 */
function candidateUrls(path: string, headers: Record<string, unknown>): string[] {
  const urls: string[] = [];
  const base = process.env.PUBLIC_BASE_URL?.trim().replace(/\/+$/, '');
  if (base) urls.push(`${base}${path}`);
  const host = String(headers['x-forwarded-host'] ?? headers['host'] ?? '').split(',')[0]!.trim();
  if (host) urls.push(`https://${host}${path}`);
  return [...new Set(urls)];
}

function stringParams(body: unknown): Record<string, string> {
  const params: Record<string, string> = {};
  if (body && typeof body === 'object') {
    for (const [k, v] of Object.entries(body as Record<string, unknown>)) {
      if (v !== undefined && v !== null) params[k] = String(v);
    }
  }
  return params;
}

/** True when the request carries a signature made with the given auth token (ours by default). */
export function signedByTwilio(
  path: string,
  params: Record<string, string>,
  headers: Record<string, unknown>,
  token: string | null | undefined = process.env.TWILIO_AUTH_TOKEN,
): boolean {
  const given = String(headers['x-twilio-signature'] ?? '');
  if (!token || !given) return false;
  const a = Buffer.from(given);
  return candidateUrls(path, headers).some((url) => {
    const b = Buffer.from(twilioSignature(token, url, params));
    return a.length === b.length && timingSafeEqual(a, b);
  });
}

/**
 * Signed by the account it names, and that account is ours or one of our
 * agents'. Returns the org the request is about, or why it was refused.
 *
 * The org comes from the Messaging Service; when the request came from a
 * sub-account, that sub-account has to be the same org's, so a signature good
 * for one agent's account can never speak for another agent's service.
 */
export async function verifiedOrg(
  path: string,
  params: Record<string, string>,
  headers: Record<string, unknown>,
  deps: {
    tokenFor?: (accountSid: string | undefined) => Promise<string | null>;
    orgForService?: (sid: string) => Promise<string | null>;
    orgForAccount?: (sid: string) => Promise<string | null>;
  } = {},
): Promise<{ ok: true; orgId: string | null } | { ok: false }> {
  const tokenFor = deps.tokenFor ?? webhookToken;
  const orgForService = deps.orgForService ?? orgForMessagingService;
  const orgForAccount = deps.orgForAccount ?? orgForTwilioAccount;

  const accountSid = params.AccountSid;
  const token = await tokenFor(accountSid);
  if (!signedByTwilio(path, params, headers, token)) return { ok: false };

  const orgId = await orgForService(params.MessagingServiceSid ?? '');
  const ours = !accountSid || accountSid === process.env.TWILIO_ACCOUNT_SID;
  if (orgId && !ours && (await orgForAccount(accountSid)) !== orgId) {
    console.error(`twilio webhook: service ${params.MessagingServiceSid} is not in account ${accountSid}`);
    return { ok: true, orgId: null };
  }
  return { ok: true, orgId };
}

/** A lead's text. Always answered with empty TwiML: Twilio replies to HELP and STOP itself. */
export async function inboundSms(path: string, body: unknown, headers: Record<string, unknown>): Promise<Reply> {
  const params = stringParams(body);
  const verified = await verifiedOrg(path, params, headers);
  if (!verified.ok) return { status: 403, body: { error: 'Not signed by Twilio.' } };

  const orgId = verified.orgId;
  if (!orgId) {
    console.error(`inbound text on ${params.MessagingServiceSid || 'no messaging service'}: no account uses it`);
    return twiml();
  }

  const outcome = await withOrg(orgId, (db) =>
    recordInbound(db, { provider: messageProvider() }, {
      from: params.From ?? '',
      body: params.Body ?? '',
      messageSid: params.MessageSid ?? params.SmsSid ?? '',
      optOutType: params.OptOutType,
    }),
  );
  if (!outcome.recorded) console.error(`inbound text ${params.MessageSid}: ${outcome.skipped}`);
  return twiml();
}

/** Delivery news for a text we sent: delivered, undelivered or failed. */
export async function deliveryStatus(path: string, body: unknown, headers: Record<string, unknown>): Promise<Reply> {
  const params = stringParams(body);
  const verified = await verifiedOrg(path, params, headers);
  if (!verified.ok) return { status: 403, body: { error: 'Not signed by Twilio.' } };

  const status = (params.MessageStatus ?? params.SmsStatus ?? '').toLowerCase();
  const orgId = verified.orgId;
  if (!orgId || !params.MessageSid || !status) return { status: 200, body: { ok: true } };

  await withOrg(orgId, async (db) => {
    const message = await db.selectOne<{ id: string }>('messages', { provider_id: params.MessageSid, direction: 'out' });
    if (!message) return;
    // Its own columns: `status` is what the daily cap counts, and a text that
    // was sent counts against it whatever happened to it afterwards.
    await db.update('messages', message.id, {
      delivery_status: status,
      delivery_error: params.ErrorCode ? `Twilio ${params.ErrorCode}` : null,
    });
  });
  return { status: 200, body: { ok: true } };
}
