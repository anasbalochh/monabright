import { createHmac, timingSafeEqual } from 'node:crypto';
import type { OutboundMessage, OwnerNotice } from '@monabright/shared';
import { beforeSending, NotSentError } from '../not-sent.js';

/**
 * Email that actually leaves, through Resend.
 *
 * Sent from the platform's own verified domain, in the owner's name, with
 * replies going to the owner's own inbox:
 *
 *   From:     Sara Mitchell <sara-mitchell@mail.monabright.com>
 *   Reply-To: sara@mitchelllife.com
 *
 * so every client can send from day one without touching DNS. A client with a
 * domain of their own is a later upgrade; nothing here assumes this is the
 * only way.
 *
 * Every email carries the business's name and postal address and a working
 * unsubscribe link, because CAN-SPAM requires all three on commercial email,
 * and a List-Unsubscribe header, which the large inbox providers now expect
 * of bulk senders.
 */

export interface Sender {
  /** The person the lead knows. Shown as the display name. */
  displayName: string;
  /** Where replies go: the owner's own address. */
  replyTo: string | null;
  /** The legal business name and postal address, for the footer. */
  businessName: string;
  postalAddress: string;
}

export interface ResendConfig {
  apiKey: string;
  /** A domain verified in Resend, e.g. mail.monabright.com. */
  domain: string;
  /** Public base URL of the app, for the unsubscribe link. */
  publicBaseUrl: string;
  /** Signs unsubscribe links so one cannot be made up for someone else. */
  secret: string;
  sender(orgId: string): Promise<Sender>;
  fetchImpl?: typeof fetch;
}

export function resendConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_DOMAIN && env.PUBLIC_BASE_URL && unsubscribeSecret(env));
}

export function unsubscribeSecret(env: NodeJS.ProcessEnv = process.env): string {
  return env.INTERNAL_SECRET || env.CRON_SECRET || '';
}

/** contactId.orgId.signature — enough to act on, impossible to forge. */
export function unsubscribeToken(orgId: string, contactId: string, secret: string): string {
  const payload = `${contactId}.${orgId}`;
  const sig = createHmac('sha256', secret).update(payload).digest('base64url').slice(0, 32);
  return `${payload}.${sig}`;
}

export function readUnsubscribeToken(
  token: string,
  secret: string,
): { orgId: string; contactId: string } | null {
  const [contactId, orgId, sig] = token.split('.');
  if (!contactId || !orgId || !sig || !secret) return null;
  const expected = unsubscribeToken(orgId, contactId, secret).split('.')[2]!;
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { orgId, contactId };
}

/** A local part from a name: "Sara Mitchell" -> "sara-mitchell". */
export function localPart(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return slug || 'hello';
}

/**
 * A name as it may stand before an address. "Monabright AI, LLC" unquoted is
 * two senders to a mail server, so the characters that mean something there
 * are left out.
 */
export function fromName(name: string): string {
  return name.replace(/[^\p{L}\p{M}\p{N} .&'’-]+/gu, ' ').replace(/ +/g, ' ').trim() || 'Your agent';
}

export function withFooter(body: string, sender: Sender, unsubscribeUrl: string): string {
  return [
    body.trimEnd(),
    '',
    '—',
    sender.businessName,
    sender.postalAddress,
    `Don't want these emails? Unsubscribe: ${unsubscribeUrl}`,
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

/** Whether the email service would take this as a recipient. */
export function looksLikeEmail(address: string | null | undefined): address is string {
  return /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(address ?? '');
}

export class ResendEmail {
  constructor(private readonly config: ResendConfig) {}

  async sendEmail(msg: OutboundMessage): Promise<{ providerId: string; simulated: boolean }> {
    const sender = await beforeSending(this.config.sender(msg.orgId));
    const base = this.config.publicBaseUrl.replace(/\/+$/, '');
    const unsubscribeUrl = `${base}/u/${unsubscribeToken(msg.orgId, msg.contactId, this.config.secret)}`;
    return this.post(msg.to, msg.idempotencyKey, {
      from: `${fromName(sender.displayName)} <${localPart(sender.displayName)}@${this.config.domain}>`,
      ...(sender.replyTo ? { reply_to: sender.replyTo } : {}),
      subject: msg.subject ?? `A note from ${sender.displayName}`,
      text: withFooter(msg.body, sender, unsubscribeUrl),
      headers: {
        'List-Unsubscribe': `<${unsubscribeUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click',
      },
    });
  }

  /**
   * To the agent, about one of their leads. From Sage, not from the agent to
   * themselves, and with no unsubscribe link: that link is the lead's.
   */
  async sendNotice(notice: OwnerNotice): Promise<{ providerId: string; simulated: boolean }> {
    const base = this.config.publicBaseUrl.replace(/\/+$/, '');
    return this.post(notice.to, notice.idempotencyKey, {
      from: `Sage <no-reply@${this.config.domain}>`,
      subject: 'A lead needs you',
      text: [
        notice.body,
        '',
        `Open your CRM: ${base}`,
        '',
        'This came by email because your texting is not approved yet. You can turn alerts off on your Profile page.',
      ].join('\n'),
    });
  }

  private async post(
    to: string,
    idempotencyKey: string,
    email: Record<string, unknown>,
  ): Promise<{ providerId: string; simulated: boolean }> {
    if (!looksLikeEmail(to)) throw new NotSentError('bad_address', 'That is not an email address.');

    const request = (this.config.fetchImpl ?? fetch)('https://api.resend.com/emails', {
      method: 'POST',
      // Safe to give up on, because it is safe to ask again (below).
      signal: AbortSignal.timeout(15_000),
      headers: {
        authorization: `Bearer ${this.config.apiKey}`,
        'content-type': 'application/json',
        // Resend's own guard against a retried request sending twice.
        'idempotency-key': idempotencyKey,
      },
      body: JSON.stringify({ to: [to], ...email }),
    });
    // No answer is safe to ask again, unlike a text: Resend sends one
    // idempotency key once, however many times it is asked within a day.
    const res = await request.catch((e: unknown) => {
      throw new NotSentError('send_failed', `No answer from Resend: ${e instanceof Error ? e.message : String(e)}`);
    });

    if (!res.ok) {
      // The reason, not the body we sent: that carries a client's details.
      const detail = await res.text().catch(() => '');
      // Its own word for a bad recipient. Anything else (a rate limit, the
      // plan's daily limit, a domain not verified yet) is worth trying again.
      const badRecipient = res.status === 422 && /invalid `?to`?/i.test(detail);
      throw new NotSentError(
        badRecipient ? 'bad_address' : 'send_failed',
        `Resend refused the email (${res.status}): ${detail.slice(0, 200)}`,
      );
    }
    const data = (await res.json()) as { id?: string };
    return { providerId: data.id ?? `resend_${idempotencyKey}`, simulated: false };
  }
}
