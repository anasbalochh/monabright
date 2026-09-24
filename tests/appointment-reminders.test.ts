import { describe, expect, it } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { markWith, rescheduleWith } from '../packages/web/server/appointments.js';
import { sweepAppointmentsWith } from '../packages/messaging/src/appointment-sweep.js';
import type { MessageProvider, SendResult } from '../packages/shared/src/index.js';

/**
 * The rules about reminders that nothing was checking.
 *
 * Three of them were found by deleting the guard and watching every test pass:
 * a reminder already sent could be rewritten when the meeting moved, a no-show
 * could leave its reminders to go out anyway, and a cancelled meeting could
 * still text the contact. Each of those is a message arriving at somebody who
 * should not receive it — the kind of thing a client notices before we do.
 *
 * The appointment is a real one here, not a mock: rows go in, the code moves
 * them, and the test reads what is left.
 */

interface Row {
  [key: string]: unknown;
}

function fakeDb(seed: { appointments?: Row[]; reminders?: Row[]; contacts?: Row[]; orgs?: Row[] }) {
  const appointments = seed.appointments ?? [];
  const reminders = seed.reminders ?? [];
  const contacts = seed.contacts ?? [];
  const orgs = seed.orgs ?? [];
  const table = (name: string) =>
    name === 'appointments'
      ? appointments
      : name === 'appointment_reminders'
        ? reminders
        : name === 'contacts'
          ? contacts
          : name === 'orgs'
            ? orgs
            : [];

  let n = 0;
  const db = {
    orgId: 'org-1',
    async selectOne(name: string, match: Record<string, unknown>) {
      return (
        table(name).find((r) => Object.entries(match).every(([k, v]) => r[k] === v)) ?? null
      );
    },
    async selectMany(name: string, match: Record<string, unknown> = {}) {
      return table(name).filter((r) => Object.entries(match).every(([k, v]) => r[k] === v));
    },
    scoped(name: string, _cols: string) {
      let rows = [...table(name)];
      const api: Record<string, unknown> = {
        is(field: string, value: null) {
          rows = rows.filter((r) => (r[field] ?? null) === value);
          return api;
        },
        lte(field: string, value: string) {
          rows = rows.filter((r) => String(r[field]) <= value);
          return api;
        },
        then(resolve: (v: unknown) => unknown) {
          return Promise.resolve({ data: rows, error: null }).then(resolve);
        },
      };
      return api;
    },
    async insert(name: string, row: Row) {
      const saved = { id: `r${++n}`, ...row };
      table(name).push(saved);
      return saved;
    },
    async update(name: string, id: string, patch: Row) {
      const row = table(name).find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    async deleteById(name: string, id: string) {
      const rows = table(name);
      const i = rows.findIndex((r) => r.id === id);
      if (i >= 0) rows.splice(i, 1);
    },
  } as unknown as OrgDb;

  return { db, appointments, reminders };
}

const START = new Date('2026-10-10T18:00:00Z');
const SCHEDULE = [
  { offsetMinutes: -1440, body: 'Our call is tomorrow at {time}.' },
  { offsetMinutes: -120, body: 'See you in two hours.' },
];

const APPOINTMENT = {
  id: 'apt1',
  contact_id: 'c1',
  starts_at: START.toISOString(),
  kind: 'call',
  location: null,
  timezone: 'America/Chicago',
  status: 'scheduled',
};

const reminder = (offset: number, sentAt: string | null = null) => ({
  id: `rem${offset}`,
  appointment_id: 'apt1',
  offset_minutes: offset,
  due_at: new Date(START.getTime() + offset * 60_000).toISOString(),
  body: offset === -1440 ? SCHEDULE[0]!.body : SCHEDULE[1]!.body,
  sent_at: sentAt,
});

const org = { id: 'org-1', appointment_reminders: SCHEDULE };

describe('moving a meeting moves what has not gone out', () => {
  it('and leaves what has', async () => {
    const sent = '2026-10-09T18:00:00Z';
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      reminders: [reminder(-1440, sent), reminder(-120)],
    });

    const later = new Date('2026-10-12T18:00:00Z');
    const moved = await rescheduleWith(db, 'org-1', 'apt1', later);
    expect(moved.ok).toBe(true);

    const dayBefore = reminders.find((r) => r.offset_minutes === -1440)!;
    const twoHours = reminders.find((r) => r.offset_minutes === -120)!;

    // Sent is sent. Moving a meeting does not unsend the text already in the
    // contact's phone, and rewriting the row would make the record disagree
    // with what actually happened.
    expect(dayBefore.sent_at).toBe(sent);
    expect(dayBefore.due_at).toBe(reminder(-1440).due_at);

    // The unsent one keeps its distance from the new time.
    expect(new Date(String(twoHours.due_at)).getTime()).toBe(later.getTime() - 120 * 60_000);
    expect(moved.moved).toBe(1);
  });

  it('a meeting that has already been marked cannot be moved', async () => {
    const { db } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT, status: 'no_show' }],
      reminders: [],
    });
    const moved = await rescheduleWith(db, 'org-1', 'apt1', new Date('2026-10-12T18:00:00Z'));
    expect(moved.ok).toBe(false);
    expect(moved.error).toMatch(/no_show/);
  });
});

