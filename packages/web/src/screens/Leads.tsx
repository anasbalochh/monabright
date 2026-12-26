import { useEffect, useMemo, useState } from "react";
import {
  api,
  type Appointment,
  type Board,
  type ConsentRecord,
  type DashboardView,
  type AddOptions,
  type Lead,
  type OverviewCounts,
  type ScheduleView,
  type TeamMember,
} from "../api.js";
import { grantedChannels } from "../consent.js";
import { Drawer } from "../components/Drawer.js";
import { Avatar, Icon, type IconName } from "../components/Icon.js";
import { Appointments } from "./Appointments.js";
import { Automations } from "./Automations.js";
import { Dashboard, stageColor } from "./Dashboard.js";
import { ago } from "./focus.js";
import { Team } from "./Team.js";
import { Texting } from "./Texting.js";
import { LeadPage } from "./LeadPage.js";
import { TEXTING_LABEL } from "../texting-words.js";
import { addedWords, fromField, startsNow, suggested, toField } from "../send-time.js";
import { ProfileForm } from "../components/ProfileForm.js";
import type { AgentProfile, AlertSettings, TextingStatus } from "../api.js";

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
type Tab = "overview" | "board" | "table" | "diary" | "schedule" | "texting" | "team" | "profile";

const NAV: { tab: Tab; label: string; icon: IconName; live?: boolean }[] = [
  { tab: "overview", label: "Overview", icon: "home", live: true },
  { tab: "board", label: "Pipeline", icon: "board" },
  { tab: "table", label: "Contacts", icon: "users" },
  { tab: "diary", label: "Meetings", icon: "calendar", live: true },
  { tab: "schedule", label: "Automations", icon: "bolt", live: true },
  { tab: "texting", label: "Texting registration", icon: "chat", live: true },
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
  texting: {
    title: "Texting registration",
    hint: () =>
      "Your own registration with the US phone carriers, made through Twilio: your business, your website, your number and your campaign.",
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
  onBoard,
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
  ): Promise<Board>;
  onMove(leadId: string, stage: string): Promise<Board>;
  onBoard(board: Board): void;
  onBack(): void;
}) {
  /** The lead that is open. Live only: demo mode has nothing on file to open. */
  const [open, setOpen] = useState<string | null>(null);
  const openLead = sessionId ? setOpen : undefined;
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
  /** When their first message goes: at once, at a time, or not until it is started by hand. */
  const [first, setFirst] = useState<"now" | "at" | "none">("now");
  const [firstAt, setFirstAt] = useState("");
  const [saving, setSaving] = useState(false);
  const [addError, setAddError] = useState("");
  /** The lead just added, highlighted until the next one. */
  const [recent, setRecent] = useState<string | null>(null);
  /** What the last thing they did set off, or why it did not work. */
  const [toast, setToast] = useState<{ who?: string; words: string; bad?: boolean; leadId?: string } | null>(null);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  const [layout, setLayout] = useState<Tab>(sessionId ? "overview" : "board");
  const [appointments, setAppointments] = useState<Appointment[] | null>(null);
  const [team, setTeam] = useState<TeamMember[] | null>(null);
  const [dashboard, setDashboard] = useState<DashboardView | null>(null);
  /** The build had no dashboard to type numbers into, which is ordinary and no error. */
  const [noDashboard, setNoDashboard] = useState(false);
  const [counts, setCounts] = useState<OverviewCounts | null>(null);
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

  /** Whether their texts can go out yet, and if not, what they wait on. */
  const [texting, setTexting] = useState<TextingStatus | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    api.texting(sessionId).then(setTexting).catch(() => {});
  }, [sessionId]);

  // "Try again" is opening the page again, so what failed last time is
  // forgotten first: the roster and the dashboard are only asked for while
  // nothing went wrong, and once it had they stayed broken until a reload.
  useEffect(() => setErrors({}), [layout]);

  // Loaded when the tab that needs it is opened, not with the board: most
  // visits to this screen are somebody adding a lead. Read again each time,
  // and when a lead opened from it is closed: who is in what has changed.
  useEffect(() => {
    if (layout !== "schedule" || !sessionId || open) return;
    api
      .schedule(sessionId)
      .then((view) => {
        setSchedule(view);
        setErrors(({ schedule: _, ...rest }) => rest);
      })
      .catch(fail("schedule"));
  }, [layout, sessionId, open]);

  // Counted by the CRM, so it is right again after every lead added or moved.
  useEffect(() => {
    if (layout !== "overview" || !sessionId) return;
    api.overview(sessionId).then(setCounts).catch(() => {});
  }, [layout, sessionId, board]);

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
    if (layout !== "overview" || !sessionId || dashboard || noDashboard || errors.dashboard)
      return;
    api
      .dashboard(sessionId)
      .then(setDashboard)
      .catch((e: Error & { status?: number }) =>
        e.status === 409 ? setNoDashboard(true) : fail("dashboard")(e),
      );
  }, [layout, sessionId, dashboard, noDashboard, errors.dashboard]);

  // It goes away on its own, and stays longer when there is something to act on.
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => {
      setToast(null);
      setRecent(null);
    }, toast.bad ? 15_000 : 9_000);
    return () => clearTimeout(t);
  }, [toast]);

  // A box is only ticked for a channel they gave: no texts without a mobile.
  const agreed = { sms: agreedSms && Boolean(phone.trim()), email: agreedEmail && Boolean(email.trim()) };
  /** Adding them would send something, so when is worth asking. */
  const mayWrite = startsNow(board).length > 0 && onPipeline;
  const willWrite = mayWrite && (agreed.sms || agreed.email);

  /** The form keeps what was typed until the server has it. */
  async function add() {
    const n = name.trim();
    if (!n || busy || saving) return;
    const p = phone.trim();
    const e = email.trim();
    const at = first === "at" ? fromField(firstAt) : null;
    if (willWrite && first === "at" && !at) return setAddError("Choose the day and the time of the first message.");
    const values = Object.fromEntries(Object.entries(custom).filter(([, v]) => v.trim()));
    setSaving(true);
    setAddError("");
    try {
      const after = await onAdd(n, p || e, agreed, {
        ...(p ? { phone: p } : {}),
        ...(e ? { email: e } : {}),
        ...(Object.keys(values).length ? { custom: values } : {}),
        ...(onPipeline ? {} : { onPipeline: false }),
        ...(willWrite ? { first: at ?? first } : {}),
      });
      const leadId = after.did?.leadId;
      setToast({
        who: n,
        ...(leadId ? { leadId } : {}),
        ...addedWords(after, { agreed: agreed.sms || agreed.email, first, ...(at ? { at } : {}) }),
      });
      setRecent(leadId ?? null);
      setAdding(false);
      setName("");
      setPhone("");
      setEmail("");
      setAgreedSms(false);
      setAgreedEmail(false);
      setCustom({});
      setOnPipeline(true);
      setFirst("now");
      setFirstAt("");
    } catch (err) {
      setAddError((err as Error).message);
    } finally {
      setSaving(false);
    }
  }

  /** Moving somebody can start a follow-up, so it says when it did. */
  async function move(leadId: string, stage: string) {
    const who = board.leads.find((l) => l.id === leadId)?.name;
    try {
      const after = await onMove(leadId, stage);
      const started = after.did?.started ?? [];
      if (started.length) {
        setToast({
          ...(who ? { who } : {}),
          leadId,
          words: `Moved to “${stage}”. ${started.map((s) => `“${s}”`).join(" and ")} started. Open them to send the first message now or choose a time.`,
        });
      }
    } catch (err) {
      setToast({ ...(who ? { who } : {}), words: `Not moved. ${(err as Error).message}`, bad: true });
    }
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

  /**
   * The leads in each lane, sorted once. Each lane used to go through every
   * lead, and dragging a card redraws the board on every mouse move.
   */
  const byStage = useMemo(() => {
    const lanes = new Map<string, Lead[]>();
    for (const l of shown) {
      const lane = lanes.get(l.stage);
      if (lane) lane.push(l);
      else lanes.set(l.stage, [l]);
    }
    return lanes;
  }, [shown]);

  const drop = (stage: string, id: string) => {
    const lead = board.leads.find((l) => l.id === id);
    if (lead && lead.stage !== stage && !busy) void move(id, stage);
    setDragging(null);
    setOver(null);
  };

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
          {texting && (
            <div className="formlink texting">
              <span>Text messages</span>
              <strong>{TEXTING_LABEL[texting.state]}</strong>
              <button className="linkish" onClick={() => setLayout("texting")}>
                Open registration
              </button>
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

        {toast && (
          <div className={toast.bad ? "toast bad" : "toast"} role={toast.bad ? "alert" : "status"}>
            <span>
              {toast.who && <strong>{toast.who}. </strong>}
              {toast.words}
            </span>
            {toast.leadId && openLead && open !== toast.leadId && (
              <button
                onClick={() => {
                  setOpen(toast.leadId!);
                  setToast(null);
                }}
              >
                Open
              </button>
            )}
            <button aria-label="Dismiss" onClick={() => setToast(null)}>
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

        {layout === "overview" && sessionId ? (
          <>
            <Dashboard
              sessionId={sessionId}
              view={dashboard}
              error={errors.dashboard}
              notBuilt={noDashboard}
              onChange={setDashboard}
              board={board}
              counts={counts}
              texting={texting}
              members={team}
              owner={called ?? owner}
              onGo={(t) => (t === "add" ? setAdding(true) : t === "sage" ? onBack() : setLayout(t))}
              onOpenLead={openLead}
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
              const inStage = byStage.get(stage) ?? [];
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
                        fresh={recent === lead.id}
                        dragging={dragging === lead.id}
                        onward={next(lead.stage)}
                        busy={busy}
                        onMove={move}
                        onDrag={setDragging}
                        onOpen={openLead}
                      />
                    ))}
                  </div>
                </section>
              );
            })}
          </div>
        ) : layout === "schedule" ? (
          <Automations
            sessionId={sessionId!}
            view={schedule}
            error={errors.schedule ?? ""}
            textingOn={texting?.state === "live"}
            onChange={(view) => {
              setSchedule(view);
              // The board says which follow-ups a new lead starts.
              api.leads(sessionId!).then(onBoard).catch(() => {});
            }}
            onOpenLead={setOpen}
          />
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
          <ProfilePage sessionId={sessionId} />
        ) : layout === "texting" ? (
          <Texting sessionId={sessionId!} texting={texting} onChange={setTexting} />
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
                      className={recent === lead.id ? "fresh" : ""}
                    >
                      <td>
                        <div className="person">
                          <Avatar name={lead.name} size={30} />
                          <div>
                            <OpenLead lead={lead} onOpen={openLead} />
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
                          <Consent records={lead.consents} optedOut={lead.optedOut} />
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

      {sessionId && (
        <LeadPage
          sessionId={sessionId}
          leadId={open}
          board={board}
          busy={busy}
          onMove={move}
          onBoard={onBoard}
          onClose={() => setOpen(null)}
        />
      )}

      <Drawer
        open={adding}
        title="Add a lead"
        subtitle={addLeadPromise(board)}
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
        {/* Shown from the start: hidden until a box was ticked, nobody knew it was there. */}
        {mayWrite && (
          <fieldset className="agreed" disabled={!willWrite}>
            <legend>When should the first message go?</legend>
            {!willWrite && <p className="dim small">Tick Text or Email above, then choose here.</p>}
            <label className="check">
              <input type="radio" name="first" checked={willWrite && first === "now"} onChange={() => setFirst("now")} />
              <span>
                <strong>Send it now</strong>
                <em>{startsNow(board).map((s) => `“${s}”`).join(" and ")} starts as soon as you add them</em>
              </span>
            </label>
            <label className="check">
              <input
                type="radio"
                name="first"
                checked={willWrite && first === "at"}
                onChange={() => {
                  setFirst("at");
                  if (!firstAt) setFirstAt(suggested());
                }}
              />
              <span>
                <strong>At a time I choose</strong>
                <em>The messages after it keep their usual gaps</em>
              </span>
            </label>
            {willWrite && first === "at" && (
              <input
                className="whenfield"
                type="datetime-local"
                aria-label="Day and time of the first message, in your own time"
                value={firstAt}
                min={toField(new Date())}
                onChange={(e) => setFirstAt(e.target.value)}
              />
            )}
            <label className="check">
              <input type="radio" name="first" checked={willWrite && first === "none"} onChange={() => setFirst("none")} />
              <span>
                <strong>Not yet</strong>
                <em>Only save them. You start the follow-up yourself, on their page</em>
              </span>
            </label>
          </fieldset>
        )}
        {addError && <p className="formerror" role="alert">{addError}</p>}
        <div className="formactions">
          <button className="btn" onClick={add} disabled={busy || saving || !name.trim()}>
            {saving ? "Saving…" : "Add lead"}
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
  onOpen,
}: {
  lead: Lead;
  fresh: boolean;
  dragging: boolean;
  onward: string | null;
  busy: boolean;
  onMove(leadId: string, stage: string): void;
  onDrag(id: string | null): void;
  onOpen?(id: string): void;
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
      onClick={() => onOpen?.(lead.id)}
    >
      <div className="kcard-top">
        <Avatar name={lead.name} size={34} />
        <div className="kcard-id">
          <OpenLead lead={lead} onOpen={onOpen} />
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
        {lead.consents ? <Consent records={lead.consents} optedOut={lead.optedOut} /> : <span />}
        <span className="dim when">{ago(lead.createdAt)}</span>
      </div>
      {onward && (
        <button
          className="kmove"
          disabled={busy}
          onClick={(e) => {
            e.stopPropagation();
            onMove(lead.id, onward);
          }}
        >
          Move to {onward} <Icon name="arrow" size={13} />
        </button>
      )}
    </article>
  );
}

