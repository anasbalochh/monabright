import { useEffect, useMemo, useState } from "react";
import {
  api,
  type Appointment,
  type Board,
  type ConsentRecord,
  type DashboardView,
  type AddOptions,
  type Lead,
  type ScheduleView,
  type TeamMember,
} from "../api.js";
import { Drawer } from "../components/Drawer.js";
import { Avatar, Icon, type IconName } from "../components/Icon.js";
import { Appointments } from "./Appointments.js";
import { Dashboard, stageColor } from "./Dashboard.js";
import { ago } from "./focus.js";
import { Team } from "./Team.js";
import { ProfileForm } from "../components/ProfileForm.js";
import type { AgentProfile } from "../api.js";

/**
 * The CRM the build made.
 *
 * The last screen, and the one that makes the promise concrete: the columns
 * are the stages of the pipeline that was actually built, not a layout written
 * here. If the Coach chose different stages for a different agent, this board
 * is different too, with no code change.
 *
 * Laid out as a CRM an agent would pay for: the overview first — where they
 * stand, what to focus on — then the pipeline, the contacts, the meetings,
 * what goes out on its own, and the team.
 */
type Tab = "overview" | "board" | "table" | "diary" | "schedule" | "team" | "profile";

const NAV: { tab: Tab; label: string; icon: IconName; live?: boolean }[] = [
  { tab: "overview", label: "Overview", icon: "home", live: true },
  { tab: "board", label: "Pipeline", icon: "board" },
  { tab: "table", label: "Contacts", icon: "users" },
  { tab: "diary", label: "Meetings", icon: "calendar", live: true },
  { tab: "schedule", label: "Automations", icon: "bolt", live: true },
  { tab: "team", label: "Team", icon: "shield", live: true },
  { tab: "profile", label: "Profile", icon: "users", live: true },
];

/** What each tab is, in the owner's words. */
const HEADINGS: Record<
  Tab,
  { title: string; hint: (pipeline: string) => string }
> = {
  overview: { title: "Overview", hint: () => "" },
  board: {
    title: "Pipeline",
    hint: (p) =>
      `The stages of “${p}” — built from your conversation. Drag a card to move it.`,
  },
  table: {
    title: "Contacts",
    hint: (p) => `Everyone in “${p}”, and what each one agreed to.`,
  },
  diary: {
    title: "Meetings",
    hint: () => "What is booked, and which reminders have gone out.",
  },
  schedule: {
    title: "Automations",
    hint: () =>
      "Your follow-ups, what starts each one, and who is in them right now.",
  },
  team: {
    title: "Team",
    hint: () =>
      "Contract levels, licensing and CE — sorted by what needs you first.",
  },
  profile: {
    title: "Your profile",
    hint: () =>
      "What Sage reads before every conversation, so she never has to ask. Phone, email and legal details are not here — the Builder takes those when it builds.",
  },
};

