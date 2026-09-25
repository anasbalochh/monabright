import { useEffect, useState } from 'react';
import {
  api,
  type Appointment,
  type Board,
  type ConsentRecord,
  type DashboardView,
  type ScheduleView,
  type TeamMember,
} from '../api.js';
import { Appointments } from './Appointments.js';
import { Dashboard } from './Dashboard.js';
import { Team } from './Team.js';

/**
 * The lead board.
 *
 * The last screen, and the one that makes the promise concrete: the columns
 * are the stages of the pipeline that was actually built, not a layout written
 * here. If the Coach chose different stages for a different agent, this board
 * is different too, with no code change.
 *
 * Two seeded leads arrive with the build and are labelled as samples. An empty
 * grid teaches nothing on the first visit, and an unlabelled fake would be
 * worse than an empty one.
 */
type Tab = 'board' | 'table' | 'schedule' | 'diary' | 'team' | 'dashboard';

/** What each tab is, in the owner's words. */
const HEADINGS: Record<Tab, { title: string; hint: (pipeline: string) => string }> = {
  board: {
    title: 'Lead tracking board',
    hint: (p) => `The columns are the stages of “${p}” — the pipeline built from your conversation.`,
  },
  table: {
    title: 'Lead tracking board',
    hint: (p) => `Everyone in “${p}”, in one list.`,
  },
  schedule: {
    title: 'What goes out on its own',
    hint: () => 'Sends that come round on a calendar, and how many people each one reaches today.',
  },
  diary: {
    title: 'Meetings',
    hint: () => 'What is booked, and which reminders have gone out.',
  },
  team: {
    title: 'Your team',
    hint: () => 'Contract levels, licensing and CE — sorted by what needs you first.',
  },
  dashboard: {
    title: 'Where you stand',
    hint: () => 'Your own numbers, and what they say about the pace you are on.',
  },
};

export function Leads({
  board,
  busy,
  sessionId,
  onAdd,
  onMove,
  onBack,
}: {
  board: Board;
  busy: boolean;
  /** Only live sessions have a schedule; demo mode has no database to read. */
  sessionId?: string;
  onAdd(name: string, contact: string, agreed: { sms: boolean; email: boolean }): void;
  onMove(leadId: string, stage: string): void;
  onBack(): void;
}) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  /**
   * What the owner says this person agreed to.
   *
   * Without it a lead typed in by hand could never be followed up: the send
   * gate needs a consent row, and only the public form wrote one. Seen in
   * production — every follow-up for a hand-added lead refused no_consent.
   * Unticked by default: the owner has to assert it, not untick it.
   */
  /** The name just added, highlighted until the next one. */
  const [recent, setRecent] = useState<string | null>(null);
  const [agreedSms, setAgreedSms] = useState(false);
  const [agreedEmail, setAgreedEmail] = useState(false);
  const [layout, setLayout] = useState<Tab>('board');
  const [appointments, setAppointments] = useState<Appointment[] | null>(null);
  const [team, setTeam] = useState<TeamMember[] | null>(null);
  const [dashboard, setDashboard] = useState<DashboardView | null>(null);
  const [schedule, setSchedule] = useState<ScheduleView | null>(null);
  /**
   * Whatever the open tab failed to load.
   *
   * One piece of state for all of them, cleared when the tab changes. It used
   * to be the Schedule tab's alone, which meant a roster or a dashboard that
   * failed to load — "No dashboard was built" is the ordinary case — showed
   * "Reading the dashboard…" for ever, with the reason sitting in a variable
   * nothing rendered.
   */
  const [loadError, setLoadError] = useState('');

  /**
   * Loaded when the tab is opened, not with the board.
   *
   * It costs a count over every contact for each group, and most visits to
   * this screen are somebody adding a lead.
   */
  useEffect(() => {
    if (layout !== 'schedule' || !sessionId || schedule) return;
    api
      .schedule(sessionId)
      .then(setSchedule)
      .catch((e: Error) => setLoadError(e.message));
  }, [layout, sessionId, schedule]);

  // The diary, on the same terms. Every action on it returns the whole list,
  // so this only ever runs for the first look.
  useEffect(() => {
    if (layout !== 'diary' || !sessionId || appointments) return;
    api
      .appointments(sessionId)
      .then((r) => setAppointments(r.appointments))
      .catch((e: Error) => setLoadError(e.message));
  }, [layout, sessionId, appointments]);

  useEffect(() => {
    setLoadError('');
  }, [layout]);

  useEffect(() => {
    if (layout !== 'team' || !sessionId || team) return;
    api
      .team(sessionId)
      .then((r) => setTeam(r.members))
      .catch((e: Error) => setLoadError(e.message));
  }, [layout, sessionId, team]);

  useEffect(() => {
    if (layout !== 'dashboard' || !sessionId || dashboard) return;
    api
      .dashboard(sessionId)
      .then(setDashboard)
      .catch((e: Error) => setLoadError(e.message));
  }, [layout, sessionId, dashboard]);

  function add() {
    const n = name.trim();
    if (!n || busy) return;
    setName('');
    setContact('');
    setAgreedSms(false);
    setAgreedEmail(false);
    setRecent(n);
    onAdd(n, contact.trim(), { sms: agreedSms, email: agreedEmail });
  }

  /**
 * What this person agreed to.
 *
 * Shown on the card because it changes what you may do with them. A lead with
 * no consent is still a lead worth calling — it is texting that is off the
 * table, and the board should say so rather than let someone find out when a
 * message silently refuses.
 */
