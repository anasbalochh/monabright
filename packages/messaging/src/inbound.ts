import type { OrgDb } from '@monabright/db';
import { segmentCount, type MessageProvider, type OwnerAlert, type SendResult } from '@monabright/shared';
import { typedForms, toE164 } from './phone.js';
import { notifyOwner, type SendDeps } from './send.js';

/**
 * A text from a lead, arriving.
 *
 * Three things follow from one, and the client's workflow library is specific
 * about each:
 *
 *  - **STOP stops everything.** The send gate treats any inbound row starting
 *    with "stop" as an opt-out on every channel, so an opt-out keyword that
 *    does not start with it (UNSUBSCRIBE, CANCEL, END, QUIT…) is recorded as
 *    "STOP (…)" with what they actually wrote kept beside it.
 *  - **A reply stops the follow-up** ("Stop on Response", WFB rule: build
 *    straight lines and let a reply end them). Someone who answered "Tuesday
 *    at 3" must not be sent "Mona again, is a morning or evening call easier".
 *  - **The owner hears about it** (the Reply alert, ARC-003, "always"): an
 *    internal text naming who replied and what they said, so the agent can
 *    pick up the conversation by hand.
 *
 * HELP is answered by Twilio itself (Advanced Opt-Out on the Messaging
 * Service), so it is recorded and nothing more.
 */

/** The carrier opt-out keywords, as Twilio recognises them. */
const OPT_OUT = ['STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT', 'REVOKE', 'OPTOUT'];
const HELP = ['HELP', 'INFO'];

export interface InboundText {
  from: string;
  body: string;
  /** Twilio's MessageSid. A retried webhook carries the same one. */
  messageSid: string;
  /** Twilio's own reading of the keyword, when Advanced Opt-Out is on. */
  optOutType?: string;
}

export interface InboundOutcome {
  recorded: boolean;
  /** Why nothing was recorded. */
  skipped?: string;
  optedOut?: boolean;
  /** Follow-ups ended because the lead answered. */
  stopped?: number;
  alert?: SendResult['status'];
}

export interface InboundDeps {
  provider: MessageProvider;
  now?: () => Date;
  /** The owner alert path. Defaults to the real gate. */
  notify?: (deps: SendDeps, alert: OwnerAlert) => Promise<SendResult>;
}

/** What kind of message this is: an opt-out, a request for help, or a reply. */
export function classifyInbound(body: string, optOutType?: string): 'stop' | 'help' | 'reply' {
  const twilio = (optOutType ?? '').toUpperCase();
  if (twilio === 'STOP') return 'stop';
  if (twilio === 'HELP') return 'help';
  const word = body.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (OPT_OUT.includes(word)) return 'stop';
  if (HELP.includes(word)) return 'help';
  return 'reply';
}

export interface PersonOnFile {
  id: string;
  first_name: string | null;
  last_name: string | null;
  phone: string | null;
  email: string | null;
  custom: Record<string, unknown> | null;
}

const PERSON = 'id, first_name, last_name, phone, email, custom';

/** The contact this number belongs to, however their number was typed. */
export async function contactByPhone(db: OrgDb, from: string): Promise<PersonOnFile | null> {
  const e164 = toE164(from);
  if (!e164) return null;

  const { data, error } = await db
    .scoped('contacts', PERSON)
    .in('phone', typedForms(e164))
    .limit(1);
  if (error) throw new Error(`contact lookup: ${error.message}`);
  const direct = (data ?? []) as unknown as PersonOnFile[];
  if (direct[0]) return direct[0];

  // Typed some other way. Compared digit for digit, newest first.
  const { data: all, error: allError } = await db
    .scoped('contacts', PERSON)
    .not('phone', 'is', null)
    .order('created_at', { ascending: false })
    .limit(2000);
  if (allError) throw new Error(`contact lookup: ${allError.message}`);
  return ((all ?? []) as unknown as PersonOnFile[]).find((c) => toE164(c.phone) === e164) ?? null;
}