/** Their name, as the way in to everything on file about them. */
function OpenLead({ lead, onOpen }: { lead: Lead; onOpen?(id: string): void }) {
  if (!onOpen) return <strong>{lead.name}</strong>;
  return (
    <button
      className="openlead"
      onClick={(e) => {
        // The card around it opens the same lead.
        e.stopPropagation();
        onOpen(lead.id);
      }}
    >
      {lead.name}
    </button>
  );
}

/** What adding a lead will do, from what is really set up. */
function addLeadPromise(board: Board): string {
  const into = `They go into “${board.stages[0] ?? board.pipeline}”`;
  // Demo mode has no follow-ups to read, so it promises none.
  if (!board.starts) return `${into}.`;
  if (!board.starts.length) return `${into}. You have no follow-up for new leads yet, so nothing is sent on its own.`;
  const running = board.starts.filter((n) => !board.paused?.includes(n));
  if (!running.length) return `${into}. Your follow-up for new leads is paused, so nothing is sent until you resume it in Automations.`;
  return `${into}, and ${running.map((n) => `“${n}”`).join(" and ")} ${running.length > 1 ? "start" : "starts"}.`;
}

/**
 * What this person agreed to.
 *
 * Shown on the card because it changes what you may do with them. A lead with
 * no consent is still a lead worth calling — it is texting that is off the
 * table, and the board should say so rather than let someone find out when a
 * message silently refuses.
 */