function Consent({ records }: { records: ConsentRecord[] }) {
  // By channel: a lead who agreed to email only was labelled "Texting OK".
  const granted = new Set(records.filter((r) => r.granted).map((r) => r.channel));
  if (!granted.size) return <div className="noconsent">No consent yet — call only</div>;
  const ok = [granted.has('sms') && 'Texting', granted.has('email') && 'Email'].filter(Boolean).join(' + ');
  return <div className="hasconsent">{ok} OK</div>;
}

/** The stage after this one, or null at the end of the pipeline. */
  const next = (stage: string): string | null => {
    const i = board.stages.indexOf(stage);
    return i >= 0 && i < board.stages.length - 1 ? board.stages[i + 1]! : null;
  };

  return (
    <div className="board-screen">
      <div className="board-head">
        <div>
          <h1>{HEADINGS[layout].title}</h1>
          <p className="hint">{HEADINGS[layout].hint(board.pipeline)}</p>
        </div>
        <button className="btn plain small" onClick={onBack}>
          Back
        </button>
      </div>

      <div className="addlead">
        <label>
          <span>Name</span>
          <input
            value={name}
            placeholder="Who came in?"
            onChange={(e) => setName(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
        </label>
        <label>
          <span>Contact info</span>
          <input
            value={contact}
            placeholder="Email or phone"
            onChange={(e) => setContact(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && add()}
          />
        </label>
        <button className="btn" onClick={add} disabled={busy || !name.trim()}>
          Add lead
        </button>
        <div className="agreed">
          <span>They agreed to be contacted by:</span>
          <label>
            <input type="checkbox" checked={agreedSms} onChange={(e) => setAgreedSms(e.target.checked)} /> Text
          </label>
          <label>
            <input type="checkbox" checked={agreedEmail} onChange={(e) => setAgreedEmail(e.target.checked)} /> Email
          </label>
          <span className="dim">Tick only what they actually agreed to. Follow-up never sends without it.</span>
        </div>
      </div>

      {recent && board.leads.some((l) => l.name === recent) && (
        <p className="addednote">
          Saved: <strong>{recent}</strong> is in “{board.leads.find((l) => l.name === recent)!.stage}”.
        </p>
      )}

      <div className="toggle">
        <button className={layout === 'board' ? 'on' : ''} onClick={() => setLayout('board')}>
          Board
        </button>
        <button className={layout === 'table' ? 'on' : ''} onClick={() => setLayout('table')}>
          Table
        </button>
        {sessionId && (
          <>
            <button
              className={layout === 'schedule' ? 'on' : ''}
              onClick={() => setLayout('schedule')}
            >
              Schedule
            </button>
            <button className={layout === 'diary' ? 'on' : ''} onClick={() => setLayout('diary')}>
              Meetings
            </button>
            <button className={layout === 'team' ? 'on' : ''} onClick={() => setLayout('team')}>
              Team
            </button>
            <button
              className={layout === 'dashboard' ? 'on' : ''}
              onClick={() => setLayout('dashboard')}
            >
              Dashboard
            </button>
          </>
        )}
      </div>

      {layout === 'board' ? (
        <div className="columns">
          {board.stages.map((stage) => {
            const inStage = board.leads.filter((l) => l.stage === stage);
            return (
              <section className="column" key={stage}>
                <header>
                  <span className="stagename">{stage}</span>
                  <span className="count">{inStage.length}</span>
                </header>
                {inStage.length === 0 && <p className="emptycol">Nothing here yet</p>}
                {inStage.map((lead) => {
                  const onward = next(lead.stage);
                  return (
                    <article className={`leadcard ${recent && lead.name === recent ? 'fresh' : ''}`} key={lead.id}>
                      <div className="leadname">
                        {lead.name}
                        {recent && lead.name === recent && <span className="justadded">Just added</span>}
                        {lead.sample && <span className="sample">Sample</span>}
                      </div>
                      {lead.contact && <div className="leadcontact">{lead.contact}</div>}
                      {lead.consents && <Consent records={lead.consents} />}
                      {onward && (
                        <button
                          className="advance"
                          disabled={busy}
                          onClick={() => onMove(lead.id, onward)}
                        >
                          Move to {onward} →
                        </button>
                      )}
                    </article>
                  );
                })}
              </section>
            );
          })}
        </div>
      ) : layout === 'schedule' ? (
        <Schedule view={schedule} error={loadError} />
      ) : layout === 'diary' ? (
        <Appointments
          sessionId={sessionId!}
          leads={board.leads}
          appointments={appointments}
          error={loadError}
          onChange={setAppointments}
        />
      ) : layout === 'team' ? (
        <Team sessionId={sessionId!} members={team} error={loadError} onChange={setTeam} />
      ) : layout === 'dashboard' ? (
        <Dashboard sessionId={sessionId!} view={dashboard} error={loadError} onChange={setDashboard} />
      ) : (
        <table className="leadtable">
          <thead>
            <tr>
              <th>Name</th>
              <th>Contact</th>
              <th>Stage</th>
            </tr>
          </thead>
          <tbody>
            {board.leads.map((lead) => (
              <tr key={lead.id}>
                <td>
                  {lead.name}
                  {lead.sample && <span className="sample">Sample</span>}
                </td>
                <td>{lead.contact || '—'}</td>
                <td>{lead.stage}</td>
              </tr>
            ))}
            {board.leads.length === 0 && (
              <tr>
                <td colSpan={3} className="emptycol">
                  No leads yet.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      )}
    </div>
  );
}

/**
 * What goes out on its own, and to how many people.
 *
 * The reach is the point of this screen. A recurring send is provisioned once
 * and fires months later, and the mistake nobody catches is the audience: a
 * holiday text meant for clients that also reaches every agent in the
 * downline. "Every 25 December · 214 people · Clients" is a sentence an owner
 * can look at and say no to.
 */
function Schedule({ view, error }: { view: ScheduleView | null; error: string }) {
  if (error) return <p className="emptycol">{error}</p>;
  if (!view) return <p className="emptycol">Reading the schedule…</p>;

  return (
    <div className="schedule">
      <h3>Sends that come round</h3>
      {view.sends.length === 0 && (
        <p className="emptycol">Nothing is on a schedule yet.</p>
      )}
      {view.sends.map((send) => (
        <article className="leadcard" key={send.id}>
          <div className="leadname">{send.name}</div>
          <div className="leadcontact">
            {send.when} · {send.timezone.split('/').pop()?.replace(/_/g, ' ')}
          </div>
          <div className="leadcontact">Starts “{send.sequence}”</div>
          {send.audience ? (
            <div className="hasconsent">
              {send.audience} · {send.reach} {send.reach === 1 ? 'person' : 'people'}
            </div>
          ) : (
            // Said loudly on purpose. No group named means every contact, and
            // for a business with a downline that is the owner's own agents.
            <div className="noconsent">
              Every contact you have · {send.reach} {send.reach === 1 ? 'person' : 'people'}
            </div>
          )}
        </article>
      ))}

      <h3>Groups</h3>
      {view.groups.length === 0 && <p className="emptycol">No groups yet.</p>}
      {view.groups.map((group) => (
        <article className="leadcard" key={group.id}>
          <div className="leadname">{group.name}</div>
          <div className="leadcontact">{group.means}</div>
          <div className="leadcontact">
            {group.size} {group.size === 1 ? 'person' : 'people'} today
          </div>
        </article>
      ))}
    </div>
  );
}