/**
 * Somebody already on file, by what a new enquiry gives us about them.
 *
 * STOP and unsubscribe are kept against the contact, so a second contact for
 * the same person is a way to go on writing to somebody who asked us not to.
 * The number decides when there is one. An email decides only when the two
 * cannot be told apart by number and the first name is the same, because two
 * people in a house do share an inbox.
 */
export async function personOnFile(
  db: OrgDb,
  lead: { firstName: string; phone: string | null; email: string | null },
): Promise<PersonOnFile | null> {
  if (lead.phone) {
    const byPhone = toE164(lead.phone)
      ? await contactByPhone(db, lead.phone)
      : await db.selectOne<PersonOnFile>('contacts', { phone: lead.phone });
    if (byPhone) return byPhone;
  }
  if (!lead.email) return null;

  const { data, error } = await db
    .scoped('contacts', PERSON)
    // Not case sensitive, and the address taken as written: _ is a wildcard here.
    .ilike('email', lead.email.replace(/[\\%_]/g, '\\$&'))
    .order('created_at', { ascending: false })
    .limit(20);
  if (error) throw new Error(`contact lookup: ${error.message}`);
  const name = lead.firstName.trim().toLowerCase();
  return (
    ((data ?? []) as unknown as PersonOnFile[]).find(
      (c) => (!lead.phone || !c.phone) && (c.first_name ?? '').trim().toLowerCase() === name,
    ) ?? null
  );
}

export async function recordInbound(db: OrgDb, deps: InboundDeps, text: InboundText): Promise<InboundOutcome> {
  const now = deps.now?.() ?? new Date();

  // A webhook Twilio retried, already recorded.
  const seen = await db.selectOne<{ id: string }>('messages', { provider_id: text.messageSid, direction: 'in' });
  if (seen) return { recorded: false, skipped: 'already recorded' };

  const contact = await contactByPhone(db, text.from);
  if (!contact) {
    // The agent themselves, texting the number their alerts come from: STOP
    // ends their alerts, and is theirs to undo in the app, not ours.
    const settings = await db.selectOne<{ id: string; phone: string }>('notification_settings', { org_id: db.orgId });
    if (settings && toE164(settings.phone) === toE164(text.from)) {
      if (classifyInbound(text.body, text.optOutType) === 'stop') {
        await db.update('notification_settings', settings.id, { opted_out_at: new Date().toISOString() });
        return { recorded: true, optedOut: true };
      }
      return { recorded: false, skipped: 'a text from the agent, not a stop' };
    }
    return { recorded: false, skipped: 'no contact has this number' };
  }

  const kind = classifyInbound(text.body, text.optOutType);
  const said = text.body.trim();
  const body = kind === 'stop' && !/^stop/i.test(said) ? `STOP (replied "${said}")` : said || '(empty)';

  await db.insert('messages', {
    contact_id: contact.id,
    channel: 'sms',
    direction: 'in',
    body,
    status: 'received',
    // A text is at least one, and the table says so. Written as 0, every text
    // from a lead was refused by the database, STOP included.
    segments: segmentCount(body),
    provider_id: text.messageSid,
  });

  if (kind === 'help') return { recorded: true };

  // Either way their follow-up ends: a STOP because they asked, a reply
  // because a person now answers them.
  const active = await db.selectMany<{ id: string }>('enrollments', { contact_id: contact.id, status: 'active' });
  for (const enrollment of active) {
    await db.update('enrollments', enrollment.id, { status: 'stopped' });
  }

  if (kind === 'stop') return { recorded: true, optedOut: true, stopped: active.length };

  const name = contact.first_name?.trim() || 'A lead';
  // An alert is read at a glance and capped at 320 characters, name included.
  const quoted = said.length > 150 ? `${said.slice(0, 147)}...` : said;
  const alert = await (deps.notify ?? notifyOwner)(
    { db, provider: deps.provider, now: () => now },
    {
      orgId: db.orgId,
      contactId: contact.id,
      body: `${name} replied: "${quoted}". Their automatic follow-up has stopped so you can answer personally.`,
      idempotencyKey: `reply:${text.messageSid}`,
    },
  );
  return { recorded: true, stopped: active.length, alert: alert.status };
}