export function Leads({
  board,
  busy,
  sessionId,
  owner,
  formUrl,
  onAdd,
  onMove,
  onBack,
}: {
  board: Board;
  busy: boolean;
  /** Only live sessions have a schedule; demo mode has no database to read. */
  sessionId?: string;
  owner?: string;
  /** The public lead form, once the build has published one. */
  formUrl?: string | null;
  onAdd(
    name: string,
    contact: string,
    agreed: { sms: boolean; email: boolean },
    options?: AddOptions,
  ): void;
  onMove(leadId: string, stage: string): void;
  onBack(): void;
}) {
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [email, setEmail] = useState("");
  /**
   * What the owner says this person agreed to.
   *
   * Without it a lead typed in by hand could never be followed up: the send
   * gate needs a consent row, and only the public form wrote one. Seen in
   * production — every follow-up for a hand-added lead refused no_consent.
   * Unticked by default: the owner has to assert it, not untick it.
   */
  const [agreedSms, setAgreedSms] = useState(false);
  const [agreedEmail, setAgreedEmail] = useState(false);
  /** Values for fields the build added, e.g. a recruit date. */
  const [custom, setCustom] = useState<Record<string, string>>({});
  /** Off for a recruit or a client: on file, followed up from their own date, not the sales pipeline. */
  const [onPipeline, setOnPipeline] = useState(true);
  const fields = board.fields ?? [];
  /** The name just added, highlighted until the next one. */
  const [recent, setRecent] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useState<Tab>(sessionId ? "overview" : "board");
  const [appointments, setAppointments] = useState<Appointment[] | null>(null);
  const [team, setTeam] = useState<TeamMember[] | null>(null);
  const [dashboard, setDashboard] = useState<DashboardView | null>(null);
  const [schedule, setSchedule] = useState<ScheduleView | null>(null);
  /**
   * Whatever each part failed to load, by part.
   *
   * The overview reads the dashboard and the roster together, and a build
   * with no roster is ordinary — its error must not stand in for the
   * dashboard's. "No dashboard was built" used to leave "Reading the
   * dashboard…" on screen for ever, with the reason in a variable nothing
   * rendered.
   */
  const [errors, setErrors] = useState<
    Partial<Record<"schedule" | "diary" | "team" | "dashboard", string>>
  >({});
  const fail = (part: keyof typeof errors) => (e: Error) =>
    setErrors((x) => ({ ...x, [part]: e.message }));
  /** Drag and drop on the board: the card in the air, and the column under it. */
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  /** What the agent asked to be called, from their profile, over the business contact name. */
  const [called, setCalled] = useState<string | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    api.profile().then((r) => setCalled(r.profile.preferredName)).catch(() => {});
  }, [sessionId, layout]);

  // Loaded when the tab that needs it is opened, not with the board: most
  // visits to this screen are somebody adding a lead.
  useEffect(() => {
    if (layout !== "schedule" || !sessionId || schedule) return;
    api.schedule(sessionId).then(setSchedule).catch(fail("schedule"));
  }, [layout, sessionId, schedule]);

  // Every action on the diary returns the whole list, so this only ever runs
  // for the first look.
  useEffect(() => {
    if (layout !== "diary" || !sessionId || appointments) return;
    api
      .appointments(sessionId)
      .then((r) => setAppointments(r.appointments))
      .catch(fail("diary"));
  }, [layout, sessionId, appointments]);

  useEffect(() => {
    if (
      (layout !== "team" && layout !== "overview") ||
      !sessionId ||
      team ||
      errors.team
    )
      return;
    api
      .team(sessionId)
      .then((r) => setTeam(r.members))
      .catch(fail("team"));
  }, [layout, sessionId, team, errors.team]);

  useEffect(() => {
    if (layout !== "overview" || !sessionId || dashboard || errors.dashboard)
      return;
    api.dashboard(sessionId).then(setDashboard).catch(fail("dashboard"));
  }, [layout, sessionId, dashboard, errors.dashboard]);

  // "Saved" goes away on its own; the highlight on the card stays.
  useEffect(() => {
    if (!recent) return;
    const t = setTimeout(
      () => setRecent((r) => (r === recent ? null : r)),
      6000,
    );
    return () => clearTimeout(t);
  }, [recent]);

  function add() {
    const n = name.trim();
    if (!n || busy) return;
    const p = phone.trim();
    const e = email.trim();
    setName("");
    setPhone("");
    setEmail("");
    setAgreedSms(false);
    setAgreedEmail(false);
    setRecent(n);
    setAdding(false);
    const values = Object.fromEntries(Object.entries(custom).filter(([, v]) => v.trim()));
    // A box is only ticked for a channel they gave: no texts without a mobile.
    onAdd(n, p || e, { sms: agreedSms && Boolean(p), email: agreedEmail && Boolean(e) }, {
      ...(p ? { phone: p } : {}),
      ...(e ? { email: e } : {}),
      ...(Object.keys(values).length ? { custom: values } : {}),
      ...(onPipeline ? {} : { onPipeline: false }),
    });
    setCustom({});
    setOnPipeline(true);
  }

  /** The stage after this one, or null at the end of the pipeline. */
  const next = (stage: string): string | null => {
    const i = board.stages.indexOf(stage);
    return i >= 0 && i < board.stages.length - 1 ? board.stages[i + 1]! : null;
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q
      ? board.leads.filter(
          (l) =>
            l.name.toLowerCase().includes(q) ||
            l.contact.toLowerCase().includes(q),
        )
      : board.leads;
  }, [board.leads, query]);

  const drop = (stage: string, id: string) => {
    const lead = board.leads.find((l) => l.id === id);
    if (lead && lead.stage !== stage && !busy) onMove(id, stage);
    setDragging(null);
    setOver(null);
  };

  const justSaved = recent
    ? board.leads.find((l) => l.name === recent)
    : undefined;
  const real = board.leads.filter((l) => !l.sample && l.onPipeline !== false).length;
  const tabs = NAV.filter((n) => !n.live || sessionId);

  return (
    <div className="crm">
      <aside className="crm-side">
        <div className="crm-org">
          {/* Theirs: the name they asked Sage to use, not a business name
              typed into a form, and nothing about who built it. */}
          <span className="crm-mark">
            {(called ?? owner ?? "Y").trim().charAt(0).toUpperCase()}
          </span>
          <div>
            <strong>{called ?? owner ?? "Your CRM"}</strong>
            <span>Your coach and CRM</span>
          </div>
        </div>

        <nav className="crm-nav">
          {tabs.map((n) => (
            <button
              key={n.tab}
              className={layout === n.tab ? "on" : ""}
              onClick={() => setLayout(n.tab)}
            >
              <Icon name={n.icon} size={18} />
              <span>{n.label}</span>
              {n.tab === "board" && <em>{real}</em>}
            </button>
          ))}
        </nav>

        <div className="crm-side-foot">
          {formUrl && (
            <div className="formlink">
              <span>Your lead form</span>
              <div>
                <a href={formUrl} target="_blank" rel="noreferrer">
                  Open
                </a>
                <button
                  className="linkish"
                  onClick={() => {
                    void navigator.clipboard?.writeText(formUrl).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 2000);
                    });
                  }}
                >
                  {copied ? "Copied" : "Copy link"}
                </button>
              </div>
            </div>
          )}
          <button className="crm-back" onClick={onBack}>
            <Icon name="chat" size={16} /> Talk to Sage
          </button>
        </div>
      </aside>

      <main className="crm-main">
        {layout !== "overview" && (
          <header className="crm-head">
            <div>
              <h1>{HEADINGS[layout].title}</h1>
              <p className="hint">{HEADINGS[layout].hint(board.pipeline)}</p>
            </div>
            {(layout === "board" || layout === "table") && (
              <label className="search">
                <Icon name="search" size={16} />
                <input
                  value={query}
                  placeholder="Search leads"
                  onChange={(e) => setQuery(e.target.value)}
                />
              </label>
            )}
            {(layout === "board" || layout === "table") && (
              <button className="btn" onClick={() => setAdding(true)}>
                <Icon name="plus" size={16} /> Add lead
              </button>
            )}
          </header>
        )}

        {justSaved && (
          <div className="toast" role="status">
            <Icon name="check" size={16} /> <strong>{justSaved.name}</strong>{" "}
            saved in “{justSaved.stage}”.
          </div>
        )}

        {layout === "overview" && sessionId ? (
          <>
            <Dashboard
              sessionId={sessionId}
              view={dashboard}
              error={errors.dashboard}
              onChange={setDashboard}
              board={board}
              members={team}
              owner={called ?? owner}
              onGo={(t) => setLayout(t)}
            />
            <button
              className="fab"
              onClick={() => setAdding(true)}
              aria-label="Add lead"
            >
              <Icon name="plus" size={20} /> Add lead
            </button>
          </>
        ) : layout === "board" ? (
          <div className="kanban">
            {board.stages.map((stage, i) => {
              const inStage = shown.filter((l) => l.stage === stage);
              return (
                <section
                  className={`lane ${over === stage ? "over" : ""}`}
                  key={stage}
                  style={{ ["--c" as string]: stageColor(i) }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (over !== stage) setOver(stage);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node))
                      setOver(null);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    drop(stage, e.dataTransfer.getData("text/plain"));
                  }}
                >
                  <header>
                    <span className="lane-dot" />
                    <span className="lane-name">{stage}</span>
                    <span className="lane-count">{inStage.length}</span>
                  </header>
                  <div className="lane-body">
                    {inStage.length === 0 && (
                      <p className="lane-empty">
                        {dragging ? "Drop here" : "Nothing here yet"}
                      </p>
                    )}
                    {inStage.map((lead) => (
                      <LeadCard
                        key={lead.id}
                        lead={lead}
                        fresh={Boolean(recent && lead.name === recent)}
                        dragging={dragging === lead.id}
                        onward={next(lead.stage)}
                        busy={busy}
                        onMove={onMove}
                        onDrag={setDragging}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        ) : layout === "schedule" ? (
          <Schedule view={schedule} error={errors.schedule ?? ""} />
        ) : layout === "diary" ? (
          <div className="panelwrap">
            <Appointments
              sessionId={sessionId!}
              leads={board.leads.filter((l) => l.onPipeline !== false)}
              appointments={appointments}
              error={errors.diary}
              onChange={setAppointments}
            />
          </div>
        ) : layout === "profile" ? (
          <ProfilePage />
        ) : layout === "team" ? (
          <Team
            sessionId={sessionId!}
            members={team}
            error={errors.team}
            onChange={setTeam}
          />
        ) : (
          <section className="card">
            <div className="tablewrap">
              <table className="datatable">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Contact</th>
                    <th>Stage</th>
                    <th>Can reach by</th>
                    <th>Added</th>
                  </tr>
                </thead>
                <tbody>
                  {shown.map((lead) => (
                    <tr
                      key={lead.id}
                      className={recent && lead.name === recent ? "fresh" : ""}
                    >
                      <td>
                        <div className="person">
                          <Avatar name={lead.name} size={30} />
                          <div>
                            <strong>{lead.name}</strong>
                            {lead.sample && (
                              <span className="sample">Sample</span>
                            )}
                          </div>
                        </div>
                      </td>
                      <td>{lead.contact || <span className="dim">—</span>}</td>
                      <td>
                        {lead.onPipeline === false ? (
                          <span className="stagepill" style={{ ["--c" as string]: "oklch(52% 0.04 150)" }}>
                            {offPipelineLabel(lead, fields)}
                          </span>
                        ) : (
                          <span
                            className="stagepill"
                            style={{
                              ["--c" as string]: stageColor(
                                board.stages.indexOf(lead.stage),
                              ),
                            }}
                          >
                            {lead.stage}
                          </span>
                        )}
                      </td>
                      <td>
                        {lead.consents ? (
                          <Consent records={lead.consents} />
                        ) : (
                          <span className="dim">—</span>
                        )}
                      </td>
                      <td className="dim">{ago(lead.createdAt)}</td>
                    </tr>
                  ))}
                  {shown.length === 0 && (
                    <tr>
                      <td colSpan={5} className="dim center">
                        {query ? "Nobody matches that." : "No leads yet."}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </main>

      <Drawer
        open={adding}
        title="Add a lead"
        subtitle={`They go into “${board.stages[0] ?? board.pipeline}”, and the follow-up for that stage starts.`}
        onClose={() => setAdding(false)}
      >
        <div className="formgrid">
          <label>
            <span>Name</span>
            <input
              autoFocus
              value={name}
              placeholder="Who came in?"
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && add()}
            />
          </label>
          <label>
            <span>Mobile</span>
            <input
              type="tel"
              value={phone}
              placeholder="305-555-0142"
              onChange={(e) => {
                setPhone(e.target.value);
                if (!e.target.value.trim()) setAgreedSms(false);
              }}
              onKeyDown={(e) => e.key === "Enter" && add()}
            />
          </label>
          <label>
            <span>Email</span>
            <input
              type="email"
              value={email}
              placeholder="name@example.com"
              onChange={(e) => {
                setEmail(e.target.value);
                if (!e.target.value.trim()) setAgreedEmail(false);
              }}
              onKeyDown={(e) => e.key === "Enter" && add()}
            />
          </label>
        </div>
        {fields.length > 0 && (
          <div className="formgrid" style={{ marginTop: 14 }}>
            {fields.map((f) => (
              <label key={f.key}>
                <span>{f.label}</span>
                {f.kind === "select" && f.options.length ? (
                  <select value={custom[f.key] ?? ""} onChange={(e) => setCustom({ ...custom, [f.key]: e.target.value })}>
                    <option value="">—</option>
                    {f.options.map((o) => (
                      <option key={o}>{o}</option>
                    ))}
                  </select>
                ) : (
                  <input
                    type={f.kind === "date" ? "date" : f.kind === "number" ? "number" : "text"}
                    value={custom[f.key] ?? ""}
                    onChange={(e) => setCustom({ ...custom, [f.key]: e.target.value })}
                  />
                )}
              </label>
            ))}
          </div>
        )}
        {fields.length > 0 && (
          <label className="check" style={{ marginTop: 12 }}>
            <input type="checkbox" checked={onPipeline} onChange={(e) => setOnPipeline(e.target.checked)} />
            <span>
              <strong>Put them on your sales pipeline</strong>
              <em>
                Untick for a recruit or a client: they are kept on file and their own follow-up starts from the
                date above, without the “{board.stages[0] ?? "new lead"}” sales follow-up.
              </em>
            </span>
          </label>
        )}
        <fieldset className="agreed">
          <legend>They agreed to be contacted by</legend>
          <label className="check">
            <input
              type="checkbox"
              checked={agreedSms}
              disabled={!phone.trim()}
              onChange={(e) => setAgreedSms(e.target.checked)}
            />
            <span>
              <strong>Text</strong>
              <em>{phone.trim() ? "Follow-up texts, with STOP to opt out" : "Add their mobile to choose this"}</em>
            </span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={agreedEmail}
              disabled={!email.trim()}
              onChange={(e) => setAgreedEmail(e.target.checked)}
            />
            <span>
              <strong>Email</strong>
              <em>{email.trim() ? "Follow-up emails, with an unsubscribe link" : "Add their email to choose this"}</em>
            </span>
          </label>
          <p className="dim small">
            Tick only what they actually agreed to. Nothing is sent without it.
          </p>
        </fieldset>
        <div className="formactions">
          <button className="btn" onClick={add} disabled={busy || !name.trim()}>
            Add lead
          </button>
          <button className="btn plain" onClick={() => setAdding(false)}>
            Cancel
          </button>
        </div>
      </Drawer>
    </div>
  );
}

function LeadCard({
  lead,
  fresh,
  dragging,
  onward,
  busy,
  onMove,
  onDrag,
}: {
  lead: Lead;
  fresh: boolean;
  dragging: boolean;
  onward: string | null;
  busy: boolean;
  onMove(leadId: string, stage: string): void;
  onDrag(id: string | null): void;
}) {
  const email = lead.contact.includes("@");
  return (
    <article
      className={`kcard ${fresh ? "fresh" : ""} ${dragging ? "dragging" : ""}`}
      draggable={!busy}
      onDragStart={(e) => {
        e.dataTransfer.setData("text/plain", lead.id);
        e.dataTransfer.effectAllowed = "move";
        onDrag(lead.id);
      }}
      onDragEnd={() => onDrag(null)}
    >
      <div className="kcard-top">
        <Avatar name={lead.name} size={34} />
        <div className="kcard-id">
          <strong>{lead.name}</strong>
          {lead.contact ? (
            <span>
              <Icon name={email ? "mail" : "phone"} size={12} /> {lead.contact}
            </span>
          ) : (
            <span className="dim">No contact info</span>
          )}
        </div>
        {fresh && <span className="justadded">New</span>}
        {lead.sample && <span className="sample">Sample</span>}
      </div>
      <div className="kcard-foot">
        {lead.consents ? <Consent records={lead.consents} /> : <span />}
        <span className="dim when">{ago(lead.createdAt)}</span>
      </div>
      {onward && (
        <button
          className="kmove"
          disabled={busy}
          onClick={() => onMove(lead.id, onward)}
        >
          Move to {onward} <Icon name="arrow" size={13} />
        </button>
      )}
    </article>
  );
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
  const granted = new Set(
    records.filter((r) => r.granted).map((r) => r.channel),
  );
  if (!granted.size) return <span className="consent none">Call only</span>;
  return (
    <span className="consents">
      {granted.has("sms") && <span className="consent ok">Text ✓</span>}
      {granted.has("email") && <span className="consent ok">Email ✓</span>}
    </span>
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
function Schedule({
  view,
  error,
}: {
  view: ScheduleView | null;
  error: string;
}) {
  if (error) return <div className="ov-note">{error}</div>;
  if (!view) return <div className="ov-note">Reading the schedule…</div>;

  const followUps = view.followUps ?? [];
  return (
    <div className="autoview">
      <section className="card">
        <header className="card-head">
          <h2>
            <Icon name="bolt" size={16} /> Follow-ups
          </h2>
          <span className="dim">{followUps.length} running on their own</span>
        </header>
        {followUps.length === 0 ? (
          <div className="empty">
            <p>No follow-ups in this build.</p>
          </div>
        ) : (
          <div className="flows">
            {followUps.map((f) => (
              <article className="flow" key={f.id}>
                <div className="flow-top">
                  <span className={`flow-icon ${f.channel}`}>
                    <Icon
                      name={f.channel === "email" ? "mail" : "phone"}
                      size={16}
                    />
                  </span>
                  <div>
                    <strong>{f.name}</strong>
                    <span className="dim">
                      {f.messages} {f.messages === 1 ? "message" : "messages"}{" "}
                      over {f.days} {f.days === 1 ? "day" : "days"}
                      {f.toOwner > 0 &&
                        ` · ${f.toOwner} alert${f.toOwner === 1 ? "" : "s"} to your phone`}
                    </span>
                  </div>
                </div>
                <p className="flow-when">
                  <Icon name="arrow" size={13} /> {f.startsWhen}
                </p>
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
                </div>
              </article>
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

/** 'Recruit Date · Oct 1' for someone on file but not on the pipeline. */
function offPipelineLabel(lead: Lead, fields: { key: string; label: string; kind: string }[]): string {
  const dated = fields.find((f) => f.kind === 'date' && lead.custom?.[f.key]);
  if (!dated) return 'Not on the pipeline';
  const raw = String(lead.custom![dated.key]);
  const d = new Date(raw + 'T00:00:00Z');
  const when = Number.isNaN(d.getTime())
    ? raw
    : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return dated.label + ' · ' + when;
}

/**
 * The sign-up profile, editable from the CRM.
 *
 * Sign-up asks for it once; an account made before that, or an agent whose
 * level or states changed, needs somewhere to correct it. Not in the
 * conversation screen: the coach brief keeps what Sage knows out of the chat.
 */
function ProfilePage() {
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api
      .profile()
      .then((r) => setProfile(r.profile))
      .catch((e: Error) => setError(e.message));
  }, []);
  if (error) return <div className="ov-note">{error}</div>;
  if (!profile) return <div className="ov-note">Reading your profile…</div>;
  return (
    <section className="card" style={{ maxWidth: 640 }}>
      <ProfileForm
        key={JSON.stringify(profile)}
        initial={profile}
        submitLabel="Save profile"
        onSaved={(p) => {
          setProfile(p);
          setSaved(true);
          setTimeout(() => setSaved(false), 2500);
        }}
      />
      {saved && <p className="hasconsent" style={{ marginTop: 10 }}>Saved. Sage will use this from your next message.</p>}
    </section>
  );
}
