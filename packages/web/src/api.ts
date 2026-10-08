export interface Turn {
  role: 'user' | 'assistant';
  content: string;
  at: number;
}

export interface Built {
  ok: boolean;
  effects: { entity: string; entityId: string }[];
  created?: { table: string; count: number }[];
  failedAt?: { actionId: string; error: string };
  /** What text messages are waiting on, when the registration could not go yet. */
  onHold?: string | null;
}

export interface ConsentRecord {
  channel: 'sms' | 'email';
  kind: 'marketing' | 'transactional';
  granted: boolean;
  source: string;
  textShown: string;
  at: number;
}

export interface Lead {
  id: string;
  name: string;
  contact: string;
  stage: string;
  sample: boolean;
  createdAt: number;
  consents?: ConsentRecord[];
  /** False for someone on file but not on the sales pipeline — a recruit, say. */
  onPipeline?: boolean;
  custom?: Record<string, unknown>;
}

/** A field the build added to every contact, e.g. "Recruit Date". */
export interface ContactField {
  key: string;
  label: string;
  kind: 'text' | 'number' | 'date' | 'select' | 'boolean';
  options: string[];
}

export interface Board {
  pipeline: string;
  stages: string[];
  leads: Lead[];
  fields?: ContactField[];
}

/** What the add-lead drawer can say beyond a name and a number. */
export interface AddOptions {
  custom?: Record<string, string>;
  onPipeline?: boolean;
  /** Each in its own field, so neither is guessed from the other. */
  phone?: string;
  email?: string;
}

/**
 * A meeting, and the reminders that count backwards from it.
 *
 * The reminders come down with the appointment rather than being fetched
 * separately, because the question somebody asks about a booking is whether
 * the reminder has gone yet — and that is the one thing a computed schedule
 * could not answer.
 */
export interface AppointmentReminder {
  offsetMinutes: number;
  dueAt: string;
  sentAt: string | null;
  body: string;
}

export interface Appointment {
  id: string;
  contactId: string;
  contactName: string;
  startsAt: string;
  kind: string;
  location: string | null;
  timezone: string;
  status: 'scheduled' | 'showed' | 'no_show' | 'cancelled';
  reminders: AppointmentReminder[];
}

/** Somebody on the downline, as the roster holds them. */
export interface TeamMember {
  id: string;
  name: string;
  contractLevel: string | null;
  overridePoints: number | null;
  statesLicensed: string[];
  ceDueOn: string | null;
  ceStatus: 'current' | 'due_soon' | 'overdue' | 'unknown';
  chargebackExposureUsd: number;
  status: 'active' | 'inactive' | 'onboarding';
}

export type Signal =
  | { kind: 'standing'; key: string; label: string; current: number; target: number; gap: number; pct: number }
  | { kind: 'pace'; key: string; label: string; perWeek: number; weeksToTarget: number | null; weeksToDeadline: number | null; onTrack: boolean }
  | { kind: 'change'; key: string; label: string; from: number; to: number; delta: number }
  | { kind: 'risk'; key: string; label: string; detail: string; amount?: number };

export interface DashboardView {
  name: string;
  source: 'manual' | 'wfg';
  metrics: string[];
  signals: Signal[];
  targets: { key: string; label: string; target: number; deadline: string | null }[];
  snapshotCount: number;
  /** Oldest first; for trend lines. Missing on an older server. */
  readings?: { takenAt: string; metrics: Record<string, number> }[];
}

/** A send that comes round on a calendar, and how many people it reaches. */
export interface ScheduledSend {
  id: string;
  name: string;
  when: string;
  sequence: string;
  audience: string | null;
  reach: number;
  timezone: string;
}

export interface SegmentSummary {
  id: string;
  name: string;
  means: string;
  size: number;
}

/** A follow-up the build made, and who is in it. */
export interface FollowUp {
  id: string;
  name: string;
  channel: 'sms' | 'email' | 'mixed';
  messages: number;
  toOwner: number;
  days: number;
  startsWhen: string;
  running: number;
  finished: number;
  stopped: number;
}

export interface ScheduleView {
  sends: ScheduledSend[];
  groups: SegmentSummary[];
  /** Missing on an older server. */
  followUps?: FollowUp[];
}

