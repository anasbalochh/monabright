import type { OrgDb } from '@monabright/db';
import type { OutboundMessage, RefusalReason, SendResult } from '@monabright/shared';
import { eachOne } from './each.js';
import { FINAL_REFUSALS, sendSms, type SendDeps } from './send.js';

/**
 * The text a person is owed when they agree to texts.
 *
 * Carriers expect it: a confirmation naming who is texting, how often, that
 * rates may apply, and how to get help or stop. The campaign registration asks
 * for its exact wording, and nothing sent it, so a lead who ticked a box on the
 * form heard nothing until the first follow-up, which carries none of that.
 *
 * It goes out through sendSms like every other text, so it waits for an
 * approved campaign, respects quiet hours and STOP, and is sent once: the
 * idempotency key is per contact.
 */
export function optInConfirmation(business: string): string {
  const who = business.trim() || 'Your agent';
  return (
    `${who}: Thanks, you're subscribed to text messages from us. Msg frequency varies. ` +
    'Msg & data rates may apply. Reply HELP for help, STOP to opt out.'
  );
}

/** How long after agreeing a confirmation is still worth sending. */
const OWED_FOR_DAYS = 30;
/**
 * How long to leave a confirmation that could not go yet: the same hour the
 * runner waits for a step held by quiet hours or a pending campaign.
 */
const RETRY_AFTER_MINUTES = 60;
/** Contacts asked about in one request: their ids go in its address, which has a length limit. */
const LOOKUP = 100;
/** Statuses that mean it went, or is going. */
const GONE = ['sent', 'sending', 'simulated', 'delivered'];

export interface ConsentRow {
  contact_id: string;
  kind: 'marketing' | 'transactional';
  granted: boolean;
  created_at: string;
}

export interface AttemptRow {
  contact_id: string;
  status: string;
  refused_reason: string | null;
  created_at: string;
}

/**
 * Who is owed a confirmation, and under which consent it goes.
 *
 * Pure, so the decision can be tested without a database. A contact is owed
 * one when their latest text consent of either kind is a grant, nothing has
 * gone yet, no refusal has ruled it out for good, and the last try was not in
 * the past hour. The kind is transactional when they gave that, since a
 * confirmation is about their own enquiry, and marketing otherwise.
 */
export function owedConfirmations(
  consents: ConsentRow[],
  attempts: AttemptRow[],
  now: Date,
): { contactId: string; kind: 'marketing' | 'transactional' }[] {
  const latest = new Map<string, ConsentRow>();
  for (const row of [...consents].sort((a, b) => a.created_at.localeCompare(b.created_at))) {
    latest.set(`${row.contact_id}:${row.kind}`, row);
  }

  const retryCutoff = now.getTime() - RETRY_AFTER_MINUTES * 60_000;
  const owed: { contactId: string; kind: 'marketing' | 'transactional' }[] = [];
  const contacts = new Set(consents.map((c) => c.contact_id));

  for (const contactId of contacts) {
    const transactional = latest.get(`${contactId}:transactional`)?.granted === true;
    const marketing = latest.get(`${contactId}:marketing`)?.granted === true;
    if (!transactional && !marketing) continue;

    const tries = attempts.filter((a) => a.contact_id === contactId);
    if (tries.some((a) => GONE.includes(a.status))) continue;
    if (tries.some((a) => FINAL_REFUSALS.includes(a.refused_reason as RefusalReason))) continue;
    if (tries.some((a) => new Date(a.created_at).getTime() > retryCutoff)) continue;

    owed.push({ contactId, kind: transactional ? 'transactional' : 'marketing' });
  }
  return owed;
}

export interface ConfirmDeps extends Omit<SendDeps, 'db'> {
  /** How a message goes out. Defaults to the real gate. */
  send?: (deps: SendDeps, msg: OutboundMessage) => Promise<SendResult>;
}

/**
 * Sends the confirmations this org owes. Returns how many went.
 *
 * Runs at the start of every runner tick, before any follow-up, so a person
 * hears that they are subscribed before they hear anything else.
 */
export async function confirmOptIns(db: OrgDb, deps: ConfirmDeps): Promise<number> {
  const now = deps.now?.() ?? new Date();
  const since = new Date(now.getTime() - OWED_FOR_DAYS * 86_400_000).toISOString();

  const { data: consentData, error: consentError } = await db
    .scoped('consents', 'contact_id, kind, granted, created_at')
    .eq('channel', 'sms')
    .gte('created_at', since)
    // Newest first: past the limit it is the oldest, long since confirmed,
    // that are left out, not the people who agreed this morning.
    .order('created_at', { ascending: false })
    .limit(1000);
  if (consentError) throw new Error(`opt-in lookup: ${consentError.message}`);
  const consents = (consentData ?? []) as unknown as ConsentRow[];
  if (!consents.length) return 0;

  const org = await db.selectOne<{ legal_name: string | null; name: string | null }>('orgs', { id: db.orgId });
  const body = optInConfirmation(org?.legal_name || org?.name || '');

  const ids = [...new Set(consents.map((c) => c.contact_id))];
  const attempts: AttemptRow[] = [];
  for (let i = 0; i < ids.length; i += LOOKUP) {
    const { data, error } = await db
      .scoped('messages', 'contact_id, status, refused_reason, created_at')
      .eq('direction', 'out')
      .eq('body', body)
      .in('contact_id', ids.slice(i, i + LOOKUP));
    if (error) throw new Error(`confirmation lookup: ${error.message}`);
    attempts.push(...((data ?? []) as unknown as AttemptRow[]));
  }

  let sent = 0;
  await eachOne(owedConfirmations(consents, attempts, now), (o) => `opt-in confirmation for ${o.contactId}`, async ({ contactId, kind }) => {
    const contact = await db.selectOne<{ phone: string | null }>('contacts', { id: contactId });
    if (!contact?.phone) return;
    const outcome = await (deps.send ?? sendSms)(
      { db, provider: deps.provider, now: () => now },
      {
        orgId: db.orgId,
        contactId,
        to: contact.phone,
        body,
        kind,
        idempotencyKey: `optin:${contactId}`,
      },
    );
    if (outcome.status !== 'refused') sent += 1;
  });
  return sent;
}
