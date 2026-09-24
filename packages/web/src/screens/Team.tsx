import { useState } from 'react';
import { api, type TeamMember } from '../api.js';

/**
 * The downline roster.
 *
 * The diagnosed problem behind this is always the same sentence: contract
 * levels and CE dates tracked by memory. So the roster is sorted by what is
 * about to go wrong — CE overdue first, then the largest chargeback exposure —
 * rather than alphabetically. An alphabetical roster makes you read all of it
 * to find the one row that needed you today.
 *
 * It was written once at build time and never again, which made it a
 * photograph rather than a roster. Adding and correcting people is the point
 * of this screen.
 */
export function Team({
  sessionId,
  members,
  error: loadError,
  onChange,
}: {
  sessionId: string;
  members: TeamMember[] | null;
  /** Why the roster could not be read. Usually: no roster was built. */
  error?: string;
  onChange(next: TeamMember[]): void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [form, setForm] = useState<Record<string, string>>({});

  const open = (member?: TeamMember) => {
    setError('');
    setEditing(member?.id ?? 'new');
    setForm({
      name: member?.name ?? '',
      contractLevel: member?.contractLevel ?? '',
      overridePoints: member?.overridePoints === null ? '' : String(member?.overridePoints ?? ''),
      statesLicensed: (member?.statesLicensed ?? []).join(', '),
      ceDueOn: member?.ceDueOn ?? '',
      chargebackExposureUsd: String(member?.chargebackExposureUsd ?? 0),
      status: member?.status ?? 'active',
    });
  };

  async function save() {
    if (busy || !form.name?.trim()) return;
    setBusy(true);
    setError('');
    try {
      const result = await api.saveTeamMember(sessionId, {
        ...(editing && editing !== 'new' ? { id: editing } : {}),
        ...form,
      });
      onChange(result.members);
      setEditing(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not save.');
    } finally {
      setBusy(false);
    }
  }

  // The reason, not a spinner that never stops. "Team tracking is not set
  // up" is an ordinary answer for a build that did not include a roster.
  if (loadError) return <p className="noconsent">{loadError}</p>;
  if (!members) return <p className="emptycol">Reading the roster…</p>;

  const exposure = members.reduce((total, m) => total + m.chargebackExposureUsd, 0);
  const overdue = members.filter((m) => m.ceStatus === 'overdue').length;

  return (
    <div className="schedule">
      <h3>Your team</h3>

      {members.length > 0 && (
        <p className="emptycol">
          {members.length} {members.length === 1 ? 'person' : 'people'}
          {overdue > 0 && ` · ${overdue} with CE overdue`}
          {exposure > 0 && ` · $${exposure.toLocaleString()} of chargeback exposure`}
        </p>
      )}

      {members.length === 0 && <p className="emptycol">Nobody on the roster yet.</p>}

      {members.map((member) => (
        <article className="leadcard" key={member.id}>
          <div className="leadname">
            {member.name}
            {member.contractLevel && <span className="sample">{member.contractLevel}</span>}
            {member.status !== 'active' && <span className="sample">{said(member.status)}</span>}
          </div>

          <div className="leadcontact">
            {member.statesLicensed.length
              ? `Licensed in ${member.statesLicensed.join(', ')}`
              : 'No states recorded'}
            {member.overridePoints !== null && ` · ${member.overridePoints} override points`}
          </div>

          <CeLine member={member} />

          {member.chargebackExposureUsd > 0 && (
            <div className="leadcontact">
              ${member.chargebackExposureUsd.toLocaleString()} would come back if their business
              lapsed
            </div>
          )}

          <div className="aptactions">
            <button className="advance" disabled={busy} onClick={() => open(member)}>
              Correct this
            </button>
          </div>
        </article>
      ))}

      {editing ? (
        <div className="addlead">
          <label>
            <span>Name</span>
            <input value={form.name ?? ''} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </label>
          <label>
            <span>Contract level</span>
            <input
              value={form.contractLevel ?? ''}
              onChange={(e) => setForm({ ...form, contractLevel: e.target.value })}
              placeholder="85, SMD, EVC"
            />
          </label>
          <label>
            <span>States</span>
            <input
              value={form.statesLicensed ?? ''}
              onChange={(e) => setForm({ ...form, statesLicensed: e.target.value })}
              placeholder="TX, OK, LA"
            />
          </label>
          <label>
            <span>CE due</span>
            <input
              type="date"
              value={form.ceDueOn ?? ''}
              onChange={(e) => setForm({ ...form, ceDueOn: e.target.value })}
            />
          </label>
          <label>
            <span>Override points</span>
            <input
              value={form.overridePoints ?? ''}
              onChange={(e) => setForm({ ...form, overridePoints: e.target.value })}
              placeholder="blank if not worked out"
            />
          </label>
          <label>
            <span>Chargeback exposure</span>
            <input
              value={form.chargebackExposureUsd ?? ''}
              onChange={(e) => setForm({ ...form, chargebackExposureUsd: e.target.value })}
            />
          </label>
          <label>
            <span>Status</span>
            <select
              value={form.status ?? 'active'}
              onChange={(e) => setForm({ ...form, status: e.target.value })}
            >
              <option value="active">Active</option>
              <option value="onboarding">Onboarding</option>
              <option value="inactive">Inactive</option>
            </select>
          </label>
          <button className="btn" onClick={save} disabled={busy || !form.name?.trim()}>
            {editing === 'new' ? 'Add them' : 'Save'}
          </button>
          <button className="advance" onClick={() => setEditing(null)} disabled={busy}>
            Never mind
          </button>
        </div>
      ) : (
        <div className="aptactions">
          <button className="btn" onClick={() => open()}>
            Add somebody
          </button>
        </div>
      )}

      {error && <p className="noconsent">{error}</p>}
    </div>
  );
}

/**
 * Continuing education, in the words that matter.
 *
 * The status is computed by the database from the due date — sixty days is the
 * window where it is still fixable without losing writing time — so this only
 * says it out loud. An agent whose CE lapses cannot write, which is why it is
 * the thing this roster sorts on.
 */
function CeLine({ member }: { member: TeamMember }) {
  if (member.ceStatus === 'unknown') {
    return <div className="leadcontact">No CE date on file</div>;
  }
  const when = member.ceDueOn ? readable(member.ceDueOn) : '';
  if (member.ceStatus === 'overdue') {
    return <div className="noconsent">CE overdue since {when} — they cannot write</div>;
  }
  if (member.ceStatus === 'due_soon') {
    return <div className="noconsent">CE due {when}</div>;
  }
  return <div className="hasconsent">CE current until {when}</div>;
}

function said(status: TeamMember['status']): string {
  return status === 'onboarding' ? 'Onboarding' : 'Inactive';
}

/** A plain date, read as a date rather than as a timestamp in some zone. */
function readable(date: string): string {
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(parsed);
}
