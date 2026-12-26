import { withOrg, type OrgDb } from '@monabright/db';
import type { MessageProvider, OutboundMessage, SendResult } from '@monabright/shared';
import { channelFor, withoutStopLine } from './channel.js';
import { eachOne } from './each.js';
import { FINAL_REFUSALS, sendEmail, sendSms, type SendDeps } from './send.js';

/**
 * Appointment reminders that have come due.
 *
 * A third sweep, beside the sequence runner and the date sweep, and it earns
 * its own because it answers a different question. The runner asks "is the
 * next step of this enrolment owed". The date sweep asks "has a date on a
 * contact come round". This asks "is it two hours before somebody's meeting" —
 * a moment that exists whether or not anyone is enrolled in anything.
 *
 * Nothing here sends. Every reminder goes out through sendSms, under the same
 * campaign, consent, STOP, quiet-hours and cap checks as any other message, or
 * through sendEmail when a text cannot reach this person yet (channelFor).
 */

export interface AppointmentSweepResult {
  due: number;
  sent: number;
  /** Refusals by reason. Each one is a row in messages too. */
  refused: Record<string, number>;
  /** Reminders for meetings that are no longer going ahead. */
  stale: number;
  /** Reminders this run could not handle. Tried again next time. */
  failed: number;
}

interface DueRow {
  id: string;
  appointment_id: string;
  body: string;
  due_at: string;
}

interface AppointmentRow {
  id: string;
  contact_id: string;
  starts_at: string;
  location: string | null;
  timezone: string;
  status: string;
}

export interface AppointmentSweepDeps {
  provider: MessageProvider;
  now?: () => Date;
  /** The gate. Injected so the scheduling decisions can be tested alone. */
  send?: (deps: SendDeps, msg: OutboundMessage) => Promise<SendResult>;
}

export async function sweepAppointments(
  orgId: string,
  deps: AppointmentSweepDeps,
): Promise<AppointmentSweepResult> {
  return withOrg(orgId, async (db) => sweepAppointmentsWith(db, deps));
}

