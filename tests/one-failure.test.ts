import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrgDb } from '../packages/db/src/client.js';
import { sweepAppointmentsWith } from '../packages/messaging/src/appointment-sweep.js';
import { confirmOptIns } from '../packages/messaging/src/optin.js';
import { runClaimed, type EnrollmentRow } from '../packages/messaging/src/runner.js';
import { sweepWith } from '../packages/messaging/src/triggers.js';
import { carrier, database, DAYTIME, type Row } from './support/database.js';

/**
 * One person's failure stays theirs.
 *
 * Every queue here is a list of people. A database error on one of them used
 * to end the run, so everybody after them in the list waited, and with the
 * same row failing again next time they went on waiting.
 */

const people = ['c1', 'c2', 'c3'].map((id, i) => ({
  id, first_name: `P${i + 1}`, phone: `+1214555010${i + 1}`, email: null, timezone: 'America/Chicago',
}));
const consents = people.flatMap(({ id }) =>
  ['marketing', 'transactional'].map((kind) => ({
    id: `${id}-${kind}`, contact_id: id, channel: 'sms', kind, granted: true, created_at: '2026-12-14T00:00:00Z',
  })),
);

/** Reading this contact fails, the way a dropped connection does. */
function unreadable(db: OrgDb, table: string, match: Row): OrgDb {
  const real = db.selectOne.bind(db);
  db.selectOne = (async (t: string, m: Row) => {
    if (t === table && Object.entries(match).every(([k, v]) => m[k] === v)) throw new Error('connection reset');
    return real(t, m);
  }) as OrgDb['selectOne'];
  return db;
}

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => vi.restoreAllMocks());

describe('a failure on one person does not stop the rest', () => {
  it('in the follow-ups', async () => {
    const enrollments = people.map(({ id }) => ({
      id: `e-${id}`, sequence_id: 'seq1', contact_id: id, step_index: 0, status: 'active', run: 1, next_run_at: DAYTIME.toISOString(),
    }));
    const { db, rows } = database(
      {
        contacts: people, consents, enrollments,
        sequence_steps: [{ id: 's0', sequence_id: 'seq1', position: 0, wait_hours: 0, channel: 'sms', audience: 'contact', subject: null, body: 'Hi {first_name}' }],
      },
      () => DAYTIME,
    );
    const out = await runClaimed(unreadable(db, 'contacts', { id: 'c1' }), enrollments as unknown as EnrollmentRow[], {
      provider: carrier(), now: () => DAYTIME,
    });
    expect(out).toMatchObject({ sent: 2, failed: 1 });
    expect(rows('enrollments').map((e) => e.status)).toEqual(['active', 'done', 'done']);
  });

  it('in the meeting reminders', async () => {
    const meeting = (id: string) => ({
      id: `a-${id}`, contact_id: id, starts_at: '2026-12-15T21:00:00Z', location: null, timezone: 'America/Chicago', status: 'scheduled',
    });
    const { db, rows } = database(
      {
        contacts: people, consents, appointments: people.map(({ id }) => meeting(id)),
        appointment_reminders: people.map(({ id }) => ({ id: `r-${id}`, appointment_id: `a-${id}`, body: 'See you soon', due_at: '2026-12-15T18:00:00Z', sent_at: null })),
      },
      () => DAYTIME,
    );
    const out = await sweepAppointmentsWith(unreadable(db, 'appointments', { id: 'a-c1' }), { provider: carrier(), now: () => DAYTIME });
    expect(out).toMatchObject({ due: 3, sent: 2, failed: 1 });
    expect(rows('appointment_reminders').map((r) => Boolean(r.sent_at))).toEqual([false, true, true]);
  });

  it('in the texts that confirm an opt-in', async () => {
    const { db } = database({ contacts: people, consents }, () => DAYTIME);
    const p = carrier();
    const sent = await confirmOptIns(unreadable(db, 'contacts', { id: 'c1' }), { provider: p, now: () => DAYTIME });
    expect(sent).toBe(2);
  });

  it('in the dated sends, and the one that failed is still owed', async () => {
    const { db, rows } = database({ contacts: people, triggers: ['t1', 't2'].map((id) => ({ id, name: id, kind: 'birthday', active: true, sequence_id: 'seq1' })) }, () => DAYTIME);
    let down = true;
    db.rpcForOrg = (async (_fn: string, args: { p_trigger_id: string }) => {
      if (args.p_trigger_id === 't1' && down) throw new Error('connection reset');
      return args.p_trigger_id === 't2' ? people.map(({ id }) => ({ contact_id: id, occurrence: '2026' })) : [];
    }) as unknown as OrgDb['rpcForOrg'];
    const insert = db.insert.bind(db);
    db.insert = (async (table: string, row: Row) => {
      if (table === 'enrollments' && row.contact_id === 'c1' && down) throw new Error('connection reset');
      return insert(table, row);
    }) as OrgDb['insert'];

    expect(await sweepWith(db, DAYTIME)).toMatchObject({ enrolled: 2, failed: 2 });
    expect(rows('enrollments').map((e) => e.contact_id)).toEqual(['c2', 'c3']);

    // A birthday comes once a year: claimed and not started, it was lost until the next.
    down = false;
    expect(await sweepWith(db, DAYTIME)).toMatchObject({ enrolled: 1, alreadyFired: 2, failed: 0 });
  });
});
