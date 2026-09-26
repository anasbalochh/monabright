import { useState } from 'react';
import { api, type TeamMember } from '../api.js';
import { Drawer } from '../components/Drawer.js';
import { Avatar, Icon } from '../components/Icon.js';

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
  if (loadError) {
    return (
      <div className="card empty wide">
        <Icon name="shield" size={22} />
        <p>{loadError}</p>
        <p className="dim">
          Team tracking comes with a build for a team leader: contract levels, licensing, CE and chargeback exposure.
        </p>
      </div>
    );
  }
  if (!members) return <div className="ov-note">Reading the roster…</div>;

  const exposure = members.reduce((total, m) => total + m.chargebackExposureUsd, 0);
  const overdue = members.filter((m) => m.ceStatus === 'overdue').length;
  const dueSoon = members.filter((m) => m.ceStatus === 'due_soon').length;
  const active = members.filter((m) => m.status === 'active').length;
  const most = Math.max(1, ...members.map((m) => m.chargebackExposureUsd));

  return (
    <div className="teamview">
      <section className="kpis small">
        <article className="kpi">
          <span className="kpi-label">On the roster</span>
          <strong className="kpi-value">{members.length}</strong>
          <div className="kpi-foot">
            <span className="dim">{active} active</span>
          </div>
        </article>
        <article className={`kpi ${overdue ? 'kpi-risk' : ''}`}>
          <span className="kpi-label">CE overdue</span>
          <strong className="kpi-value">{overdue}</strong>
          <div className="kpi-foot">
            <span className="dim">{overdue ? 'cannot write until done' : 'nobody'}</span>
          </div>
        </article>
        <article className={`kpi ${dueSoon ? 'kpi-warn' : ''}`}>
          <span className="kpi-label">CE due in 60 days</span>
          <strong className="kpi-value">{dueSoon}</strong>
          <div className="kpi-foot">
            <span className="dim">still fixable</span>
          </div>
        </article>
        <article className={`kpi ${exposure ? 'kpi-warn' : ''}`}>
          <span className="kpi-label">Chargeback exposure</span>
          <strong className="kpi-value">${exposure.toLocaleString('en-US')}</strong>
          <div className="kpi-foot">
            <span className="dim">if their business lapsed</span>
          </div>
        </article>
      </section>

      <section className="card">
        <header className="card-head">
          <h2>
            <Icon name="shield" size={16} /> Roster
          </h2>
          <span className="dim grow">Sorted by what needs you first</span>
          <button className="btn small" onClick={() => open()}>
            <Icon name="plus" size={15} /> Add somebody
          </button>
        </header>
        {members.length === 0 ? (
          <div className="empty">
            <p>Nobody on the roster yet.</p>
            <button className="btn small" onClick={() => open()}>
              Add somebody
            </button>
          </div>
        ) : (
          <div className="tablewrap">
            <table className="datatable">
              <thead>
                <tr>
                  <th>Agent</th>
                  <th>Level</th>
                  <th>Licensed in</th>
                  <th>CE</th>
                  <th>Chargeback exposure</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {members.map((member) => (
                  <tr key={member.id}>
                    <td>
                      <div className="person">
                        <Avatar name={member.name} size={30} />
                        <div>
                          <strong>{member.name}</strong>
                          <span className="dim">
                            {member.status === 'active' ? 'Active' : said(member.status)}
                            {member.overridePoints !== null && ` · ${member.overridePoints} override pts`}
                          </span>
                        </div>
                      </div>
                    </td>
                    <td>
                      {member.contractLevel ? (
                        <span className="levelpill">{member.contractLevel}</span>
                      ) : (
                        <span className="dim">—</span>
                      )}
                    </td>
                    <td>
                      {member.statesLicensed.length ? (
                        member.statesLicensed.join(', ')
                      ) : (
                        <span className="dim">None recorded</span>
                      )}
                    </td>
                    <td>
                      <CeLine member={member} />
                    </td>
                    <td>
                      {member.chargebackExposureUsd > 0 ? (
                        <div className="exposure">
                          <span>${member.chargebackExposureUsd.toLocaleString('en-US')}</span>
                          <span className="exposurebar">
                            <span style={{ width: `${(member.chargebackExposureUsd / most) * 100}%` }} />
                          </span>
                        </div>
                      ) : (
                        <span className="dim">None</span>
                      )}
                    </td>
                    <td className="right">
                      <button className="linkbtn" disabled={busy} onClick={() => open(member)}>
                        Edit
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <Drawer
        open={Boolean(editing)}
        title={editing === 'new' ? 'Add someone to the team' : 'Correct this record'}
        subtitle="Contract level, licensing and CE — what you would otherwise track from memory."
        onClose={() => setEditing(null)}
      >
        <div className="formgrid">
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
            <span>States licensed</span>
            <input
              value={form.statesLicensed ?? ''}
              onChange={(e) => setForm({ ...form, statesLicensed: e.target.value })}
              placeholder="TX, OK, LA"
            />
          </label>
          <label>
            <span>CE due</span>
            <input type="date" value={form.ceDueOn ?? ''} onChange={(e) => setForm({ ...form, ceDueOn: e.target.value })} />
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
            <span>Chargeback exposure ($)</span>
            <input
              value={form.chargebackExposureUsd ?? ''}
              inputMode="decimal"
              onChange={(e) => setForm({ ...form, chargebackExposureUsd: e.target.value })}
            />
          </label>
          <label>
            <span>Status</span>
            <select value={form.status ?? 'active'} onChange={(e) => setForm({ ...form, status: e.target.value })}>
              <option value="active">Active</option>
              <option value="onboarding">Onboarding</option>
              <option value="inactive">Inactive</option>
            </select>
          </label>
        </div>
        {error && <p className="formerror">{error}</p>}
        <div className="formactions">
          <button className="btn" onClick={save} disabled={busy || !form.name?.trim()}>
            {busy ? 'Saving…' : editing === 'new' ? 'Add them' : 'Save'}
          </button>
          <button className="btn plain" onClick={() => setEditing(null)} disabled={busy}>
            Cancel
          </button>
        </div>
      </Drawer>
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
    return <span className="cepill unknown">No date on file</span>;
  }
  const when = member.ceDueOn ? readable(member.ceDueOn) : '';
  if (member.ceStatus === 'overdue') {
    return (
      <span className="cepill overdue" title="They cannot write until it is done">
        Overdue · {when}
      </span>
    );
  }
  if (member.ceStatus === 'due_soon') {
    return <span className="cepill soon">Due {when}</span>;
  }
  return <span className="cepill current">Current · {when}</span>;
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
