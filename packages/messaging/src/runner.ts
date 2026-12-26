import { withOrg, type OrgDb } from '@monabright/db';
import type {
  MessageProvider,
  OwnerAlert,
  OutboundMessage,
  RefusalReason,
  SendResult,
} from '@monabright/shared';
import { channelFor, withoutStopLine, withStopLine } from './channel.js';
import { eachOne } from './each.js';
import { confirmOptIns } from './optin.js';
import { notifyOwner, sendEmail, sendSms, type SendDeps } from './send.js';

/**
 * The sequence runner.
 *
 * Everything upstream of this decided WHAT to send. This decides WHEN, and it
 * is the only thing that moves an enrollment forward.
 *
 * The behaviour that matters most is what happens to a message that cannot go
 * out yet. The brief is explicit: the first follow-up must wait for carrier
 * approval rather than disappear. So a refusal is never treated as "done" —
 * the step does not advance, and the enrollment comes back round when the
 * reason for the refusal might have changed. A dropped first message is
 * invisible, and invisible is the one failure mode nobody investigates.
 */

export interface RunnerDeps {
  provider: MessageProvider;
  now?: () => Date;
  /** How many enrollments to take per tick. Keeps a tick bounded. */
  batch?: number;
  /**
   * How a message goes out. Defaults to the real gate.
   *
   * Injected rather than imported so this file's actual job — deciding when,
   * and what a refusal means — can be tested without standing up a database.
   * It also keeps the boundary honest: the runner schedules, it does not send,
   * and every check that matters still lives in sendSms.
   */
  send?: (deps: SendDeps, msg: OutboundMessage) => Promise<SendResult>;
  /** The same seam for the owner alert path. Defaults to the real gate. */
  notify?: (deps: SendDeps, alert: OwnerAlert) => Promise<SendResult>;
}

export interface TickResult {
  claimed: number;
  sent: number;
  /** Refusals by reason. Every one of these is a row in messages too. */
  waiting: Partial<Record<RefusalReason, number>>;
  finished: number;
  stopped: number;
  /**
   * Steps passed over without sending. See 'skip' in RETRY_AFTER_MINUTES.
   *
   * Named for steps rather than just 'skipped' because the web endpoint uses
   * that word for a run that did not happen at all — a different thing, and
   * one summary object carries both.
   */
  skippedSteps: number;
  /** People this run could not handle. They are tried again in five minutes. */
  failed: number;
  /** Opt-in confirmations sent this tick. */
  confirmed?: number;
}

export interface EnrollmentRow {
  id: string;
  sequence_id: string;
  contact_id: string;
  step_index: number;
  status: string;
  /** Which time round this is, for a follow-up that starts again each week or year. */
  run?: number;
}

interface StepRow {
  position: number;
  wait_hours: number;
  channel: 'sms' | 'email';
  audience: 'contact' | 'owner';
  subject: string | null;
  body: string;
}

interface ContactRow {
  first_name: string | null;
  phone: string | null;
  email: string | null;
}

/**
 * What to do about a refusal.
 *
 * The distinction is whether the answer could plausibly change. A campaign
 * gets approved; a quiet hour ends; a daily cap resets. Consent withdrawn or
 * never given does not fix itself, and retrying it forever would be both
 * pointless and, for an opt-out, a compliance problem in its own right.
 */
const RETRY_AFTER_MINUTES: Record<RefusalReason, number | 'stop' | 'skip'> = {
  campaign_not_approved: 60,
  // Paused by us, and lifted by us: the follow-up waits where it is.
  texting_suspended: 60,
  quiet_hours: 60,
  rate_limited: 5,
  daily_cap_reached: 60,
  // The carrier or email service said not now.
  send_failed: 60,
  no_consent: 'stop',
  opted_out: 'stop',
  bad_address: 'stop',

  // 'skip', and this is the one worth explaining. The other two dispositions
  // are about the person being messaged; this one is not about them at all.
  // The owner has no alerts set up, or switched them off — a fact about the
  // owner, which says nothing about whether this lead should keep hearing
  // from them. Stopping the enrollment would punish the lead for the owner's
  // setting, and retrying forever would hold the rest of the sequence behind
  // a step that only a human changing a preference can release.
  //
  // So the nudge is lost, recorded as refused, and the follow-up carries on.
  notifications_off: 'skip',
};

/**
 * The name one message goes by at the send gate.
 *
 * Stable across retries, so a message that waited for approval and then went
 * out cannot also go out a second time. A follow-up that comes round again is a
 * new message each time, so from the second run on the key says which: without
 * it every weekly and yearly send went once and never again.
 */
