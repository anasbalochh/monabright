import { useState } from 'react';
import type { Board, ConsentRecord } from '../api.js';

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
export function Leads({
  board,
  busy,
  onAdd,
  onMove,
  onBack,
}: {
  board: Board;
  busy: boolean;
  onAdd(name: string, contact: string): void;
  onMove(leadId: string, stage: string): void;
  onBack(): void;
}) {
  const [name, setName] = useState('');
  const [contact, setContact] = useState('');
  const [layout, setLayout] = useState<'board' | 'table'>('board');

  function add() {
    const n = name.trim();
    if (!n || busy) return;
    setName('');
    setContact('');
    onAdd(n, contact.trim());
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
  const granted = records.filter((r) => r.granted);
  if (!granted.length) return <div className="noconsent">No texting consent — call only</div>;
  return (
    <div className="hasconsent">
      Texting OK · {granted.map((r) => r.kind).join(', ')}
    </div>
  );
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
          <h1>Lead tracking board</h1>
          <p className="hint">
            The columns are the stages of “{board.pipeline}” — the pipeline built from your
            conversation.
          </p>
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
      </div>

      <div className="toggle">
        <button className={layout === 'board' ? 'on' : ''} onClick={() => setLayout('board')}>
          Board
        </button>
        <button className={layout === 'table' ? 'on' : ''} onClick={() => setLayout('table')}>
          Table
        </button>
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
                    <article className="leadcard" key={lead.id}>
                      <div className="leadname">
                        {lead.name}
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
