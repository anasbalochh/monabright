import { useEffect, useState } from "react";
import { api, type Board, type LeadChange, type LeadDetail, type LeadFollowUp } from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { Icon } from "../components/Icon.js";
import { fromField, suggested, theirClock, toField } from "../send-time.js";

/**
 * One lead, opened from the board.
 *
 * In the order an agent asks: where are they, what is being sent, what was
 * said, and only then the record behind it. Who gets a message and how is the
 * system's decision; this page shows the decision and the reason, and takes
 * what only the agent can know.
 */
export function LeadPage({
  sessionId,
  leadId,
  board,
  busy,
  onMove,
  onBoard,
  onClose,
}: {
  sessionId: string;
  leadId: string | null;
  board: Board;
  busy: boolean;
  onMove(leadId: string, stage: string): void;
  /** Their name, contact or consent changed, so the board has too. */
  onBoard(board: Board): void;
  onClose(): void;
}) {
  const [lead, setLead] = useState<LeadDetail | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  /** How the message they just sent went. */
  const [note, setNote] = useState("");
  // A move goes through the board, and may start a follow-up.
  const stage = board.leads.find((l) => l.id === leadId)?.stage;

  useEffect(() => {
    if (!leadId) return;
    let live = true;
    setError("");
    setNote("");
    setLead((l) => (l?.id === leadId ? l : null));
    api
      .lead(sessionId, leadId)
      .then((l) => live && setLead(l))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [sessionId, leadId, stage]);

  /** True when it was saved, so a form knows whether to clear itself. */
  async function change(what: LeadChange): Promise<boolean> {
    if (!leadId || saving) return false;
    setSaving(true);
    setError("");
    setNote("");
    try {
      const after = await api.changeLead(sessionId, leadId, what);
      setLead(after);
      if (after.sent) {
        setNote(after.sent === "test" ? "Test mode: nothing was really sent." : `Sent by ${after.sent === "sms" ? "text" : "email"} just now.`);
      } else if (what.do === "send_at") setNote(`The next message goes ${when(what.at)}.`);
      if (what.do === "edit" || what.do === "consent") api.leads(sessionId).then(onBoard).catch(() => {});
      return true;
    } catch (e) {
      setError((e as Error).message);
      // Trying to send can itself change where they are, e.g. a dead address.
      if ("at" in what || what.do === "send_now") api.lead(sessionId, leadId).then(setLead).catch(() => {});
      return false;
    } finally {
      setSaving(false);
    }
  }

  const shown = lead?.id === leadId ? lead : null;
  return (
    <Drawer
      wide
      open={Boolean(leadId)}
      title={shown?.name ?? "Opening…"}
      subtitle={shown ? [shown.phone, shown.email].filter(Boolean).join(" · ") || "No contact details yet" : undefined}
      onClose={onClose}
    >
      {error && <p className="formerror top" role="alert">{error}</p>}
      {note && <p className="leadnote good" role="status">{note}</p>}
      {shown && (
        <div className="leadpage">
          {shown.optedOut && (
            <p className="leadnote warn">They opted out. Nothing more is sent to them, by text or email.</p>
          )}
          {shown.stage !== null && (
            <label className="leadstage">
              <span>Stage</span>
              <select value={shown.stage} disabled={busy || saving} onChange={(e) => onMove(shown.id, e.target.value)}>
                {/* Kept when the board has moved on, so it never shows a stage they are not in. */}
                {!board.stages.includes(shown.stage) && <option>{shown.stage}</option>}
                {board.stages.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </label>
          )}
          <FollowUps lead={shown} saving={saving} change={change} />
          <Messages lead={shown} />
          <Notes key={shown.id} lead={shown} saving={saving} change={change} />
          <Agreed lead={shown} saving={saving} change={change} />
          <Details key={`details:${shown.id}`} lead={shown} fields={board.fields ?? []} saving={saving} change={change} />
        </div>
      )}
      {!shown && !error && <p className="dim">Reading their details…</p>}
    </Drawer>
  );
}

type Change = (what: LeadChange) => Promise<boolean>;

const when = (iso: string) =>
  new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });

/** The next message's time. Anything already due goes with the next run, which is every few minutes. */
const due = (iso: string) => (new Date(iso).getTime() <= Date.now() ? "within a few minutes" : when(iso));

function FollowUps({ lead, saving, change }: { lead: LeadDetail; saving: boolean; change: Change }) {
  const [pick, setPick] = useState("");
  const [timing, setTiming] = useState("now");
  const [at, setAt] = useState("");
  const startAt = timing === "now" ? "now" : fromField(at);
  // Known from their number. Without one, nothing is said about their time.
  const clock = lead.phone ? lead.timezone : undefined;
  const emailing = lead.followUps.some((f) => f.status === "running" && f.next?.channel === "email");
  return (
    <section>
      <h3>Follow-up</h3>
      {lead.followUps.length === 0 && <p className="dim">They are not in a follow-up.</p>}
      {lead.followUps.map((f) => (
        <article className="leadflow" key={f.id}>
          <div className="leadflow-top">
            <strong>{f.name}</strong>
            <span className={`consent ${f.status === "running" ? (f.held ? "warn" : "ok") : "none"}`}>
              {f.status === "running" ? (f.held ? "Waiting" : "Running") : f.status === "finished" ? "Finished" : "Stopped"}
            </span>
          </div>
          <p className="dim small">
            {f.done} of {f.of} {f.of === 1 ? "message" : "messages"} done
          </p>
          {f.status === "running" && f.held && <p className="leadnote warn">{f.held}</p>}
          {f.status !== "finished" && f.next && <Next follow={f} />}
          {f.status === "running" && f.next && !f.held && (
            <SendWhen key={`${f.id}:${f.done}`} follow={f} timezone={clock} saving={saving} change={change} />
          )}
          <div className="leadflow-actions">
            {f.status === "running" ? (
              <>
                <button className="linkish" disabled={saving} onClick={() => change({ do: "stop", enrollmentId: f.id, replied: true })}>
                  They replied
                </button>
                <button className="linkish" disabled={saving} onClick={() => change({ do: "stop", enrollmentId: f.id })}>
                  Stop it
                </button>
              </>
            ) : lead.optedOut || (f.retired && f.status === "finished") ? null : (
              <button className="linkish" disabled={saving} onClick={() => change({ do: "start", sequenceId: f.sequenceId })}>
                {f.status === "stopped" ? "Carry on from here" : "Start it again"}
              </button>
            )}
          </div>
        </article>
      ))}
      {emailing && (
        <p className="dim small">
          An answer to an email comes to your own inbox, where Sage cannot see it. Press “They replied” and the
          follow-up stops. A reply by text stops it by itself.
        </p>
      )}
      {!lead.optedOut && lead.startable.length > 0 && (
        <div className="leadstart">
          <select value={pick} aria-label="Start a follow-up" onChange={(e) => setPick(e.target.value)}>
            <option value="">Start a follow-up…</option>
            {lead.startable.map((s) => (
              <option key={s.id} value={s.id}>{s.name}</option>
            ))}
          </select>
          <button
            className="btn small"
            disabled={!pick || !startAt || saving}
            onClick={async () => {
              if (startAt && (await change({ do: "start", sequenceId: pick, at: startAt }))) {
                setPick("");
                setTiming("now");
              }
            }}
          >
            Start
          </button>
          {pick && (
            <div className="leadwhen">
              <select
                value={timing}
                aria-label="When the first message goes"
                onChange={(e) => {
                  setTiming(e.target.value);
                  if (e.target.value === "at") setAt(suggested());
                }}
              >
                <option value="now">First message now</option>
                <option value="at">First message at a time I choose</option>
              </select>
              {timing === "at" && <TimeField value={at} timezone={clock} onChange={setAt} />}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

/** A day and a time in the agent's own clock, with the lead's beside it when it differs. */
function TimeField({ value, timezone, onChange }: { value: string; timezone?: string; onChange(v: string): void }) {
  const theirs = theirClock(value, timezone);
  return (
    <>
      <input
        className="whenfield"
        type="datetime-local"
        aria-label="Day and time, in your own time"
        value={value}
        min={toField(new Date())}
        onChange={(e) => onChange(e.target.value)}
      />
      {theirs && <span className="dim small">{theirs} for them</span>}
    </>
  );
}

/** The next message, sent now or put at a time the agent picks. */
function SendWhen({
  follow,
  timezone,
  saving,
  change,
}: {
  follow: LeadFollowUp;
  timezone?: string;
  saving: boolean;
  change: Change;
}) {
  const [picking, setPicking] = useState(false);
  const [at, setAt] = useState("");
  const what = follow.next!.to === "you" ? "alert" : follow.next!.channel === "email" ? "email" : "text";
  const iso = fromField(at);
  const step = { enrollmentId: follow.id, step: follow.done };
  if (!picking) {
    return (
      <div className="leadflow-actions">
        <button className="btn small" disabled={saving} onClick={() => change({ do: "send_now", ...step })}>
          {saving ? "One moment…" : `Send this ${what} now`}
        </button>
        <button
          className="btn plain small"
          disabled={saving}
          onClick={() => {
            const due = new Date(follow.next!.at);
            setAt(due.getTime() > Date.now() ? toField(due) : suggested());
            setPicking(true);
          }}
        >
          Choose a time
        </button>
      </div>
    );
  }
  return (
    <div className="leadwhen">
      <TimeField value={at} timezone={timezone} onChange={setAt} />
      <div className="leadflow-actions">
        <button
          className="btn small"
          disabled={saving || !iso}
          onClick={async () => {
            if (iso && (await change({ do: "send_at", ...step, at: iso }))) setPicking(false);
          }}
        >
          Set this time
        </button>
        <button className="linkish" disabled={saving} onClick={() => setPicking(false)}>
          Cancel
        </button>
      </div>
    </div>
  );
}

function Next({ follow }: { follow: LeadFollowUp }) {
  const { next, held, status } = follow;
  if (!next) return null;
  const how = next.to === "you" ? "an alert to you" : next.channel === "email" ? "email" : "text";
  return (
    <div className="leadnext">
      <span className="msgwhen">
        {status === "running" ? "Next" : "Would be next"}: {how}
        {status === "running" && !held && ` · ${due(next.at)}`}
      </span>
      <span className="msgbody">{next.body}</span>
    </div>
  );
}

function Messages({ lead }: { lead: LeadDetail }) {
  return (
    <section>
      <h3>Messages</h3>
      {lead.messages.length === 0 && <p className="dim">Nothing has been sent yet.</p>}
      <ol className="leadmsgs">
        {lead.messages.map((m) => (
          <li key={m.id} className={m.direction === "in" ? "in" : m.to === "you" ? "alert" : ""}>
            <span className="msgwhen">
              {m.direction === "in" ? "From them" : m.to === "you" ? "Alert to you" : "To them"} · {m.channel === "email" ? "email" : "text"} · {when(m.at)}
            </span>
            <span className="msgbody">{m.body}</span>
            {m.direction === "out" && <span className={`msgstate ${m.tone}`}>{m.status}</span>}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Notes({ lead, saving, change }: { lead: LeadDetail; saving: boolean; change: Change }) {
  const [note, setNote] = useState("");
  return (
    <section>
      <h3>Notes and history</h3>
      <textarea
        value={note}
        rows={2}
        aria-label="Add a note"
        placeholder="What was said on the call?"
        onChange={(e) => setNote(e.target.value)}
      />
      <button
        className="btn small"
        disabled={!note.trim() || saving}
        onClick={async () => {
          if (await change({ do: "note", body: note })) setNote("");
        }}
      >
        Add note
      </button>
      <ol className="leadhistory">
        {lead.meetings.map((m) => (
          <li key={m.id}>
            <span>
              <Icon name="calendar" size={13} /> {MEETING[m.status] ?? "Meeting"}
              {m.location ? ` · ${m.location}` : ""}
            </span>
            <span className="dim small">{when(m.startsAt)}</span>
          </li>
        ))}
        {lead.history.map((h) => (
          <li key={h.id} className={h.kind === "note" ? "note" : ""}>
            <span>{h.body}</span>
            <span className="dim small">{when(h.at)}</span>
          </li>
        ))}
        <li>
          <span>{lead.source === "manual" ? "Added by hand" : "Came in through your lead form"}</span>
          <span className="dim small">{when(lead.addedAt)}</span>
        </li>
      </ol>
    </section>
  );
}

const MEETING: Record<string, string> = {
  scheduled: "Meeting booked",
  showed: "Meeting held",
  no_show: "Did not show up",
  cancelled: "Meeting cancelled",
};

/** What they agreed to: the one thing the system has to be told. */
function Agreed({ lead, saving, change }: { lead: LeadDetail; saving: boolean; change: Change }) {
  return (
    <section>
      <h3>What they agreed to</h3>
      {(["sms", "email"] as const).map((channel) => {
        const yes = lead.agreed[channel];
        const missing = channel === "sms" ? !lead.phone : !lead.email;
        return (
          <div className="leadagreed" key={channel}>
            <div>
              <strong>{channel === "sms" ? "Texts" : "Email"}</strong>
              <span className={`consent ${yes ? "ok" : "none"}`}>{yes ? "Agreed" : "Not agreed"}</span>
            </div>
            {yes ? (
              <button className="linkish" disabled={saving} onClick={() => change({ do: "consent", channel, granted: false })}>
                They asked to stop
              </button>
            ) : lead.optedOut ? null : missing ? (
              <span className="dim small">{channel === "sms" ? "No mobile number" : "No email address"}</span>
            ) : (
              <button className="linkish" disabled={saving} onClick={() => change({ do: "consent", channel, granted: true })}>
                Record that they agreed
              </button>
            )}
          </div>
        );
      })}
      <p className="dim small">Record only what they told you. The rest is decided for you: who gets a message, and whether it goes by text or email.</p>
      {lead.consents.length > 0 && (
        <details className="leadproof">
          <summary>The record</summary>
          <ol className="leadhistory">
            {lead.consents.map((c, i) => (
              <li key={i}>
                <span>
                  {c.channel === "sms" ? "Texts" : "Email"}, {c.kind === "marketing" ? "follow-ups" : "reminders"}: {c.granted ? "yes" : "no"}
                  <em>{c.textShown}</em>
                </span>
                <span className="dim small">{when(new Date(c.at).toISOString())}</span>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

function Details({
  lead,
  fields,
  saving,
  change,
}: {
  lead: LeadDetail;
  fields: NonNullable<Board["fields"]>;
  saving: boolean;
  change: Change;
}) {
  const [form, setForm] = useState({ firstName: lead.firstName, lastName: lead.lastName, phone: lead.phone, email: lead.email });
  const [custom, setCustom] = useState<Record<string, string>>(
    Object.fromEntries(fields.map((f) => [f.key, String(lead.custom[f.key] ?? "")])),
  );
  const [saved, setSaved] = useState(false);
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => {
    setForm({ ...form, [key]: e.target.value });
    setSaved(false);
  };
  return (
    <section>
      <h3>Their details</h3>
      <div className="formgrid two">
        <label><span>First name</span><input value={form.firstName} onChange={set("firstName")} /></label>
        <label><span>Last name</span><input value={form.lastName} onChange={set("lastName")} /></label>
        <label><span>Mobile</span><input type="tel" value={form.phone} onChange={set("phone")} /></label>
        <label><span>Email</span><input type="email" value={form.email} onChange={set("email")} /></label>
        {fields.map((f) => (
          <label key={f.key}>
            <span>{f.label}</span>
            {f.kind === "select" && f.options.length ? (
              <select value={custom[f.key] ?? ""} onChange={(e) => { setCustom({ ...custom, [f.key]: e.target.value }); setSaved(false); }}>
                <option value="">—</option>
                {f.options.map((o) => <option key={o}>{o}</option>)}
              </select>
            ) : (
              <input
                type={f.kind === "date" ? "date" : f.kind === "number" ? "number" : "text"}
                value={custom[f.key] ?? ""}
                onChange={(e) => { setCustom({ ...custom, [f.key]: e.target.value }); setSaved(false); }}
              />
            )}
          </label>
        ))}
      </div>
      <div className="formactions">
        <button
          className="btn small"
          disabled={saving || !form.firstName.trim()}
          onClick={async () => setSaved(await change({ do: "edit", ...form, custom }))}
        >
          Save details
        </button>
        {saved && <span className="dim small" role="status">Saved</span>}
      </div>
    </section>
  );
}
