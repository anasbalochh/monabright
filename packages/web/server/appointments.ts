import { withOrg, type OrgDb } from '@monabright/db';

/**
 * Appointments, and the reminders that count backwards from one.
 *
 * Everything else in this product runs forwards from an enrolment. A reminder
 * runs backwards from a booked time, and the difference shows up the moment
 * somebody moves a meeting: every reminder that has not gone out has to move
 * with it, and the ones already sent must not go again.
 *
 * That is why reminders are rows rather than a schedule evaluated at send
 * time. A row can say it was sent; a computed time cannot.
 */

export interface ReminderSpec {
  /** Negative is before the meeting. -120 is two hours before. */
  offsetMinutes: number;
  body: string;
}

export interface Appointment {
  id: string;
  contactId: string;
  contactName: string;
  startsAt: string;
  kind: string;
  location: string | null;
  timezone: string;
  status: 'scheduled' | 'showed' | 'no_show' | 'cancelled';
  reminders: { offsetMinutes: number; dueAt: string; sentAt: string | null; body: string }[];
}

interface AppointmentRow {
  id: string;
  contact_id: string;
  starts_at: string;
  kind: string;
  location: string | null;
  timezone: string;
  status: Appointment['status'];
}

interface ReminderRow {
  id: string;
  appointment_id: string;
  offset_minutes: number;
  due_at: string;
  body: string;
  sent_at: string | null;
}

/**
 * Writes the reminder rows for an appointment.
 *
 * Only for reminders that have not already gone out. That condition is the
 * whole point of this function existing separately: it is called on booking,
 * when there is nothing to protect, and again on a reschedule, when there
 * usually is.
 */
async function materialise(
  db: OrgDb,
  appointmentId: string,
  startsAt: Date,
  schedule: ReminderSpec[],
): Promise<number> {
  const existing = await db.selectMany<ReminderRow>('appointment_reminders', {
    appointment_id: appointmentId,
  });
  const byOffset = new Map(existing.map((r) => [r.offset_minutes, r]));
  let written = 0;

  for (const spec of schedule) {
    const dueAt = new Date(startsAt.getTime() + spec.offsetMinutes * 60_000).toISOString();
    const already = byOffset.get(spec.offsetMinutes);

    if (!already) {
      await db.insert('appointment_reminders', {
        appointment_id: appointmentId,
        offset_minutes: spec.offsetMinutes,
        due_at: dueAt,
        body: spec.body,
      });
      written++;
      continue;
    }

    // Sent is sent. Moving a meeting does not unsend the confirmation the
    // contact already has in their phone, and rewriting the row would make
    // the record disagree with what happened.
    if (already.sent_at) continue;

    await db.update('appointment_reminders', already.id, { due_at: dueAt, body: spec.body });
    written++;
  }

  return written;
}

const scheduleFor = async (db: OrgDb, orgId: string): Promise<ReminderSpec[]> => {
  const org = await db.selectOne<{ appointment_reminders: ReminderSpec[] | null }>('orgs', {
    id: orgId,
  });
  return Array.isArray(org?.appointment_reminders) ? org!.appointment_reminders : [];
};

export interface BookInput {
  contactId: string;
  startsAt: string | Date;
  kind?: string;
  location?: string;
  /** The contact's zone. Falls back to what is on their record. */
  timezone?: string;
}

/**
 * Books a meeting and lays out its reminders.
 *
 * Refuses a time in the past rather than writing reminders that are all
 * already due — which would fire the whole schedule at once, on the next
 * sweep, at somebody who is expecting a meeting that has been and gone.
 */
export async function bookAppointment(
  orgId: string,
  input: BookInput,
): Promise<{ ok: true; appointmentId: string; reminders: number } | { ok: false; error: string }> {
  const startsAt = new Date(input.startsAt);
  if (Number.isNaN(startsAt.getTime())) {
    return { ok: false, error: 'That is not a time I can read.' };
  }
  if (startsAt.getTime() < Date.now()) {
    return { ok: false, error: 'That time has already passed.' };
  }

  return withOrg(orgId, async (db) => bookWith(db, orgId, input, startsAt));
}

/**
 * The bodies, against an already-scoped handle.
 *
 * Separated the way the sequence runner and both sweeps are, and for the same
 * two reasons: it is the only way to test what these do without a database
 * behind them, and it keeps the org scoping in exactly one place. Mutation
 * testing found the reason it matters — every rule about which reminders
 * survive a reschedule and which are cancelled by a no-show was unreachable
 * from any test, and the whole suite passed with them removed.
 */
export async function bookWith(
  db: OrgDb,
  orgId: string,
  input: BookInput,
  startsAt: Date,
): Promise<{ ok: true; appointmentId: string; reminders: number } | { ok: false; error: string }> {
  {
    const contact = await db.selectOne<{ id: string; timezone: string }>('contacts', {
      id: input.contactId,
    });
    if (!contact) return { ok: false as const, error: 'That contact is not on file.' };

    const appointment = await db.insert('appointments', {
      contact_id: input.contactId,
      starts_at: startsAt.toISOString(),
      kind: input.kind ?? 'call',
      location: input.location ?? null,
      timezone: input.timezone ?? contact.timezone,
      status: 'scheduled',
    });

    const reminders = await materialise(
      db,
      appointment.id,
      startsAt,
      await scheduleFor(db, orgId),
    );

    return { ok: true as const, appointmentId: appointment.id, reminders };
  }
}

