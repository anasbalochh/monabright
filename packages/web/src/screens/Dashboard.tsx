import { useState } from 'react';
import { api, type DashboardView, type Signal } from '../api.js';

/**
 * Where the business stands.
 *
 * Every number on this screen is computed in code, never by the model. An
 * agent who catches a dashboard being wrong about their own production once
 * will never trust it again — so the model's only job anywhere near this is
 * wording, and it does not do arithmetic.
 *
 * The readings are typed in. WFG has no API, and a dashboard that works on day
 * one beats one that waits for a scraper that does not exist yet. Two readings
 * a week apart are enough to say whether somebody is on pace; until the second
 * one, this says so rather than drawing a flat line and implying it.
 */
export function Dashboard({
  sessionId,
  view,
  error: loadError,
  onChange,
}: {
  sessionId: string;
  view: DashboardView | null;
  /** Why it could not be read. Usually: no dashboard was in the build. */
  error?: string;
  onChange(next: DashboardView): void;
}) {
  const [recording, setRecording] = useState(false);
  const [values, setValues] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  /** The target being set or changed, or null when the form is closed. */
  const [editing, setEditing] = useState<{ key?: string; label: string; target: string; deadline: string } | null>(null);

  async function saveTarget() {
    if (!editing || busy) return;
    setBusy(true);
    setError('');
    try {
      onChange(
        await api.setTarget(sessionId, {
          ...(editing.key ? { key: editing.key } : {}),
          label: editing.label,
          target: editing.target,
          ...(editing.deadline ? { deadline: editing.deadline } : {}),
        }),
      );
      setEditing(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That target did not save.');
    } finally {
      setBusy(false);
    }
  }

  async function record() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      onChange(await api.recordSnapshot(sessionId, values));
      setValues({});
      setRecording(false);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'That did not record.');
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <p className="noconsent">{loadError}</p>;
  if (!view) return <p className="emptycol">Reading the dashboard…</p>;

  // What can be recorded: the targets, plus anything else this dashboard was
  // built to track. Free text would let a typo become a number nobody sees.
  const keys = [...new Set([...view.targets.map((t) => t.key), ...view.metrics])];
  const standing = view.signals.filter((s) => s.kind === 'standing');
  const pace = view.signals.filter((s) => s.kind === 'pace');
  const change = view.signals.filter((s) => s.kind === 'change');

  return (
    <div className="schedule">
      <h3>{view.name}</h3>

      {view.snapshotCount === 0 ? (
        // Not an error — a dashboard on its first day. Saying "0 of 60" here
        // would be inventing a reading nobody took.
        <p className="emptycol">
          Nothing recorded yet. Put today's numbers in and it starts from there.
        </p>
      ) : (
        <p className="emptycol">
          {view.snapshotCount} {view.snapshotCount === 1 ? 'reading' : 'readings'} recorded
          {view.snapshotCount === 1 && ' — one more and it can tell you whether you are on pace'}
        </p>
      )}

      {standing.map((s) => (
        <Standing key={s.key} signal={s} />
      ))}

      {pace.length > 0 && <h3>Pace</h3>}
      {pace.map((s) => (
        <Pace key={s.key} signal={s} />
      ))}

      {change.length > 0 && <h3>Since last time</h3>}
      {change.map((s) => (
        <Change key={s.key} signal={s} />
      ))}

      {view.targets.length === 0 && (
        <p className="emptycol">No target yet, so there is nothing to measure against. Set one below.</p>
      )}

      <h3>Targets</h3>
      {view.targets.map((t) => (
        <div className="aptactions" key={t.key}>
          <span>
            <strong>{t.label}</strong>: {t.target.toLocaleString()}
            {t.deadline ? ` by ${t.deadline}` : ''}
          </span>
          <button
            className="advance"
            onClick={() => setEditing({ key: t.key, label: t.label, target: String(t.target), deadline: t.deadline ?? '' })}
          >
            Change
          </button>
        </div>
      ))}
      {editing ? (
        <div className="addlead">
          <label>
            <span>What you are aiming at</span>
            <input
              value={editing.label}
              placeholder="Team premium"
              onChange={(e) => setEditing({ ...editing, label: e.target.value })}
              disabled={Boolean(editing.key)}
            />
          </label>
          <label>
            <span>Target</span>
            <input
              value={editing.target}
              placeholder="250000"
              inputMode="decimal"
              onChange={(e) => setEditing({ ...editing, target: e.target.value })}
            />
          </label>
          <label>
            <span>By (optional)</span>
            <input type="date" value={editing.deadline} onChange={(e) => setEditing({ ...editing, deadline: e.target.value })} />
          </label>
          <button className="btn" onClick={saveTarget} disabled={busy || !editing.label.trim() || !editing.target.trim()}>
            Save target
          </button>
          <button className="advance" onClick={() => setEditing(null)} disabled={busy}>
            Never mind
          </button>
        </div>
      ) : (
        <div className="aptactions">
          <button className="advance" onClick={() => setEditing({ label: '', target: '', deadline: '' })}>
            Set a target
          </button>
        </div>
      )}

      <h3>Today's numbers</h3>
      {recording ? (
        <div className="addlead">
          {keys.map((key) => (
            <label key={key}>
              <span>{label(view, key)}</span>
              <input
                value={values[key] ?? ''}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                placeholder="leave blank if you don't have it"
              />
            </label>
          ))}
          <button className="btn" onClick={record} disabled={busy}>
            Record
          </button>
          <button className="advance" onClick={() => setRecording(false)} disabled={busy}>
            Never mind
          </button>
        </div>
      ) : (
        <div className="aptactions">
          <button className="btn" onClick={() => setRecording(true)} disabled={!keys.length}>
            Record where you are
          </button>
        </div>
      )}

      {!keys.length && (
        <p className="emptycol">This dashboard tracks nothing yet, so there is nothing to record.</p>
      )}
      {error && <p className="noconsent">{error}</p>}
      {view.snapshotCount > 0 && (
        <p className="emptycol">
          Readings are kept, never overwritten — a correction is a new reading.
        </p>
      )}
    </div>
  );
}