export const messageKey = (e: Pick<EnrollmentRow, 'id' | 'step_index' | 'run'>): string =>
  `${e.id}:${(e.run ?? 1) > 1 ? `run${e.run}:` : ''}${e.step_index}`;

/**
 * Runs a batch that has already been claimed.
 *
 * Separated from tickOrg so the scheduling decisions can be exercised against
 * a stub, while tickOrg keeps the only path that touches a real tenant.
 */
export async function runClaimed(
  db: OrgDb,
  claimed: EnrollmentRow[],
  deps: RunnerDeps,
): Promise<TickResult> {
  const now = deps.now?.() ?? new Date();
  const result: TickResult = {
    claimed: claimed.length,
    sent: 0,
    waiting: {},
    finished: 0,
    stopped: 0,
    skippedSteps: 0,
    failed: 0,
  };
  result.failed = await eachOne(claimed, (e) => `follow-up ${e.id}`, (e) => runOne(db, e, deps, now, result));
  return result;
}

/**
 * Runs one tick for one org.
 *
 * Scoped to a single org on purpose: withOrg is the only way this code can
 * reach the database, and it takes exactly one tenant. A tick that spanned
 * orgs would need a handle that could too.
 */
export async function tickOrg(
  orgId: string,
  deps: RunnerDeps,
): Promise<TickResult> {
  return withOrg(orgId, async (db) => {
    // First, so someone who just agreed to texts hears that before anything else.
    // On its own: a confirmation that cannot be worked out is no reason to
    // hold every follow-up this agent has.
    let confirmed = 0;
    const unconfirmed = await eachOne([orgId], (id) => `opt-in confirmations for ${id}`, async () => {
      confirmed = await confirmOptIns(db, { provider: deps.provider, now: deps.now });
    });
    const due = await db.rpcForOrg<EnrollmentRow[]>('claim_due_enrollments', {
      p_limit: deps.batch ?? 50,
    });
    const result = await runClaimed(db, Array.isArray(due) ? due : [], deps);
    return { ...result, confirmed, failed: result.failed + unconfirmed };
  });
}

async function runOne(
  db: OrgDb,
  enrollment: EnrollmentRow,
  deps: RunnerDeps,
  now: Date,
  result: TickResult,
): Promise<void> {
  const steps = await db.selectMany<StepRow>('sequence_steps', {
    sequence_id: enrollment.sequence_id,
  });
  const ordered = [...steps].sort((a, b) => a.position - b.position);
  const step = ordered[enrollment.step_index];

  // The sequence ran out, or was shortened under a live enrollment.
  if (!step) {
    await db.update('enrollments', enrollment.id, { status: 'done' });
    result.finished += 1;
    return;
  }

  const contact = await db.selectOne<ContactRow>('contacts', { id: enrollment.contact_id });

  const idempotencyKey = messageKey(enrollment);

  let outcome: SendResult;

  if (step.audience === 'owner') {
    /**
     * The internal text — the step that ends most patterns in the build
     * library. It goes to the owner's own phone, about this contact.
     *
     * Note there is no address check here. Where the alert goes is the org's
     * own notification settings, not anything on this contact, and a caller
     * that could name the number would be a way to text anyone from inside a
     * sequence. notifyOwner() reads the destination itself.
     */
    outcome = await (deps.notify ?? notifyOwner)(
      { db, provider: deps.provider, now: () => now },
      {
        orgId: db.orgId,
        contactId: enrollment.contact_id,
        body: renderAlert(step.body, contact),
        idempotencyKey,
      },
    );
  } else {
    // A step written as a text goes by email when a text cannot reach this
    // person and they agreed to email. See channelFor().
    const channel =
      step.channel === 'sms' && contact
        ? await channelFor(db, { ...contact, id: enrollment.contact_id }, 'marketing')
        : step.channel;

    // No address for this channel is not a refusal — there is nothing to
    // refuse. The enrollment stops rather than retrying something that cannot
    // change.
    const to = channel === 'email' ? contact?.email : contact?.phone;
    if (!to) {
      await db.update('enrollments', enrollment.id, { status: 'stopped' });
      result.stopped += 1;
      return;
    }

    // One chokepoint per channel, chosen by the step. Both apply consent, STOP
    // and the idempotency key; only the SMS one applies carrier rules, because
    // only SMS has carriers. See sendEmail() for why that difference is real.
    const send = deps.send ?? (channel === 'email' ? sendEmail : sendSms);
    const words = renderForContact(step.body, contact);
    outcome = await send(
      { db, provider: deps.provider, now: () => now },
      {
        orgId: db.orgId,
        contactId: enrollment.contact_id,
        to,
        body:
          channel === 'sms'
            ? await withStopLine(db, enrollment.contact_id, words)
            : step.channel === 'sms'
              ? withoutStopLine(words)
              : words,
        ...(channel === 'email' && step.subject ? { subject: renderForContact(step.subject, contact) } : {}),
        kind: 'marketing',
        idempotencyKey,
      },
    );
  }

  if (outcome.status === 'refused') {
    const rule = RETRY_AFTER_MINUTES[outcome.reason];
    // A final no on an alert is about the agent's phone, not this lead: the
    // agent who texted STOP to their own alerts is not a lead who did. Nor may
    // an alert with nowhere to go yet hold back the lead's own messages, which
    // no longer wait for the campaign.
    const after =
      step.audience === 'owner' && (rule === 'stop' || outcome.reason === 'campaign_not_approved') ? 'skip' : rule;
    result.waiting[outcome.reason] = (result.waiting[outcome.reason] ?? 0) + 1;

    if (after === 'stop') {
      await db.update('enrollments', enrollment.id, { status: 'stopped' });
      result.stopped += 1;
      return;
    }

    // Past it, not stuck behind it. The refusal is already a row in messages,
    // so a nudge nobody received is still visible afterwards.
    if (after === 'skip') {
      result.skippedSteps += 1;
      await advance(db, enrollment, ordered, now, result);
      return;
    }
    // Deliberately does NOT advance step_index. The same message is owed, and
    // it stays owed until it actually goes out.
    await db.update('enrollments', enrollment.id, {
      next_run_at: new Date(now.getTime() + after * 60_000).toISOString(),
    });
    return;
  }

  result.sent += 1;
  await advance(db, enrollment, ordered, now, result);
}

