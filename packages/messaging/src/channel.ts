import type { OrgDb } from '@monabright/db';
import { looksLikeEmail } from './providers/resend.js';
import { hasConsent, hasOptedOut, textingSuspension } from './send.js';

/**
 * Text or email, for one message to one person.
 *
 * The system decides this, never the agent. A message written as a text goes
 * as a text when it can: the agent's registration is approved, there is a
 * number, and the person agreed to texts. When it cannot and they agreed to
 * email, the same words go by email. The client chose this for the one to
 * three weeks a registration takes.
 *
 * It only chooses the way. Whether the message may go at all is still decided
 * by sendSms and sendEmail, which check consent and STOP themselves.
 */
export async function channelFor(
  db: OrgDb,
  contact: { id: string; phone: string | null; email: string | null },
  kind: 'marketing' | 'transactional',
): Promise<'sms' | 'email'> {
  // First, and without a query: most of the time this settles it.
  if (!looksLikeEmail(contact.email)) return 'sms';
  // Paused by us. Going round that by email would make the pause mean nothing.
  if (await textingSuspension(db)) return 'sms';

  const org = await db.selectOne<{ campaign_status: string }>('orgs', { id: db.orgId });
  if (org?.campaign_status === 'approved' && contact.phone && (await hasConsent(db, contact.id, 'sms', kind))) {
    return 'sms';
  }
  if (!(await hasConsent(db, contact.id, 'email', kind))) return 'sms';
  return (await hasOptedOut(db, contact.id)) ? 'sms' : 'email';
}

const STOP_LINE = /\s*(?:Reply|Text)\s+(?:HELP for help,?\s*(?:or\s+)?)?STOP to (?:opt[\s-]?out|unsubscribe|stop|end|cancel)\.?/gi;

/** A text's words as an email: the email carries its own unsubscribe link. */
export function withoutStopLine(body: string): string {
  return body.replace(STOP_LINE, '').trim();
}

/**
 * The opt-out line, on the first text somebody gets.
 *
 * The opening message of a follow-up carries it. When that one went by email,
 * the first text is a later step that was written without it.
 */
export async function withStopLine(db: OrgDb, contactId: string, body: string): Promise<string> {
  if (/\bSTOP\b/.test(body)) return body;
  const texted = await db.selectMany<{ id: string }>(
    'messages',
    { contact_id: contactId, channel: 'sms', direction: 'out', audience: 'contact', status: 'sent' },
    1,
  );
  return texted.length ? body : `${body.trimEnd()} Reply STOP to opt out.`;
}