export interface SessionView {
  id: string;
  mode: 'live' | 'demo';
  stage: 'talking' | 'diagnosed' | 'planned' | 'built';
  channel: 'text' | 'voice';
  history: Turn[];
  draft: Record<string, any>;
  complete: boolean;
  missing: string[];
  needsConfirmation: string[];
  /** Each diagnosed problem beside what the build does about it. */
  remedies: {
    area: string;
    problem: string;
    answer: string;
    evidence: string;
    severity: number;
    builds: string[];
    addressed: boolean;
  }[];
  approved: Record<string, any> | null;
  plan: string[] | null;
  /** Switched on so the plan works — consent, alerts — rather than asked for. */
  planSupport?: string[];
  /** Every message the plan will send, for the owner to read before approving. */
  planMessages?: {
    name: string;
    channel: 'sms' | 'email';
    steps: { day: number; audience: 'contact' | 'owner'; subject: string | null; body: string }[];
  }[];
  built: Built | null;
  board: Board | null;
  /** Public URL of the lead capture form, once a build has published one. */
  formUrl: string | null;
  runIds: string[];
}

/**
 * Permission to run one browser voice call.
 *
 * The assistant comes from the server rather than being written here on
 * purpose: it carries the custom-LLM URL that routes the call back to our own
 * Coach, and that URL contains a per-session token. Nothing in this object is a
 * secret, and nothing in it should ever become one.
 */
export interface VoiceGrant {
  publicKey: string;
  assistant: Record<string, unknown>;
  expiresAt: number;
  maxSeconds: number;
  usdPerMinute: number;
  spentTodayUsd: number;
  capUsd: number;
}

/** Who is signed in, as the server described them. */
export interface Identity {
  userId: string;
  email: string;
  orgId: string;
  role: 'owner' | 'admin' | 'member' | 'viewer';
}

interface Tokens {
  accessToken: string;
  refreshToken: string;
  identity: Identity;
}

/**
 * The signed-in account, kept in this browser.
 *
 * localStorage, wrapped: a private window or blocked storage throws on
 * access, and the page must still work — signed out, which is what it is.
 */
const KEY = 'monabright.auth';
let tokens: Tokens | null = (() => {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Tokens) : null;
  } catch {
    return null;
  }
})();

function keep(next: Tokens | null) {
  tokens = next;
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next));
    else localStorage.removeItem(KEY);
  } catch {
    // Signed in for this tab only. Nothing to tell anybody.
  }
}

export const account = {
  current: (): Identity | null => tokens?.identity ?? null,
  signOut: () => keep(null),
};

async function send(path: string, body: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (tokens) headers.authorization = `Bearer ${tokens.accessToken}`;
  return fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * Swaps an expired access token for a new one, once.
 *
 * Access tokens last an hour. A refusal with a token in hand is most often
 * that hour running out, so it is tried once more with a fresh one before the
 * owner is asked to sign in again.
 */
async function renew(): Promise<boolean> {
  if (!tokens) return false;
  const res = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: tokens.refreshToken }),
  });
  if (!res.ok) {
    keep(null);
    return false;
  }
  const data = (await res.json()) as Tokens;
  keep({ accessToken: data.accessToken, refreshToken: data.refreshToken, identity: data.identity });
  return true;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res = await send(path, body);
  if (res.status === 401 && tokens && !path.startsWith('/api/auth/') && (await renew())) {
    res = await send(path, body);
  }
  const data = (await res.json().catch(() => ({ error: res.statusText }))) as { error?: string };
  if (!res.ok) {
    const err = new Error(data.error ?? `Request failed (${res.status})`) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return data as unknown as T;
}

/** Whether a failure means "sign in first", which the screen answers with a form. */
export const needsSignIn = (err: unknown): boolean => (err as { status?: number })?.status === 401;

async function signedIn(path: string, body: Record<string, string>): Promise<Identity> {
  const data = await call<Tokens>(path, body);
  keep({ accessToken: data.accessToken, refreshToken: data.refreshToken, identity: data.identity });
  return data.identity;
}

/**
 * The sign-up profile: what Sage reads before the first word and never asks
 * for again. Never phone, email or legal name.
 */
export interface AgentProfile {
  preferredName: string | null;
  workflowDisplayName: string | null;
  isWfg: boolean | null;
  agency: string | null;
  country: string | null;
  contractLevel: string | null;
  statesLicensed: string[];
  lifeLicensed: boolean | null;
  buildingTeam: boolean | null;
  teamSize: number | null;
}

