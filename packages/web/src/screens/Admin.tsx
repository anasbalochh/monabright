import { useEffect, useState } from 'react';
import { api, type AdminView, type WaitingRegistration } from '../api.js';

/** Where a registration has got to, in a word. */
const STATUS: Record<string, string> = {
  blocked: 'Needs details',
  draft: 'Preparing',
  waiting: 'Waiting for your approval',
  queued: 'Approved, going to the carriers',
  submitted: 'In review',
  pending: 'In review',
  approved: 'Live',
  rejected: 'Needs changes',
};

/**
 * The registrations waiting for a decision, then every agent registered for
 * texting and the switch that pauses one of them.
 *
 * For Monabright AI's own staff. Nothing goes to the carriers, or costs
 * anything, until it is approved here. Pausing stops that agent's texts from the
 * next one on and touches nobody else; their CRM and email carry on.
 */
export function Admin() {
  const [view, setView] = useState<AdminView | null>(null);
  const [query, setQuery] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** The agent being paused, while the reason is typed. */
  const [pausing, setPausing] = useState<string | null>(null);
  const [reason, setReason] = useState('');

  useEffect(() => {
    api
      .agents()
      .then(setView)
      .catch((e: Error) => setError(e.message));
  }, []);

  async function act(run: () => Promise<AdminView>) {
    setBusy(true);
    setError('');
    try {
      setView(await run());
      setPausing(null);
      setReason('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const q = query.trim().toLowerCase();
  const agents = view?.agents;
  const shown = (agents ?? []).filter((a) => !q || `${a.name} ${a.contactName ?? ''}`.toLowerCase().includes(q));

  return (
    <div className="page">
      <div className="wrap">
        {error && <p className="err" role="alert">{error}</p>}
        <div>
          <h2 style={{ fontSize: 24 }}>Waiting for your approval</h2>
          <p className="sub" style={{ marginTop: 6 }}>
            Nothing goes to the carriers, or costs anything, until you approve it here.
          </p>
        </div>
        {view && !view.sending && (
          <div className="callout">
            Sending to the carriers is switched off. What you approve is kept and goes out once it is switched on.
          </div>
        )}
        {view && !view.waiting.length && <div className="card">Nothing is waiting.</div>}
        {view?.waiting.map((w) => (
          <Review
            key={w.fingerprint}
            waiting={w}
            busy={busy}
            onApprove={() => void act(() => api.approveRegistration(w.orgId, w.fingerprint))}
            onReturn={(why) => void act(() => api.returnRegistration(w.orgId, w.fingerprint, why))}
          />
        ))}
        <div>
          <h2 style={{ fontSize: 24 }}>Agents and their texting</h2>
          <p className="sub" style={{ marginTop: 6 }}>
            Pausing an agent stops their texts from the next one on. Nobody else is affected, and their CRM and
            emails keep working.
          </p>
        </div>
        {agents && agents.length > 8 && (
          <div className="field">
            <label htmlFor="agent-search">Search</label>
            <input id="agent-search" value={query} onChange={(e) => setQuery(e.target.value)} />
          </div>
        )}
        {agents && !agents.length && <div className="card">No agent has a texting registration yet.</div>}
        {shown.length > 0 && (
          <ul className="buildlist">
            {shown.map((a) => (
              <li key={a.orgId} style={{ flexWrap: 'wrap' }}>
                <div>
                  <strong>{a.name}</strong>
                  {a.contactName && a.contactName !== a.name && <span className="dim"> · {a.contactName}</span>}
                  <div className="dim">
                    {a.suspended
                      ? `Paused since ${new Date(a.suspended.since).toLocaleDateString()}: ${a.suspended.reason}`
                      : (STATUS[a.status] ?? a.status)}
                  </div>
                  {a.stuck && (
                    <div className="err">Stopped on our side, and tried again every hour: {a.stuck}</div>
                  )}
                </div>
                {a.suspended ? (
                  <button className="btn small" disabled={busy} onClick={() => act(() => api.resumeAgent(a.orgId))}>
                    Resume texting
                  </button>
                ) : pausing === a.orgId ? (
                  <form
                    className="field"
                    style={{ flexBasis: '100%', margin: 0 }}
                    onSubmit={(e) => {
                      e.preventDefault();
                      void act(() => api.suspendAgent(a.orgId, reason.trim()));
                    }}
                  >
                    <label htmlFor="pause-reason">Why? The agent sees this.</label>
                    <input
                      id="pause-reason"
                      autoFocus
                      maxLength={300}
                      value={reason}
                      onChange={(e) => setReason(e.target.value)}
                    />
                    <div style={{ display: 'flex', gap: 10 }}>
                      <button className="btn small" type="submit" disabled={busy || !reason.trim()}>
                        Pause texting
                      </button>
                      <button className="btn plain small" type="button" onClick={() => setPausing(null)}>
                        Cancel
                      </button>
                    </div>
                  </form>
                ) : (
                  <button
                    className="btn plain small"
                    onClick={() => {
                      setPausing(a.orgId);
                      setReason('');
                    }}
                  >
                    Pause texting
                  </button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

/** One registration as the carriers will see it, and the decision. */
function Review({
  waiting: w,
  busy,
  onApprove,
  onReturn,
}: {
  waiting: WaitingRegistration;
  busy: boolean;
  onApprove(): void;
  onReturn(why: string): void;
}) {
  const [returning, setReturning] = useState(false);
  const [why, setWhy] = useState('');
  return (
    <section className="card review">
      <div>
        <h3>{w.name}</h3>
        <span className="dim">Sent {new Date(w.sentAt).toLocaleString()}</span>
      </div>
      {w.lastRejection && (
        <div className="callout">
          <strong>The carriers refused the last attempt</strong>
          {w.lastRejection}
        </div>
      )}
      <dl className="tx-sum">
        {w.details.map((d) => (
          <div key={d.label}>
            <dt>{d.label}</dt>
            <dd>{d.value}</dd>
          </div>
        ))}
        {w.website && (
          <div>
            <dt>Website</dt>
            <dd className="wide">
              <a href={w.website} target="_blank" rel="noreferrer">
                {w.website}
              </a>
              <p className="dim">
                {w.websiteProblem ?? 'It opens. Look that it is about this business and shows the same name.'}
              </p>
            </dd>
          </div>
        )}
      </dl>
      <div>
        <h4>Texts they will send</h4>
        <ul>
          {w.messages.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      </div>
      <div>
        <h4>What the carriers are told</h4>
        <p>{w.description}</p>
        <p style={{ marginTop: 6 }}>{w.optIn}</p>
      </div>
      <div>
        <h4>What Twilio charges when you approve</h4>
        <p>{w.cost}</p>
      </div>
      {returning ? (
        <form
          className="field"
          style={{ margin: 0 }}
          onSubmit={(e) => {
            e.preventDefault();
            onReturn(why.trim());
          }}
        >
          <label htmlFor={`why-${w.orgId}`}>What should they change? The agent sees this.</label>
          <input id={`why-${w.orgId}`} autoFocus maxLength={300} value={why} onChange={(e) => setWhy(e.target.value)} />
          <div style={{ display: 'flex', gap: 10 }}>
            <button className="btn small" type="submit" disabled={busy || !why.trim()}>
              Send back
            </button>
            <button className="btn plain small" type="button" onClick={() => setReturning(false)}>
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <div style={{ display: 'flex', gap: 10 }}>
          <button className="btn" disabled={busy} onClick={onApprove}>
            Approve
          </button>
          <button className="btn plain" disabled={busy} onClick={() => setReturning(true)}>
            Send back
          </button>
        </div>
      )}
    </section>
  );
}