function Consent({ records, optedOut }: { records: ConsentRecord[]; optedOut?: boolean }) {
  // Before anything they agreed to: a lead who replied STOP still read "Text ✓".
  if (optedOut) return <span className="consent warn">Opted out</span>;
  const granted = grantedChannels(records);
  if (!granted.size) return <span className="consent none">Call only</span>;
  return (
    <span className="consents">
      {granted.has("sms") && <span className="consent ok">Text ✓</span>}
      {granted.has("email") && <span className="consent ok">Email ✓</span>}
    </span>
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
/**
 * Text alerts to the agent's own phone, switched on by the agent with the
 * consent box. Monabright AI sends these to its own users, so the box names
 * Monabright AI LLC and links its website policies.
 */
function AlertsCard({ sessionId }: { sessionId: string }) {
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [phone, setPhone] = useState("");
  const [agree, setAgree] = useState(false);
  const [quiet, setQuiet] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .alerts(sessionId)
      .then((s) => {
        setSettings(s);
        setPhone(s.phone);
        setAgree(s.enabled && s.consented && !s.optedOut);
        setQuiet(s.quietHours);
      })
      .catch((e: Error) => setNote(e.message));
  }, [sessionId]);

  if (!settings) return note ? <div className="ov-note">{note}</div> : null;
  const on = settings.enabled && settings.consented && !settings.optedOut;

  async function save(consent: boolean) {
    setBusy(true);
    setNote("");
    try {
      const s = await api.saveAlerts(sessionId, { phone, consent, quietHours: quiet });
      setSettings(s);
      setNote(consent ? "Text alerts are on." : "Text alerts are off.");
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card" style={{ maxWidth: 640, marginTop: 16 }}>
      <h3 style={{ marginTop: 0 }}>Text alerts to your phone</h3>
      <p className="hint">
        A text when a lead replies or a meeting needs you. {on ? "Currently on." : settings.optedOut ? "Off: you replied STOP." : "Currently off."}
      </p>
      <label style={{ display: "block", margin: "10px 0" }}>
        <span className="hint">Your mobile number</span>
        <input value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(555) 555-5555" style={{ display: "block", width: "100%" }} />
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "center", margin: "6px 0" }}>
        <input type="checkbox" checked={quiet} onChange={(e) => setQuiet(e.target.checked)} />
        <span>Hold alerts between 9 pm and 8 am</span>
      </label>
      <label style={{ display: "flex", gap: 8, alignItems: "flex-start", margin: "10px 0" }}>
        <input type="checkbox" checked={agree} onChange={(e) => setAgree(e.target.checked)} style={{ marginTop: 3 }} />
        <span style={{ fontSize: 13 }}>
          {settings.consentText}{" "}
          <a href={settings.termsUrl} target="_blank" rel="noreferrer">Terms</a> ·{" "}
          <a href={settings.privacyUrl} target="_blank" rel="noreferrer">Privacy Policy</a>
        </span>
      </label>
      <div style={{ display: "flex", gap: 10 }}>
        <button className="btn" disabled={busy || !agree} onClick={() => save(true)}>
          {on ? "Save" : "Turn on text alerts"}
        </button>
        {on && (
          <button className="linkish" disabled={busy} onClick={() => save(false)}>
            Turn off
          </button>
        )}
      </div>
      {note && <p className="hasconsent" style={{ marginTop: 10 }}>{note}</p>}
    </section>
  );
}

function ProfilePage({ sessionId }: { sessionId?: string }) {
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
      {sessionId && <AlertsCard sessionId={sessionId} />}
    </section>
  );
}