/**
 * Puts the contact's name into an alert.
 *
 * The library is specific about this and it is not decoration: the internal
 * text carries the contact's first name and the reason (WFB-RUL-004). An alert
 * saying "a lead went quiet" is one the agent has to open the CRM to act on,
 * which is the exact habit the internal text exists to avoid.
 *
 * Only `{first_name}`, and only here. A general merge-field system over
 * arbitrary contact columns would be a way to read a record into a message
 * body from inside a sequence, and this needs one field.
 */
function renderAlert(body: string, contact: ContactRow | null): string {
  return body.replace(/\{first_name\}/g, contact?.first_name?.trim() || 'a contact');
}

/**
 * Puts the lead's own name into a message addressed to them.
 *
 * Only the owner's alerts were rendered, so every follow-up the Builder wrote
 * as "Hi {first_name}," went to the lead with the braces in it — found by
 * building a CRM in production and reading the message rows. Same single
 * field, same reasoning as renderAlert; the fallback is a greeting, not a
 * label, because this one is read by the person it names.
 */
export function renderForContact(body: string, contact: Pick<ContactRow, 'first_name'> | null): string {
  return body.replace(/\{\{?\s*first_name\s*\}?\}/g, contact?.first_name?.trim() || 'there');
}

/** Move to the next step, or finish. */
async function advance(
  db: OrgDb,
  enrollment: EnrollmentRow,
  steps: StepRow[],
  now: Date,
  result: TickResult,
): Promise<void> {
  const nextIndex = enrollment.step_index + 1;
  const next = steps[nextIndex];

  if (!next) {
    await db.update('enrollments', enrollment.id, { status: 'done', step_index: nextIndex });
    result.finished += 1;
    return;
  }

  await db.update('enrollments', enrollment.id, {
    step_index: nextIndex,
    next_run_at: new Date(now.getTime() + next.wait_hours * 3_600_000).toISOString(),
  });
}

/**
 * Enrols a contact at the start of a sequence.
 *
 * Unique on (sequence_id, contact_id) in the schema, so enrolling the same
 * person twice is a no-op rather than two sets of messages.
 */
export async function enrol(
  orgId: string,
  sequenceId: string,
  contactId: string,
): Promise<{ enrolled: boolean }> {
  return withOrg(orgId, async (db) => {
    const existing = await db.selectOne<{ id: string }>('enrollments', {
      sequence_id: sequenceId,
      contact_id: contactId,
    });
    if (existing) return { enrolled: false };

    await db.insert('enrollments', {
      sequence_id: sequenceId,
      contact_id: contactId,
      step_index: 0,
      // Due immediately. Speed to first contact is the whole point for a
      // bought lead — the knowledge layer says a lead reached the next day is
      // usually already gone.
      next_run_at: new Date().toISOString(),
      status: 'active',
    });
    return { enrolled: true };
  });
}
