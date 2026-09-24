import { useState } from 'react';
import { api, type Appointment, type Lead } from '../api.js';

/**
 * Meetings, and what happens around them.
 *
 * The rest of this product runs forwards: somebody is enrolled, and messages
 * follow. A meeting runs backwards — the reminders count down to a time that
 * was booked — and the difference only shows itself when somebody moves one.
 * That is why this screen shows each reminder with whether it has gone out.
 * "Moved, and three reminders moved with it" is the sentence that reassures an
 * agent; "moved" on its own leaves them wondering what the client will get.
 *
 * Nothing here sends anything. Booking writes rows; the sweep sends them,
 * under the same consent, STOP, quiet-hours and cap checks as any other text.
 */
export function Appointments({
  sessionId,
  leads,
  appointments,
  error: loadError,
  onChange,
}: {
  sessionId: string;
  leads: Lead[];
  appointments: Appointment[] | null;
  /** Why the diary could not be read. */
  error?: string;
  onChange(next: Appointment[]): void;
}) {
  const [leadId, setLeadId] = useState('');
  const [when, setWhen] = useState('');
  const [kind, setKind] = useState('call');
  const [location, setLocation] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [note, setNote] = useState('');
  const [moving, setMoving] = useState<string | null>(null);
  const [moveTo, setMoveTo] = useState('');

  /**
   * One place where every call lands.
   *
   * Each of these returns the whole list, so the screen replaces its state
   * rather than patching it — reminders appear, move and vanish as a side
   * effect of these actions, and a screen that tried to track that itself
   * would be wrong the first time somebody rescheduled past one.
   */
  async function run(what: () => Promise<{ appointments: Appointment[] }>, said: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setNote('');
    try {
      const result = await what();
      onChange(result.appointments);
      setNote(said);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not work.');
    } finally {
      setBusy(false);
    }
  }

  function book() {
    if (!leadId || !when) return;
    void run(async () => {
      // datetime-local has no zone, so this is read in the browser's — the
      // agent's own. What the contact is told is rendered in THEIR zone when
      // the reminder goes out, which is the whole reason an appointment
      // carries one.
      const iso = new Date(when).toISOString();
      const result = await api.book(sessionId, { leadId, startsAt: iso, kind, location });
      setWhen('');
      setLocation('');
      return result;
    }, 'Booked.');
  }

  function move(id: string) {
    if (!moveTo) return;
    void run(async () => {
      const result = await api.reschedule(sessionId, id, new Date(moveTo).toISOString());
      setMoving(null);
      setMoveTo('');
      return result;
    }, 'Moved, and the reminders that had not gone out moved with it.');
  }

  function mark(id: string, status: 'showed' | 'no_show' | 'cancelled') {
    void run(
      () => api.markAppointment(sessionId, id, status),
      status === 'showed'
        ? 'Marked as showed.'
        : // Said out loud because it is the part that matters: somebody who did
          // not turn up must not then get "your call is in two hours".
          'Marked, and the reminders that had not gone out were cancelled.',
    );
  }

  if (loadError) return <p className="noconsent">{loadError}</p>;
  if (!appointments) return <p className="emptycol">Reading the diary…</p>;

  const now = Date.now();
  const upcoming = appointments.filter(
    (a) => a.status === 'scheduled' && new Date(a.startsAt).getTime() >= now,
  );
  const rest = appointments.filter((a) => !upcoming.includes(a));

  return (
    <div className="schedule">
      <h3>Book a meeting</h3>
      <div className="addlead">
        <label>
          <span>Who</span>
          <select value={leadId} onChange={(e) => setLeadId(e.target.value)}>
            <option value="">Pick a lead…</option>
            {leads.map((lead) => (
              <option key={lead.id} value={lead.id}>
                {lead.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>When</span>
          <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
        </label>
        <label>
          <span>What</span>
          <input value={kind} onChange={(e) => setKind(e.target.value)} placeholder="call" />
        </label>
        <label>
          <span>Where</span>
          <input
            value={location}
            onChange={(e) => setLocation(e.target.value)}
            placeholder="link, or an address"
          />
        </label>
        <button className="btn" onClick={book} disabled={busy || !leadId || !when}>
          Book
        </button>
      </div>
      {leads.length === 0 && <p className="emptycol">Add a lead first — a meeting is with somebody.</p>}
      {error && <p className="noconsent">{error}</p>}
      {note && <p className="hasconsent">{note}</p>}

      <h3>Coming up</h3>
      {upcoming.length === 0 && <p className="emptycol">Nothing booked.</p>}
      {upcoming.map((apt) => (
        <article className="leadcard" key={apt.id}>
          <div className="leadname">{apt.contactName}</div>
          <div className="leadcontact">
            {readable(apt.startsAt, apt.timezone)} · {apt.kind}
          </div>
          {apt.location && <div className="leadcontact">{apt.location}</div>}

          <Reminders apt={apt} />

          {moving === apt.id ? (
            <div className="addlead">
              <label>
                <span>Move to</span>
                <input
                  type="datetime-local"
                  value={moveTo}
                  onChange={(e) => setMoveTo(e.target.value)}
                />
              </label>
              <button className="btn" onClick={() => move(apt.id)} disabled={busy || !moveTo}>
                Move it
              </button>
              <button className="advance" onClick={() => setMoving(null)} disabled={busy}>
                Never mind
              </button>
            </div>
          ) : (
            <div className="aptactions">
              <button className="advance" disabled={busy} onClick={() => mark(apt.id, 'showed')}>
                Showed
              </button>
              <button className="advance" disabled={busy} onClick={() => mark(apt.id, 'no_show')}>
                No-show
              </button>
              <button className="advance" disabled={busy} onClick={() => mark(apt.id, 'cancelled')}>
                Cancelled
              </button>
              <button
                className="advance"
                disabled={busy}
                onClick={() => {
                  setMoving(apt.id);
                  setMoveTo('');
                }}
              >
                Move
              </button>
            </div>
          )}
        </article>
      ))}

      {rest.length > 0 && <h3>Been and gone</h3>}
      {rest.map((apt) => (
        <article className="leadcard" key={apt.id}>
          <div className="leadname">
            {apt.contactName}
            <span className="sample">{said(apt.status)}</span>
          </div>
          <div className="leadcontact">
            {readable(apt.startsAt, apt.timezone)} · {apt.kind}
          </div>
        </article>
      ))}
    </div>
  );
}

/**
 * What the contact will get, and what they already have.
 *
 * Shown per reminder rather than as a count, because "sent" and "still to go"
 * are different facts about the same meeting and the second is the one that
 * changes when somebody moves it.
 */
function Reminders({ apt }: { apt: Appointment }) {
  if (apt.reminders.length === 0) {
    // Not an error: a build that set no reminder schedule books meetings
    // perfectly well. Said plainly so nobody waits for a text that is not
    // coming.
    return <div className="noconsent">No reminders — the build set no schedule.</div>;
  }

  return (
    <div className="reminders">
      {apt.reminders.map((r) => (
        <div key={r.offsetMinutes} className={r.sentAt ? 'hasconsent' : 'leadcontact'}>
          {before(r.offsetMinutes)} · {r.sentAt ? 'sent' : `due ${readable(r.dueAt, apt.timezone)}`}
        </div>
      ))}
    </div>
  );
}

/** "2 hours before", "1 day before" — offsets are stored negative. */
function before(offsetMinutes: number): string {
  const mins = Math.abs(offsetMinutes);
  const after = offsetMinutes > 0 ? ' after' : ' before';
  if (mins % 1440 === 0) return `${mins / 1440} day${mins === 1440 ? '' : 's'}${after}`;
  if (mins % 60 === 0) return `${mins / 60} hour${mins === 60 ? '' : 's'}${after}`;
  return `${mins} minutes${after}`;
}

function said(status: Appointment['status']): string {
  return status === 'no_show' ? 'No-show' : status === 'showed' ? 'Showed' : 'Cancelled';
}

/**
 * The time, in the zone the meeting is in.
 *
 * An agent licensed in four states has contacts in four zones, so the zone is
 * shown rather than assumed — 3pm has to say whose 3pm it is.
 */
function readable(iso: string, timezone: string): string {
  try {
    return new Intl.DateTimeFormat('en-US', {
      weekday: 'short',
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
      timeZone: timezone,
      timeZoneName: 'short',
    }).format(new Date(iso));
  } catch {
    // An unrecognised zone must not blank the screen.
    return new Date(iso).toISOString().replace('T', ' ').slice(0, 16) + ' UTC';
  }
}
