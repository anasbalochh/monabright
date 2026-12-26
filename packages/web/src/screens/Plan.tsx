import { useState } from 'react';
import type { SessionView } from '../api.js';

/**
 * The build plan.
 *
 * Every line here was written by an action's own preview() in
 * packages/blocks, ordered by the executor's dependency sort. Nothing on this
 * screen is prose about what might happen — it is the plan that is about to
 * run, in the order it will run.
 */
export function Plan({
  session,
  busy,
  errors,
  onBack,
  onBuild,
  onRestart,
  onLeads,
}: {
  session: SessionView;
  busy: boolean;
  errors: string[];
  onBack(): void;
  /** Whether the follow-up also starts for the people already waiting in the CRM. */
  onBuild(startOlder: boolean): void;
  onRestart(): void;
  onLeads(): void;
}) {
  const built = session.built;
  const older = session.planOlder;
  const [startOlder, setStartOlder] = useState(true);

  return (
    <div className="page">
      <div className="wrap">
        <div>
          <h2 style={{ fontSize: 24 }}>
            {built?.ok ? 'Built.' : 'This is what I am going to build'}
          </h2>
          <p className="sub" style={{ marginTop: 6 }}>
            {built?.ok
              ? built.textsWait
                ? 'Your CRM is ready. Your follow-up starts by email, and texts join once they are approved.'
                : "It's live and working for you."
              : 'In order. Approve it and it gets applied the same way every time.'}
          </p>
        </div>

        <div className="card">
          <ol className="plan-list">
            {(session.plan ?? []).map((line, i) => (
              <li key={i}>
                <span className="n">{i + 1}</span>
                <span>{line}</span>
              </li>
            ))}
          </ol>
          {/* Only what they asked for is listed. The texting setup it needs
              (opt-in consent, alerts to their phone) is one line, not steps. */}
          {(session.planSupport ?? []).length > 0 && (
            <p className="note" style={{ marginTop: 12 }}>Texting setup (opt-in consent and alerts to your phone) is included.</p>
          )}
          {(session.planMessages ?? []).length > 0 && (
            <div className="messages">
              <h3>The messages</h3>
              <p className="sub">Exactly what will be sent, and when. {'{first_name}'} becomes each person's name.</p>
              {session.planMessages!.some((seq) => seq.channel === 'sms') && (
                <p className="sub">
                  Texts go out once the carriers have approved your business. Until then the same words go by
                  email, only to people who agreed to email.
                </p>
              )}
              {session.planMessages!.map((seq) => (
                <details key={seq.name} className="msgseq">
                  <summary>
                    <strong>{seq.name}</strong> · {seq.channel === 'sms' ? 'text' : 'email'} · {seq.steps.length} messages
                  </summary>
                  <ol className="msglist">
                    {seq.steps.map((s, i) => (
                      <li key={i} className={s.audience === 'owner' ? 'to-owner' : ''}>
                        <span className="msgwhen">
                          {s.day === 0 ? 'Right away' : `Day ${s.day}`} · {s.audience === 'owner' ? 'to your phone' : 'to them'}
                        </span>
                        {s.subject && <span className="msgsubject">{s.subject}</span>}
                        <span className="msgbody">{s.body}</span>
                      </li>
                    ))}
                  </ol>
                </details>
              ))}
            </div>
          )}
          {!built?.ok && older && older.carried + older.waiting > 0 && (
            <div className="olderleads">
              <h3>The people already in your CRM</h3>
              {older.carried > 0 && (
                <p className="sub">
                  {people(older.carried)} {older.carried === 1 ? 'moves' : 'move'} onto the new pipeline, in the
                  same place as now. Moving them sends nothing.
                </p>
              )}
              {older.waiting > 0 && (
                <label className="check">
                  <input type="checkbox" checked={startOlder} onChange={(e) => setStartOlder(e.target.checked)} />
                  <span>
                    <strong>Start the new-lead follow-up for {people(older.waiting)} too</strong>
                    <em>
                      New leads who agreed to be contacted and have never been in a follow-up. The first message
                      goes as soon as this is built. Anyone who agreed to texts only gets it once your texting is
                      approved.
                    </em>
                  </span>
                </label>
              )}
            </div>
          )}
          {session.approved?.business?.entityType === 'sole_proprietor' && (
            <div className="callout" style={{ marginTop: 18 }}>
              <strong>Sized to your sending limit</strong>
              The follow-up above was checked against the sole proprietor ceiling before it was
              offered to you. If it did not fit, you would be reading a refusal here instead of a
              plan.
            </div>
          )}
        </div>

        {errors.length > 0 && (
          <div className="callout bad">
            <strong>The plan is not ready</strong>
            Nothing was built. Go back to the summary and ask for the build again.
            <details style={{ marginTop: 8 }}>
              <summary>What went wrong</summary>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {errors.map((e) => (
                  <li key={e} className="mono">{e}</li>
                ))}
              </ul>
            </details>
          </div>
        )}

        {built && !built.ok && (
          <div className="callout bad">
            <strong>The build did not finish</strong>
            Everything from this try was taken back, so you are not left with half a CRM. Try the build again.
            <details style={{ marginTop: 8 }}>
              <summary>What went wrong</summary>
              <p className="mono" style={{ margin: '6px 0 0' }}>
                {built.failedAt?.actionId}: {built.failedAt?.error}
              </p>
            </details>
          </div>
        )}

        {built?.ok && built.textsWait && (
          <div className="callout">
            <strong>Text messages are not on yet</strong>
            Carriers have to approve your business before any text can be delivered. Until then your
            follow-up goes by email to people who agreed to email. For anyone who agreed only to
            texts, the message waits and goes out after approval. Register your business on the
            Texting registration page of your CRM.
            {built.onHold && (
              <>
                {' '}What the registration still needs:
                <ul style={{ margin: '8px 0 0', paddingLeft: 18 }}>
                  {built.onHold.split('\n').filter(Boolean).map((line, i) => (
                    <li key={i}>{line}</li>
                  ))}
                </ul>
              </>
            )}
          </div>
        )}

        {built?.ok && (
          <div className="card">
            <h2>What exists now</h2>
            <div className="kv" style={{ marginTop: 12 }}>
              {(built.created ?? []).map((row) => (
                <div className="row" key={row.table}>
                  <span className="k">{BUILT_LABELS[row.table] ?? row.table.replace(/_/g, ' ')}</span>
                  <span className="v">{row.count}</span>
                </div>
              ))}
            </div>
            {built.older && built.older.carried + built.older.started > 0 && (
              <p className="sub" style={{ marginTop: 14 }}>
                {built.older.carried > 0 && `${people(built.older.carried)} moved onto the new pipeline. `}
                {built.older.started > 0 && `The follow-up started for ${people(built.older.started)} already in your CRM.`}
              </p>
            )}
            <div className="callout good" style={{ marginTop: 18 }}>
              <strong>{built.effects.length} {built.effects.length === 1 ? 'thing' : 'things'} set up</strong>
              Each one is kept against the plan you approved, so you can always see exactly what
              was built.
            </div>
          </div>
        )}

        {built?.ok && session.formUrl && (
          <div className="formlink">
            <strong>Your lead capture form is live</strong>
            <a href={session.formUrl} target="_blank" rel="noreferrer">
              {session.formUrl}
            </a>
            <p className="hint">
              Open it and send a lead through. Both consent boxes are unticked and optional —
              that is what keeps your texting registration from being rejected, so leave them
              that way.
            </p>

            {/* The carrier reviewing the campaign asks for these two URLs by
                name, so they are put in front of the owner rather than left to
                be discovered. */}
            <p className="hint">
              Your <a href={`${session.formUrl}/privacy`} target="_blank" rel="noreferrer">Privacy Policy</a>
              {' and '}
              <a href={`${session.formUrl}/terms`} target="_blank" rel="noreferrer">Terms</a> are
              published from the same details, with the wording carriers require. You will be asked
              for the Privacy Policy URL when you register to send texts.
            </p>
          </div>
        )}

        <div className="actions">
          {!built?.ok && (
            <button className="btn plain" onClick={onBack}>
              Back to the summary
            </button>
          )}
          <span className="spacer" />
          {built?.ok ? (
            <>
              <button className="btn" onClick={onLeads}>
                View lead board
              </button>
              <button className="btn plain" onClick={onRestart}>
                Start another conversation
              </button>
            </>
          ) : (
            <button className="btn" onClick={() => onBuild(Boolean(older?.waiting) && startOlder)} disabled={busy || (session.plan ?? []).length === 0}>
              {busy ? 'Building…' : 'Approve and build'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

const people = (n: number) => `${n} ${n === 1 ? 'person' : 'people'}`;

/**
 * What was built, in the agent's words. The card showed table names —
 * "sequence_steps 4" — on the last screen of the client's own build.
 */
const BUILT_LABELS: Record<string, string> = {
  sequences: 'Follow-ups',
  sequence_steps: 'Messages in them',
  triggers: 'Automatic starts',
  pipelines: 'Sales pipelines',
  stages: 'Pipeline stages',
  forms: 'Forms',
  custom_fields: 'Contact fields',
  dashboards: 'Dashboards',
  data_sources: 'Data sources',
  targets: 'Targets',
  notification_settings: 'Alerts to your phone',
  segments: 'Contact groups',
  team_members: 'Team members',
};