describe('marking a meeting settles its reminders', () => {
  it('a no-show cancels what has not gone out', async () => {
    /**
     * Without this, somebody who did not turn up gets "your call is in two
     * hours" afterwards — which is the message that loses a client.
     */
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      reminders: [reminder(-1440, '2026-10-09T18:00:00Z'), reminder(-120)],
    });

    const marked = await markWith(db, 'apt1', 'no_show');
    expect(marked.ok).toBe(true);
    expect(marked.cancelledReminders).toBe(1);

    // The sent one stays as the record of what happened; the pending one is
    // gone so no sweep can pick it up.
    expect(reminders.map((r) => r.offset_minutes)).toEqual([-1440]);
  });

  it('and so does a cancellation', async () => {
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      reminders: [reminder(-1440), reminder(-120)],
    });
    await markWith(db, 'apt1', 'cancelled');
    expect(reminders).toHaveLength(0);
  });

  it('showing up does too — the meeting has happened', async () => {
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      reminders: [reminder(-120)],
    });
    await markWith(db, 'apt1', 'showed');
    expect(reminders).toHaveLength(0);
  });
});

const provider = {} as MessageProvider;
const sender = (result: SendResult) => {
  const calls: { body: string }[] = [];
  return {
    calls,
    send: async (_deps: unknown, msg: { body: string }) => {
      calls.push({ body: msg.body });
      return result;
    },
  };
};