/**
 * Moves a meeting.
 *
 * Unsent reminders move with it; sent ones stay where they are. Returns how
 * many moved, because "I rescheduled it" and "and four reminders moved" are
 * different sentences and the second is the one that reassures somebody.
 */
export async function rescheduleAppointment(
  orgId: string,
  appointmentId: string,
  startsAt: string | Date,
): Promise<{ ok: boolean; moved?: number; error?: string }> {
  const when = new Date(startsAt);
  if (Number.isNaN(when.getTime())) return { ok: false, error: 'That is not a time I can read.' };
  if (when.getTime() < Date.now()) return { ok: false, error: 'That time has already passed.' };

  return withOrg(orgId, async (db) => rescheduleWith(db, orgId, appointmentId, when));
}

export async function rescheduleWith(
  db: OrgDb,
  orgId: string,
  appointmentId: string,
  when: Date,
): Promise<{ ok: boolean; moved?: number; error?: string }> {
  {
    const appointment = await db.selectOne<AppointmentRow>('appointments', { id: appointmentId });
    if (!appointment) return { ok: false, error: 'No such appointment.' };
    if (appointment.status !== 'scheduled') {
      return { ok: false, error: `That appointment is already marked ${appointment.status}.` };
    }

    await db.update('appointments', appointmentId, {
      starts_at: when.toISOString(),
      updated_at: new Date().toISOString(),
    });

    const moved = await materialise(db, appointmentId, when, await scheduleFor(db, orgId));

    await db.insert('activities', {
      contact_id: appointment.contact_id,
      kind: 'appointment_moved',
      body: `Moved to ${when.toISOString()}`,
      meta: { appointment_id: appointmentId, reminders_moved: moved },
    });

    return { ok: true, moved };
  }
}

/**
 * Records what happened, after the fact.
 *
 * Nothing here can know whether somebody turned up — the library is explicit
 * that the agent applies this by hand — so this is the agent telling us.
 *
 * Marking anything other than `showed` cancels the reminders that have not
 * gone out. A contact who did not turn up should not get "your call is in two
 * hours" afterwards, and that is exactly what would happen without this.
 */
export async function markAppointment(
  orgId: string,
  appointmentId: string,
  status: 'showed' | 'no_show' | 'cancelled',
): Promise<{ ok: boolean; cancelledReminders?: number; error?: string }> {
  return withOrg(orgId, async (db) => markWith(db, appointmentId, status));
}

export async function markWith(
  db: OrgDb,
  appointmentId: string,
  status: 'showed' | 'no_show' | 'cancelled',
): Promise<{ ok: boolean; cancelledReminders?: number; error?: string }> {
  {
    const appointment = await db.selectOne<AppointmentRow>('appointments', { id: appointmentId });
    if (!appointment) return { ok: false, error: 'No such appointment.' };

    await db.update('appointments', appointmentId, {
      status,
      updated_at: new Date().toISOString(),
    });

    // Filtered here rather than matched on sent_at: a null in match() is
    // rendered as the string "null", which Postgres refuses to compare
    // against a timestamp. One appointment's reminders is a handful of rows,
    // so reading them and filtering is honest; the sweep, which scans every
    // org's, uses the scoped builder and an index instead.
    const pending = (
      await db.selectMany<ReminderRow>('appointment_reminders', {
        appointment_id: appointmentId,
      })
    ).filter((r) => !r.sent_at);

    for (const r of pending) await db.deleteById('appointment_reminders', r.id);

    await db.insert('activities', {
      contact_id: appointment.contact_id,
      kind: `appointment_${status}`,
      body: `Marked ${status.replace('_', ' ')}`,
      meta: { appointment_id: appointmentId },
    });

    return { ok: true, cancelledReminders: pending.length };
  }
}

/** What is booked, soonest first. */
export async function appointmentsFor(orgId: string): Promise<Appointment[]> {
  return withOrg(orgId, async (db) => appointmentsWith(db));
}

export async function appointmentsWith(db: OrgDb): Promise<Appointment[]> {
  {
    const rows = await db.selectMany<AppointmentRow>('appointments', {});
    if (!rows.length) return [];

    const contacts = await db.selectMany<{ id: string; first_name: string | null; last_name: string | null }>(
      'contacts',
      {},
    );
    const named = new Map(
      contacts.map((c) => [c.id, [c.first_name, c.last_name].filter(Boolean).join(' ') || 'Unnamed']),
    );

    const reminders = await db.selectMany<ReminderRow>('appointment_reminders', {});
    const byAppointment = new Map<string, ReminderRow[]>();
    for (const r of reminders) {
      byAppointment.set(r.appointment_id, [...(byAppointment.get(r.appointment_id) ?? []), r]);
    }

    return rows
      .map((a) => ({
        id: a.id,
        contactId: a.contact_id,
        contactName: named.get(a.contact_id) ?? 'Unnamed',
        startsAt: a.starts_at,
        kind: a.kind,
        location: a.location,
        timezone: a.timezone,
        status: a.status,
        reminders: (byAppointment.get(a.id) ?? [])
          .sort((x, y) => x.offset_minutes - y.offset_minutes)
          .map((r) => ({
            offsetMinutes: r.offset_minutes,
            dueAt: r.due_at,
            sentAt: r.sent_at,
            body: r.body,
          })),
      }))
      .sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime());
  }
}
