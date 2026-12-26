import { useState } from "react";
import { api, type FollowUp, type ScheduleView } from "../api.js";
import { Icon } from "../components/Icon.js";

/**
 * What goes out on its own.
 *
 * It used to be counts: an agent could see that a follow-up existed, and not
 * what it said, who was in it, or how to stop it.
 */
export function Automations({
  sessionId,
  view,
  error,
  textingOn,
  onChange,
  onOpenLead,
}: {
  sessionId: string;
  view: ScheduleView | null;
  error: string;
  /** False until the carriers have approved this agent's texts. */
  textingOn: boolean;
  onChange(view: ScheduleView): void;
  onOpenLead(leadId: string): void;
}) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  if (error) return <div className="ov-note">{error}</div>;
  if (!view) return <div className="ov-note">Reading the schedule…</div>;

  async function act(what: Parameters<typeof api.automate>[1]) {
    if (busy) return;
    setBusy(true);
    setProblem("");
    try {
      onChange(await api.automate(sessionId, what));
    } catch (e) {
      setProblem((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const followUps = view.followUps ?? [];
  const running = followUps.filter((f) => f.itself && !f.paused).length;
  const { waiting, into } = view.waiting ?? { waiting: 0, into: [] };
  return (
    <div className="autoview">
      {problem && <p className="formerror top" role="alert">{problem}</p>}
      {waiting > 0 && into.length > 0 && (
        <section className="card autowait">
          <div>
            <strong>
              {waiting} new {waiting === 1 ? "lead has" : "leads have"} never been followed up
            </strong>
            <p className="dim">
              They agreed to be contacted, and were here before the follow-up was. Starting it sends the first
              message right away.{!textingOn && " Anyone who agreed to texts only gets it once your texting is approved."}
            </p>
          </div>
          <button className="btn small" disabled={busy} onClick={() => act({ do: "start_waiting" })}>
            Start {into.map((n) => `“${n}”`).join(" and ")}
          </button>
        </section>
      )}
      <section className="card">
        <header className="card-head">
          <h2>
            <Icon name="bolt" size={16} /> Follow-ups
          </h2>
          <span className="dim">{running} running on {running === 1 ? "its" : "their"} own</span>
        </header>
        {followUps.length === 0 ? (
          <div className="empty">
            <p>No follow-ups in this build.</p>
          </div>
        ) : (
          <div className="flows">
            {followUps.map((f) => (
              <Flow key={f.id} f={f} busy={busy} textingOn={textingOn} act={act} onOpenLead={onOpenLead} />
            ))}
          </div>
        )}
      </section>

      <div className="ov-grid two">
        <section className="card">
          <header className="card-head">
            <h2>
              <Icon name="calendar" size={16} /> Sends that come round
            </h2>
          </header>
          {view.sends.length === 0 && (
            <div className="empty">
              <p>
                Nothing on a calendar — no birthday, holiday or yearly sends in
                this build.
              </p>
            </div>
          )}
          <ul className="rows">
            {view.sends.map((send) => (
              <li key={send.id}>
                <div>
                  <strong>{send.name}</strong>
                  <span className="dim">
                    {send.when} ·{" "}
                    {send.timezone.split("/").pop()?.replace(/_/g, " ")} ·
                    starts “{send.sequence}”
                  </span>
                </div>
                {send.audience ? (
                  <span className="consent ok">
                    {send.audience} · {send.reach}
                  </span>
                ) : (
                  // Said loudly on purpose. No group named means every contact,
                  // and for a business with a downline that is the owner's own
                  // agents.
                  <span className="consent warn">Everyone · {send.reach}</span>
                )}
              </li>
            ))}
          </ul>
        </section>

        <section className="card">
          <header className="card-head">
            <h2>
              <Icon name="users" size={16} /> Groups
            </h2>
          </header>
          {view.groups.length === 0 && <p className="dim">No groups yet.</p>}
          <ul className="rows">
            {view.groups.map((group) => (
              <li key={group.id}>
                <div>
                  <strong>{group.name}</strong>
                  <span className="dim">{group.means}</span>
                </div>
                <span className="pill">
                  {group.size} {group.size === 1 ? "person" : "people"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

const people = (n: number) => `${n} ${n === 1 ? "person" : "people"}`;

/** The one blank the sender fills in, in words an agent reads. */
const withName = (text: string) => text.replace(/\{\{?\s*first_name\s*\}?\}/g, "[first name]");

const when = (iso: string) =>
  new Date(iso).getTime() <= Date.now()
    ? "next: due now"
    : `next: ${new Date(iso).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}`;

function Flow({
  f,
  busy,
  textingOn,
  act,
  onOpenLead,
}: {
  f: FollowUp;
  busy: boolean;
  textingOn: boolean;
  act(what: Parameters<typeof api.automate>[1]): void;
  onOpenLead(leadId: string): void;
}) {
  // Each wait is counted from the message before it.
  let hours = 0;
  const steps = f.steps.map((s) => ({ ...s, day: Math.floor((hours += s.waitHours) / 24) }));
  const texts = f.steps.some((s) => s.channel === "sms" && s.to === "them");
  return (
    <article className={`flow ${f.paused ? "paused" : ""}`}>
      <div className="flow-top">
        <span className={`flow-icon ${f.channel}`}>
          <Icon name={f.channel === "email" ? "mail" : "phone"} size={16} />
        </span>
        <div>
          <strong>{f.name}</strong>
          <span className="dim">
            {f.messages} {f.messages === 1 ? "message" : "messages"} over {f.days} {f.days === 1 ? "day" : "days"}
            {f.toOwner > 0 && ` · ${f.toOwner} alert${f.toOwner === 1 ? "" : "s"} to you`}
          </span>
        </div>
        {f.paused && <span className="consent warn">Paused</span>}
      </div>
      <p className="flow-when">
        <Icon name="arrow" size={13} /> {f.startsWhen}
      </p>
      {texts && !textingOn && (
        <p className="dim small">Until your texting is approved, it goes by email to people who agreed to email.</p>
      )}
      <details className="msgseq">
        <summary>What it says</summary>
        <ol className="msglist">
          {steps.map((s, i) => (
            <li key={i} className={s.to === "you" ? "to-owner" : ""}>
              <span className="msgwhen">
                {s.day === 0 ? "Right away" : `Day ${s.day}`} · {s.to === "you" ? "alert to you" : "to them"}
              </span>
              {s.subject && <span className="msgsubject">{withName(s.subject)}</span>}
              <span className="msgbody">{withName(s.body)}</span>
            </li>
          ))}
        </ol>
      </details>
      {f.running > 0 && (
        <details className="msgseq">
          <summary>Who is in it: {people(f.running)}</summary>
          <ul className="flow-people">
            {f.people.map((p) => (
              <li key={p.leadId}>
                <button className="openlead" onClick={() => onOpenLead(p.leadId)}>{p.name}</button>
                <span className="dim">{f.paused ? "keeps their place" : when(p.nextAt)}</span>
              </li>
            ))}
            {f.running > f.people.length && <li className="dim">and {f.running - f.people.length} more</li>}
          </ul>
        </details>
      )}
      <div className="flow-stats">
        <span>
          <strong>{f.running}</strong> in it now
        </span>
        <span>
          <strong>{f.finished}</strong> finished
        </span>
        {f.stopped > 0 && (
          <span>
            <strong>{f.stopped}</strong> stopped
          </span>
        )}
        <button className="linkish" disabled={busy} onClick={() => act({ do: f.paused ? "resume" : "pause", sequenceId: f.id })}>
          {f.paused ? "Resume" : "Pause"}
        </button>
      </div>
      {f.paused && (
        <p className="dim small">
          Nobody in it is sent anything.
          {f.due > 0 && ` Resuming sends the next message to ${people(f.due)} right away.`}
        </p>
      )}
    </article>
  );
}