/** The body, against an already-scoped handle. Separated so it can be tested. */
export async function sweepAppointmentsWith(
  db: OrgDb,
  deps: AppointmentSweepDeps,
): Promise<AppointmentSweepResult> {
  const now = deps.now?.() ?? new Date();
  const result: AppointmentSweepResult = { due: 0, sent: 0, refused: {}, stale: 0, failed: 0 };

  /**
   * What is due and has not gone.
   *
   * Through the scoped builder rather than selectMany, because "not yet sent"
   * is `IS NULL` and the helper's match() renders null as the string "null" —
   * which Postgres then refuses to compare against a timestamp. That is not a
   * hypothetical: it is how this function failed the first time it ran against
   * a real database.
   *
   * Both conditions in the query, not filtered in memory. The partial index on
   * (due_at) where sent_at is null exists precisely for this, and pulling every
   * unsent reminder back to filter by date here would grow with the number of
   * appointments ever booked.
   */
  const { data, error } = await db
    .scoped('appointment_reminders', 'id, appointment_id, body, due_at')
    .is('sent_at', null)
    .lte('due_at', now.toISOString());
  if (error) throw new Error(`appointment reminders due: ${error.message}`);

  const due = (data ?? []) as unknown as DueRow[];
  result.due = due.length;
  if (!due.length) return result;

  result.failed = await eachOne(due, (r) => `reminder ${r.id}`, async (reminder) => {
    const appointment = await db.selectOne<AppointmentRow>('appointments', {
      id: reminder.appointment_id,
    });

    /**
     * A meeting that is no longer going ahead sends nothing.
     *
     * markAppointment already deletes unsent reminders, so this is the second
     * lock rather than the first — it covers a status changed by any other
     * route. Sending "your call is in two hours" to somebody who cancelled is
     * the kind of message that loses a client, and it costs one read to
     * prevent.
     */
    if (!appointment || appointment.status !== 'scheduled') {
      await db.deleteById('appointment_reminders', reminder.id);
      result.stale++;
      return;
    }

    const contact = await db.selectOne<{ phone: string | null; email: string | null; first_name: string | null }>(
      'contacts',
      { id: appointment.contact_id },
    );
    const channel = contact ? await channelFor(db, { ...contact, id: appointment.contact_id }, 'transactional') : 'sms';
    const to = channel === 'email' ? contact?.email : contact?.phone;
    if (!contact || !to) {
      // No address is not a refusal — there is nothing to refuse. Dropped
      // rather than retried forever.
      await db.deleteById('appointment_reminders', reminder.id);
      result.stale++;
      return;
    }

    const send = deps.send ?? (channel === 'email' ? sendEmail : sendSms);
    const words = render(reminder.body, {
      firstName: contact.first_name,
      startsAt: appointment.starts_at,
      timezone: appointment.timezone,
      location: appointment.location,
    });
    const outcome = await send(
      { db, provider: deps.provider, now: () => now },
      {
        orgId: db.orgId,
        contactId: appointment.contact_id,
        to,
        body: channel === 'email' ? withoutStopLine(words) : words,
        /**
         * Transactional, and that is not a loophole.
         *
         * This is about a meeting the person themselves booked — the textbook
         * transactional message. It still passes every check: consent for the
         * transactional kind specifically, STOP, quiet hours, the cap. What it
         * does not do is require marketing consent to confirm an appointment
         * somebody asked for.
         */
        kind: 'transactional',
        // Stable, so a redeploy mid-sweep cannot send it twice.
        idempotencyKey: `apt:${reminder.id}`,
      },
    );

    if (outcome.status === 'refused') {
      result.refused[outcome.reason] = (result.refused[outcome.reason] ?? 0) + 1;

      /**
       * Left unsent so the next sweep tries again — but only while the meeting
       * is still ahead. A reminder whose moment has passed is not owed: "your
       * call is in two hours" arriving after the call is worse than silence,
       * which is the failure the quiet-hours retry would otherwise walk into
       * for a 9am meeting. Nor is one that can never go: no agreement to
       * texts, a STOP, or a number that cannot receive them.
       */
      if (
        FINAL_REFUSALS.includes(outcome.reason) ||
        new Date(appointment.starts_at).getTime() <= now.getTime()
      ) {
        await db.deleteById('appointment_reminders', reminder.id);
        result.stale++;
      }
      return;
    }

    await db.update('appointment_reminders', reminder.id, { sent_at: now.toISOString() });
    result.sent++;
  });

  return result;
}

/**
 * Puts the meeting into the message.
 *
 * Four fields, named, and nothing else — the same reasoning as the owner
 * alert's single merge field. A general merge over arbitrary columns would be
 * a way to read a contact record into a message body from a template somebody
 * wrote months ago.
 *
 * The time is rendered in the CONTACT's zone, which is the whole reason an
 * appointment carries one. An agent licensed in four states has contacts in
 * four zones, and "3pm" has to mean 3pm where the person reading it is.
 */
function render(
  body: string,
  ctx: { firstName: string | null; startsAt: string; timezone: string; location: string | null },
): string {
  let when: string;
  try {
    when = new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: ctx.timezone,
      timeZoneName: 'short',
    }).format(new Date(ctx.startsAt));
  } catch {
    // An unknown zone must not stop a reminder going out. UTC, labelled.
    when = new Date(ctx.startsAt).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }

  const time = new Intl.DateTimeFormat('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    timeZone: safeZone(ctx.timezone),
  }).format(new Date(ctx.startsAt));

  return body
    .replace(/\{first_name\}/g, ctx.firstName?.trim() || 'there')
    .replace(/\{when\}/g, when)
    .replace(/\{time\}/g, time)
    .replace(/\{location\}/g, ctx.location ?? '');
}

function safeZone(zone: string): string {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return zone;
  } catch {
    return 'UTC';
  }
}