function Standing({ signal }: { signal: Extract<Signal, { kind: 'standing' }> }) {
  const pct = Math.max(0, Math.min(1, signal.pct));
  return (
    <article className="leadcard">
      <div className="leadname">{signal.label}</div>
      <div className="leadcontact">
        {signal.current.toLocaleString()} of {signal.target.toLocaleString()}
        {signal.gap > 0 ? ` · ${signal.gap.toLocaleString()} to go` : ' · there'}
      </div>
      <div className="targetbar">
        <span style={{ width: `${Math.round(pct * 100)}%` }} />
      </div>
    </article>
  );
}

function Pace({ signal }: { signal: Extract<Signal, { kind: 'pace' }> }) {
  return (
    <article className="leadcard">
      <div className="leadname">{signal.label}</div>
      <div className="leadcontact">{signal.perWeek.toLocaleString()} a week</div>
      {signal.weeksToTarget === null ? (
        // Going nowhere, or backwards. Saying "never" would be a guess about
        // a business; saying what is true is not.
        <div className="noconsent">Not moving towards it at the moment</div>
      ) : signal.onTrack ? (
        <div className="hasconsent">
          {signal.weeksToTarget} weeks at this rate
          {signal.weeksToDeadline !== null && ` — the deadline is ${signal.weeksToDeadline} away`}
        </div>
      ) : (
        <div className="noconsent">
          {signal.weeksToTarget} weeks at this rate
          {signal.weeksToDeadline !== null && `, and the deadline is ${signal.weeksToDeadline} away`}
        </div>
      )}
    </article>
  );
}

function Change({ signal }: { signal: Extract<Signal, { kind: 'change' }> }) {
  const up = signal.delta > 0;
  return (
    <article className="leadcard">
      <div className="leadname">{signal.label}</div>
      <div className={up ? 'hasconsent' : 'noconsent'}>
        {up ? '+' : ''}
        {signal.delta.toLocaleString()} — {signal.from.toLocaleString()} to{' '}
        {signal.to.toLocaleString()}
      </div>
    </article>
  );
}

/** A target's own words where there are any, the key tidied up where not. */
function label(view: DashboardView, key: string): string {
  return view.targets.find((t) => t.key === key)?.label ?? key.replace(/_/g, ' ');
}
