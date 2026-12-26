import { useState } from 'react';
import {
  api,
  type Board,
  type DashboardView,
  type OverviewCounts,
  type Signal,
  type TeamMember,
  type TextingStatus,
} from '../api.js';
import { Drawer } from '../components/Drawer.js';
import { Avatar, Icon } from '../components/Icon.js';
import { ago, focusList, formatValue, humanKey, type FocusItem } from './focus.js';
import { setupSteps, type SetupStep } from './setup.js';

/**
 * Where the business stands.
 *
 * Every number on this screen is computed in code, never by the model. An
 * agent who catches a dashboard being wrong about their own production once
 * will never trust it again — so the model's only job anywhere near this is
 * wording, and it does not do arithmetic.
 *
 * The readings are typed in by the agent; nothing is read from WFG. Two
 * readings a week apart are enough to say whether somebody is on pace; until the second
 * one, this says so rather than drawing a flat line and implying it.
 *
 * Laid out as the brief asks for it: where you stand against the target, what
 * changed, the risks, and what to focus on — with the pipeline and the newest
 * leads beside them, because that is where the next number comes from.
 */
type Go = 'board' | 'table' | 'team' | 'schedule' | 'diary' | 'texting' | 'add' | 'sage';

export function Dashboard({
  sessionId,
  view,
  error: loadError,
  notBuilt,
  onChange,
  board,
  counts,
  texting,
  members,
  owner,
  onGo,
  onOpenLead,
}: {
  sessionId: string;
  view: DashboardView | null;
  /** Why it could not be read. */
  error?: string;
  /** The build had no dashboard: the cards for typed-in numbers are left out. */
  notBuilt?: boolean;
  onChange(next: DashboardView): void;
  board: Board;
  /** What the CRM counted by itself. Null until it is read. */
  counts: OverviewCounts | null;
  texting: TextingStatus | null;
  /** The roster, when the build has one; its risks belong in the focus list. */
  members: TeamMember[] | null;
  owner?: string;
  onGo(tab: Go): void;
  onOpenLead?(leadId: string): void;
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

  // What can be recorded: the targets, plus anything else this dashboard was
  // built to track. Free text would let a typo become a number nobody sees.
  const keys = view ? [...new Set([...view.targets.map((t) => t.key), ...view.metrics])] : [];
  const readings = view?.readings ?? [];
  const standing = (view?.signals ?? []).filter((s): s is Extract<Signal, { kind: 'standing' }> => s.kind === 'standing');
  const pace = (view?.signals ?? []).filter((s): s is Extract<Signal, { kind: 'pace' }> => s.kind === 'pace');
  const change = (view?.signals ?? []).filter((s): s is Extract<Signal, { kind: 'change' }> => s.kind === 'change');
  const focus = focusList(view, board, members);
  const needs = focus.filter((f) => f.tone !== 'good').length;
  const labelOf = (key: string) => view?.targets.find((t) => t.key === key)?.label ?? humanKey(key);

  const act = (item: FocusItem) => {
    if (item.go === 'record') setRecording(true);
    else if (item.go === 'target') setEditing({ label: '', target: '', deadline: '' });
    else if (item.go) onGo(item.go);
  };

  const hour = new Date().getHours();
  const greeting = hour < 12 ? 'Good morning' : hour < 17 ? 'Good afternoon' : 'Good evening';
  const first = owner?.split(/\s+/)[0];
  const leads = board.leads.filter((l) => !l.sample && l.onPipeline !== false);
  const thisWeek = leads.filter((l) => Date.now() - l.createdAt < 7 * 24 * 60 * 60 * 1000).length;
  // Leads per stage, counted once: the funnel used to count every stage again
  // for each of its rows, just to find the longest bar.
  const perStage = new Map<string, number>();
  for (const l of leads) perStage.set(l.stage, (perStage.get(l.stage) ?? 0) + 1);
  const widest = Math.max(1, ...board.stages.map((s) => perStage.get(s) ?? 0));

  return (
    <div className="ov">
      <section className="ov-hero">
        <div>
          <p className="ov-date">
            {new Date().toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' })}
          </p>
          <h1>
            {greeting}
            {first ? `, ${first}` : ''}.
          </h1>
          <p className="ov-sub">
            {needs > 0
              ? `${needs} ${needs === 1 ? 'thing needs' : 'things need'} you today.`
              : 'Here is where your business stands today.'}
          </p>
        </div>
        {view && keys.length > 0 && (
          <button className="btn" onClick={() => setRecording(true)}>
            <Icon name="plus" size={16} /> Record today's numbers
          </button>
        )}
      </section>

      {loadError && (
        <div className="ov-note">
          <Icon name="alert" size={16} /> {loadError}
        </div>
      )}
      {texting && <Setup steps={setupSteps(board, texting)} onGo={onGo} />}

      <section className="kpis counted" aria-label="Your CRM right now">
        <Count label="New leads" n={thisWeek} note="in the last 7 days" onOpen={() => onGo('table')} />
        <Count label="Being followed up" n={counts?.following} note="people, right now" onOpen={() => onGo('schedule')} />
        <Count label="Messages sent" n={counts?.sent} note="in the last 7 days" onOpen={() => onGo('schedule')} />
        <Count label="Meetings booked" n={counts?.meetings} note="still to come" onOpen={() => onGo('diary')} />
        {texting?.state === 'live' && (
          <Count label="Replies by text" n={counts?.replies} note="in the last 7 days" onOpen={() => onGo('table')} />
        )}
      </section>

      {!view && !loadError && !notBuilt && <div className="ov-note">Reading your numbers…</div>}

      {view && keys.length > 0 && (
        <section className="kpis">
          {keys.slice(0, 8).map((key) => (
            <Kpi
              key={key}
              label={labelOf(key)}
              metric={key}
              readings={readings}
              target={view.targets.find((t) => t.key === key)?.target}
            />
          ))}
        </section>
      )}

      <div className="ov-cols">
        <div className="ov-col">
        {!notBuilt && <section className="card ov-target">
          <header className="card-head">
            <h2>
              <Icon name="target" size={16} /> Where you stand
            </h2>
            {view && (
              <button className="linkbtn" onClick={() => setEditing({ label: '', target: '', deadline: '' })}>
                Set a target
              </button>
            )}
          </header>
          {standing.length ? (
            standing.slice(0, 2).map((s) => (
              <TargetRow
                key={s.key}
                signal={s}
                pace={pace.find((p) => p.key === s.key)}
                deadline={view?.targets.find((t) => t.key === s.key)?.deadline ?? null}
              />
            ))
          ) : view?.targets.length ? (
            <>
              {view.targets.slice(0, 2).map((t) => (
                <div className="standing standing-pending" key={t.key}>
                  <div className="ring">
                    <svg viewBox="0 0 128 128" aria-hidden="true">
                      <circle cx="64" cy="64" r="52" className="ring-track" />
                    </svg>
                    <span className="ring-pct">—</span>
                  </div>
                  <div className="standing-text">
                    <strong>{t.label}</strong>
                    <span className="standing-num">
                      <span className="dim">Target</span> {formatValue(t.key, t.target)}
                    </span>
                    <span className="dim">{t.deadline ? `By ${readable(t.deadline)} · ` : ''}No reading yet</span>
                  </div>
                </div>
              ))}
              <button className="btn small" onClick={() => setRecording(true)}>
                Record where you are
              </button>
            </>
          ) : (
            <div className="empty">
              <p>No target yet, so there is nothing to measure against.</p>
              {view && (
                <button className="btn small" onClick={() => setEditing({ label: '', target: '', deadline: '' })}>
                  Set a target
                </button>
              )}
            </div>
          )}
        </section>}

        <section className="card ov-pipe">
          <header className="card-head">
            <h2>
              <Icon name="board" size={16} /> {board.pipeline}
            </h2>
            <button className="linkbtn" onClick={() => onGo('board')}>
              Open board
            </button>
          </header>
          <div className="pipe-total">
            <strong>{leads.length}</strong> {leads.length === 1 ? 'lead' : 'leads'}
            <span className="dim"> · {thisWeek} new this week</span>
          </div>
          <div className="funnel">
            {board.stages.map((stage, i) => {
              const n = perStage.get(stage) ?? 0;
              const max = widest;
              return (
                <div className="funnel-row" key={stage}>
                  <span className="funnel-name">{stage}</span>
                  <span className="funnel-bar">
                    <span style={{ width: `${(n / max) * 100}%`, background: stageColor(i) }} />
                  </span>
                  <span className="funnel-n">{n}</span>
                </div>
              );
            })}
          </div>
        </section>

        <section className="card ov-recent">
          <header className="card-head">
            <h2>
              <Icon name="users" size={16} /> Newest leads
            </h2>
            <button className="linkbtn" onClick={() => onGo('table')}>
              All contacts
            </button>
          </header>
          {leads.length === 0 ? (
            <div className="empty">
              <p>No leads yet. Add one, or share your form and they arrive here.</p>
            </div>
          ) : (
            <ul className="recent">
              {[...leads]
                .sort((a, b) => b.createdAt - a.createdAt)
                .slice(0, 5)
                .map((lead) => (
                  <li key={lead.id}>
                    <Avatar name={lead.name} size={34} />
                    <div>
                      {onOpenLead ? (
                        <button className="openlead" onClick={() => onOpenLead(lead.id)}>
                          {lead.name}
                        </button>
                      ) : (
                        <strong>{lead.name}</strong>
                      )}
                      <span className="dim">{lead.contact || 'No contact info'}</span>
                    </div>
                    <span className="stagepill" style={{ ['--c' as string]: stageColor(board.stages.indexOf(lead.stage)) }}>
                      {lead.stage}
                    </span>
                    <span className="dim when">{ago(lead.createdAt)}</span>
                  </li>
                ))}
            </ul>
          )}
        </section>

        </div>
        <div className="ov-col">
        <section className="card ov-focus">
          <header className="card-head">
            <h2>
              <Icon name="alert" size={16} /> What to focus on
            </h2>
            <span className="pill">{needs}</span>
          </header>
          {focus.length === 0 ? (
            <div className="empty">
              <p>Nothing needs you right now.</p>
            </div>
          ) : (
            <ol className="focus">
              {focus.slice(0, 6).map((item, i) => (
                <li key={i} className={`focus-${item.tone}`}>
                  <span className="focus-dot" />
                  <div>
                    <strong>{item.title}</strong>
                    <p>{item.detail}</p>
                  </div>
                  {item.go && (
                    <button className="iconbtn" onClick={() => act(item)} aria-label="Go">
                      <Icon name="arrow" size={16} />
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </section>

        {view && (
          <section className="card ov-targets">
            <header className="card-head">
              <h2>
                <Icon name="trend" size={16} /> Targets
              </h2>
            </header>
            {view.targets.length === 0 && !editing && <p className="dim">None yet.</p>}
            <ul className="targets">
              {view.targets.map((t) => (
                <li key={t.key}>
                  <div>
                    <strong>{t.label}</strong>
                    <span className="dim">
                      {formatValue(t.key, t.target)}
                      {t.deadline ? ` by ${readable(t.deadline)}` : ''}
                    </span>
                  </div>
                  <button
                    className="linkbtn"
                    onClick={() => setEditing({ key: t.key, label: t.label, target: String(t.target), deadline: t.deadline ?? '' })}
                  >
                    Change
                  </button>
                </li>
              ))}
            </ul>
            {editing && (
              <div className="formgrid">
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
                <div className="formactions">
                  <button className="btn small" onClick={saveTarget} disabled={busy || !editing.label.trim() || !editing.target.trim()}>
                    Save target
                  </button>
                  <button className="btn plain small" onClick={() => setEditing(null)} disabled={busy}>
                    Cancel
                  </button>
                </div>
              </div>
            )}
            {error && !recording && <p className="formerror">{error}</p>}
          </section>
        )}

        {view && (
          <section className="card ov-changes">
            <header className="card-head">
              <h2>
                <Icon name="trend" size={16} /> What changed
              </h2>
              <span className="dim">{view.snapshotCount} {view.snapshotCount === 1 ? 'reading' : 'readings'}</span>
            </header>
            {change.length === 0 ? (
              <p className="dim">
                {view.snapshotCount < 2
                  ? 'Two readings and this shows what moved between them.'
                  : 'Nothing moved since the last reading.'}
              </p>
            ) : (
              <ul className="changes">
                {change.map((s) => (
                  <li key={s.key}>
                    <span>{labelOf(s.key)}</span>
                    <span className={s.delta > 0 ? 'up' : 'down'}>
                      {s.delta > 0 ? '▲' : '▼'} {formatValue(s.key, Math.abs(s.delta))}
                    </span>
                    <span className="dim">
                      {formatValue(s.key, s.from)} → {formatValue(s.key, s.to)}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <p className="dim small">Readings are kept, never overwritten — a correction is a new reading.</p>
          </section>
        )}
        </div>
      </div>

      <Drawer
        open={recording}
        title="Record today's numbers"
        subtitle="Leave out anything you don't have. Nothing is guessed."
        onClose={() => setRecording(false)}
      >
        <div className="formgrid">
          {keys.map((key) => (
            <label key={key}>
              <span>{labelOf(key)}</span>
              <input
                value={values[key] ?? ''}
                inputMode="decimal"
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                placeholder={latestOf(readings, key) === undefined ? '—' : `Last: ${latestOf(readings, key)!.toLocaleString('en-US')}`}
              />
            </label>
          ))}
        </div>
        {error && <p className="formerror">{error}</p>}
        <div className="formactions">
          <button className="btn" onClick={record} disabled={busy || !Object.values(values).some((v) => v.trim())}>
            {busy ? 'Recording…' : 'Record'}
          </button>
          <button className="btn plain" onClick={() => setRecording(false)} disabled={busy}>
            Cancel
          </button>
        </div>
      </Drawer>
    </div>
  );
}

/**
 * What is left to set up, and whose turn it is.
 *
 * Shown until all of it is done, then never again.
 */
function Setup({ steps, onGo }: { steps: SetupStep[]; onGo(to: Go): void }) {
  const done = steps.filter((s) => s.done).length;
  if (done === steps.length) return null;
  // The first thing the agent can do, so one step stands out and not three.
  const next = steps.find((s) => !s.done && !s.waiting);
  return (
    <section className="card setup">
      <header className="card-head">
        <h2>
          <Icon name="check" size={16} /> Getting set up
        </h2>
        <span className="dim">
          {done} of {steps.length} done
        </span>
      </header>
      <ol className="setup-steps">
        {steps.map((s, i) => (
          <li key={s.key} className={s.done ? 'done' : s === next ? 'next' : ''}>
            <span className="setup-n">{s.done ? <Icon name="check" size={13} /> : i + 1}</span>
            <div>
              <strong>{s.title}</strong>
              <p>{s.detail}</p>
            </div>
            {s.go && (
              <button className={s === next ? 'btn small' : 'linkbtn'} onClick={() => onGo(s.go!.to)}>
                {s.go.label}
              </button>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/** A number the CRM counted, which opens where it came from. */
function Count({ label, n, note, onOpen }: { label: string; n: number | undefined; note: string; onOpen(): void }) {
  return (
    <button className="kpi" onClick={onOpen}>
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{n ?? '—'}</strong>
      <span className="kpi-foot dim">{note}</span>
    </button>
  );
}

function Kpi({
  label,
  metric,
  readings,
  target,
}: {
  label: string;
  metric: string;
  readings: { takenAt: string; metrics: Record<string, number> }[];
  target?: number;
}) {
  const series = readings.map((r) => r.metrics[metric]).filter((v): v is number => typeof v === 'number');
  const now = series[series.length - 1];
  const before = series[series.length - 2];
  const delta = now !== undefined && before !== undefined ? now - before : null;
  return (
    <article className="kpi">
      <span className="kpi-label">{label}</span>
      <strong className="kpi-value">{now === undefined ? '—' : formatValue(metric, now)}</strong>
      <div className="kpi-foot">
        {delta === null ? (
          <span className="dim">{now === undefined ? 'Not recorded yet' : 'First reading'}</span>
        ) : delta === 0 ? (
          <span className="dim">No change</span>
        ) : (
          <span className={delta > 0 ? 'up' : delta < 0 ? 'down' : 'dim'}>
            {delta > 0 ? '▲' : delta < 0 ? '▼' : '•'} {formatValue(metric, Math.abs(delta))}
          </span>
        )}
        {target !== undefined && <span className="dim">of {formatValue(metric, target)}</span>}
      </div>
      <Spark values={series} />
    </article>
  );
}

/** A trend line from the readings as typed. Nothing drawn from one point. */
function Spark({ values }: { values: number[] }) {
  if (values.length < 2) return <svg className="spark" viewBox="0 0 100 28" aria-hidden="true" />;
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * 100, 25 - ((v - min) / span) * 22] as const);
  const line = pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  return (
    <svg className="spark" viewBox="0 0 100 28" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={`0,28 ${line} 100,28`} className="spark-fill" />
      <polyline points={line} className="spark-line" />
    </svg>
  );
}

function TargetRow({
  signal,
  pace,
  deadline,
}: {
  signal: Extract<Signal, { kind: 'standing' }>;
  pace?: Extract<Signal, { kind: 'pace' }>;
  deadline: string | null;
}) {
  const pct = Math.max(0, Math.min(1, signal.pct));
  const r = 52;
  const c = 2 * Math.PI * r;
  const tone = signal.gap <= 0 ? 'good' : pace && !pace.onTrack ? 'risk' : 'ok';
  return (
    <div className={`standing standing-${tone}`}>
      <div className="ring">
        <svg viewBox="0 0 128 128" aria-hidden="true">
          <circle cx="64" cy="64" r={r} className="ring-track" />
          <circle
            cx="64"
            cy="64"
            r={r}
            className="ring-fill"
            strokeDasharray={c}
            strokeDashoffset={c * (1 - pct)}
            transform="rotate(-90 64 64)"
          />
        </svg>
        <span className="ring-pct">{Math.round(signal.pct * 100)}%</span>
      </div>
      <div className="standing-text">
        <strong>{signal.label}</strong>
        <span className="standing-num">
          {formatValue(signal.key, signal.current)} <span className="dim">of {formatValue(signal.key, signal.target)}</span>
        </span>
        <span className="dim">
          {signal.gap > 0 ? `${formatValue(signal.key, signal.gap)} to go` : 'Target reached'}
          {deadline ? ` · by ${readable(deadline)}` : ''}
        </span>
        {pace &&
          (pace.weeksToTarget === null ? (
            <span className="chip risk">Not moving towards it</span>
          ) : (
            <span className={`chip ${pace.onTrack ? 'good' : 'risk'}`}>
              {formatValue(signal.key, pace.perWeek)} a week · {pace.onTrack ? 'on track' : 'behind'} — {pace.weeksToTarget} weeks
              {pace.weeksToDeadline !== null ? ` of ${pace.weeksToDeadline}` : ''}
            </span>
          ))}
      </div>
    </div>
  );
}

function latestOf(readings: { metrics: Record<string, number> }[], key: string): number | undefined {
  for (let i = readings.length - 1; i >= 0; i--) {
    const v = readings[i]!.metrics[key];
    if (typeof v === 'number') return v;
  }
  return undefined;
}

/** A plain date, read as a date rather than as a timestamp in some zone. */
export function readable(date: string): string {
  const parsed = new Date(`${date.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return date;
  return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }).format(parsed);
}

/** One colour per stage, in pipeline order, shared by the board and the overview. */
export function stageColor(i: number): string {
  const hues = [205, 250, 285, 55, 25, 185, 160];
  return i < 0 ? 'oklch(70% 0.02 150)' : `oklch(62% 0.1 ${hues[i % hues.length]})`;
}