describe('the sweep only texts people whose meeting is still going ahead', () => {
  it('sends a reminder that has come due, and records that it went', async () => {
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'simulated', providerId: 'p1' });
    const now = new Date(START.getTime() - 110 * 60_000);

    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => now,
      send: s.send as never,
    });

    expect(result.due).toBe(1);
    expect(result.sent).toBe(1);
    expect(s.calls).toHaveLength(1);
    expect(reminders[0]!.sent_at).toBe(now.toISOString());
  });

  it('and does not send it a second time', async () => {
    const { db } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120, '2026-10-10T15:00:00Z')],
    });
    const s = sender({ status: 'simulated', providerId: 'p1' });
    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() - 110 * 60_000),
      send: s.send as never,
    });

    expect(result.due).toBe(0);
    expect(s.calls).toHaveLength(0);
  });

  it('says nothing to somebody who cancelled', async () => {
    // markWith already deletes pending reminders, so this is the second lock
    // rather than the first: it covers a status changed by any other route.
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT, status: 'cancelled' }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'simulated', providerId: 'p1' });
    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() - 110 * 60_000),
      send: s.send as never,
    });

    expect(s.calls).toHaveLength(0);
    expect(result.sent).toBe(0);
    expect(result.stale).toBe(1);
    expect(reminders).toHaveLength(0);
  });

  it('nor to a no-show', async () => {
    const { db } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT, status: 'no_show' }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'simulated', providerId: 'p1' });
    await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() - 110 * 60_000),
      send: s.send as never,
    });
    expect(s.calls).toHaveLength(0);
  });

  it('a refusal is left for the next sweep, while the meeting is still ahead', async () => {
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'refused', reason: 'quiet_hours' });
    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() - 110 * 60_000),
      send: s.send as never,
    });

    expect(result.refused.quiet_hours).toBe(1);
    expect(reminders).toHaveLength(1);
    expect(reminders[0]!.sent_at).toBeNull();
  });

  it('but dropped once the meeting has been and gone', async () => {
    // "Your call is in two hours" arriving after the call is worse than
    // silence — which is exactly where a quiet-hours retry would end up for a
    // 9am meeting.
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      contacts: [{ id: 'c1', phone: '+12145550101', first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'refused', reason: 'quiet_hours' });
    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() + 60_000),
      send: s.send as never,
    });

    expect(result.stale).toBe(1);
    expect(reminders).toHaveLength(0);
  });

  it('a contact with no number is dropped rather than retried forever', async () => {
    const { db, reminders } = fakeDb({
      orgs: [org],
      appointments: [{ ...APPOINTMENT }],
      contacts: [{ id: 'c1', phone: null, first_name: 'Asha' }],
      reminders: [reminder(-120)],
    });
    const s = sender({ status: 'simulated', providerId: 'p1' });
    const result = await sweepAppointmentsWith(db, {
      provider,
      now: () => new Date(START.getTime() - 110 * 60_000),
      send: s.send as never,
    });

    expect(s.calls).toHaveLength(0);
    expect(result.stale).toBe(1);
    expect(reminders).toHaveLength(0);
  });
});

describe('a meeting cannot be booked into the past', () => {
  it('because every reminder would be due at once', async () => {
    /**
     * Without this, booking yesterday's call writes a reminder schedule that
     * is entirely overdue — and the next sweep fires the lot at somebody
     * whose meeting has been and gone. Checked before the database is touched,
     * so no db is needed here.
     */
    const { bookAppointment } = await import('../packages/web/server/appointments.js');
    const past = await bookAppointment('org-1', {
      contactId: 'c1',
      startsAt: new Date(Date.now() - 3600_000),
    });
    expect(past.ok).toBe(false);
    expect(past.ok === false && past.error).toMatch(/already passed/);
  });

  it('and not from a time it cannot read', async () => {
    const { bookAppointment } = await import('../packages/web/server/appointments.js');
    const nonsense = await bookAppointment('org-1', { contactId: 'c1', startsAt: 'next Tuesdayish' });
    expect(nonsense.ok).toBe(false);
  });
});

describe('the reminder sweep can be reached from outside', () => {
  /**
   * The hole this closes: the sweep existed and nothing called it. Every
   * reminder would have sat in the table until its meeting passed and then
   * been swept away as stale — a confirmation the client was promised and
   * never got. A cron job needs a door, and this is it.
   */
  const call = async (method: string, path: string, body?: unknown, headers = {}) => {
    const { handle } = await import('../packages/web/server/routes.js');
    const reply = await handle(method, path, body ?? null, headers);
    if (!reply) throw new Error(`no route for ${method} ${path}`);
    return reply;
  };

  it('refuses without the internal secret, like the other two sweeps', async () => {
    const reply = await call('POST', '/api/internal/sweep-appointments', { orgId: 'x' });
    expect(reply.status).toBe(401);
  });

  it('and the route exists rather than falling through to a 404', async () => {
    const reply = await call('POST', '/api/internal/sweep-appointments', {}, { 'x-internal-secret': 'nope' });
    expect(reply.status).toBe(401);
    expect((reply.body as { error: string }).error).toMatch(/internal-secret/i);
  });
});