export const api = {
  profile: () => call<{ profile: AgentProfile }>('/api/profile'),
  saveProfile: (profile: Partial<Record<keyof AgentProfile, unknown>>) =>
    call<{ profile: AgentProfile }>('/api/profile', profile),
  health: () =>
    call<{
      mode: 'live' | 'demo';
      liveAvailable: boolean;
      missingEnv: string[];
      vapiWebAvailable: boolean;
      vapiWebMissingEnv: string[];
      authAvailable: boolean;
    }>('/api/health'),
  signUp: (email: string, password: string, businessName: string) =>
    signedIn('/api/auth/signup', { email, password, businessName }),
  signIn: (email: string, password: string) => signedIn('/api/auth/signin', { email, password }),
  /** The CRM this account already has, as a session the CRM screens can use. */
  workspace: () => call<SessionView | { built: false }>('/api/workspace', {}),
  /**
   * The channel is declared up front, not once the call connects.
   *
   * Sage's opening line is produced by this request, and it is the one turn
   * whose length nobody can escape — on voice it is spoken before the agent may
   * say a word. Created as 'text', it comes out written for a screen: three
   * paragraphs where one sentence was wanted.
   */
  start: (mode?: 'live' | 'demo', channel?: 'text' | 'voice') =>
    call<SessionView>('/api/sessions', { mode, channel }),
  get: (id: string) => call<SessionView>(`/api/sessions/${id}`),
  turn: (id: string, message: string) => call<SessionView>(`/api/sessions/${id}/turn`, { message }),
  approveDiagnosis: (id: string, diagnosis: unknown) =>
    call<{ ok: boolean; problems?: string[] } & Partial<SessionView>>(
      `/api/sessions/${id}/diagnosis`,
      { diagnosis },
    ),
  plan: (id: string) =>
    call<{ ok: boolean; errors?: string[] } & Partial<SessionView>>(`/api/sessions/${id}/plan`, {}),
  build: (id: string) =>
    call<{ ok: boolean } & Partial<SessionView>>(`/api/sessions/${id}/build`, {}),
  leads: (id: string) => call<Board>(`/api/sessions/${id}/leads`),
  schedule: (id: string) => call<ScheduleView>(`/api/sessions/${id}/schedule`),

  team: (id: string) => call<{ members: TeamMember[] }>(`/api/sessions/${id}/team`),
  // No id adds somebody, an id corrects them. Both give the whole roster back.
  saveTeamMember: (id: string, member: Record<string, unknown>) =>
    call<{ members: TeamMember[] }>(`/api/sessions/${id}/team`, member),

  dashboard: (id: string) => call<DashboardView>(`/api/sessions/${id}/dashboard`),
  recordSnapshot: (id: string, metrics: Record<string, string>) =>
    call<DashboardView>(`/api/sessions/${id}/snapshot`, { metrics }),
  setTarget: (id: string, target: { key?: string; label: string; target: string; deadline?: string }) =>
    call<DashboardView>(`/api/sessions/${id}/target`, target),

  // Each of these returns the whole list back. Booking writes reminder rows,
  // moving a meeting moves the unsent ones, and marking a no-show deletes
  // them — so the screen replaces what it has instead of guessing which.
  appointments: (id: string) =>
    call<{ appointments: Appointment[] }>(`/api/sessions/${id}/appointments`),
  book: (id: string, input: { leadId: string; startsAt: string; kind: string; location: string }) =>
    call<{ appointments: Appointment[]; reminders: number }>(
      `/api/sessions/${id}/appointments`,
      input,
    ),
  reschedule: (id: string, appointmentId: string, startsAt: string) =>
    call<{ appointments: Appointment[]; moved: number }>(`/api/sessions/${id}/reschedule`, {
      appointmentId,
      startsAt,
    }),
  markAppointment: (id: string, appointmentId: string, status: 'showed' | 'no_show' | 'cancelled') =>
    call<{ appointments: Appointment[]; cancelledReminders: number }>(
      `/api/sessions/${id}/mark`,
      { appointmentId, status },
    ),
  addLead: (id: string, name: string, contact: string, agreed?: { sms: boolean; email: boolean }, options?: AddOptions) =>
    call<Board>(`/api/sessions/${id}/leads`, { name, contact, agreed, ...(options ?? {}) }),
  moveLead: (id: string, leadId: string, stage: string) =>
    call<Board>(`/api/sessions/${id}/move`, { leadId, stage }),

  grantVoiceCall: (id: string) => call<VoiceGrant>(`/api/voice/web/${id}/grant`, {}),
  // Reported rather than measured server-side, because only the page knows when
  // the audio actually stopped. The server clamps it before it bills anything.
  endVoiceCall: (id: string, seconds: number) =>
    // endedReason is why the call stopped, straight from Vapi rather than
    // guessed from the silence. The server has always returned it; the type
    // here did not say so, which made the screen's own use of it an error.
    call<{ ok: boolean; seconds: number; costUsd: number; endedReason: string | null }>(
      `/api/voice/web/${id}/end`,
      { seconds },
    ),
};
