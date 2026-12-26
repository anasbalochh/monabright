import type { ReadyVoice } from './speech-text.js';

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
  /** This build has texts, and the carriers have not approved this business yet. */
  textsWait?: boolean;
  /** What the registration still needs, when it could not go yet. */
  onHold?: string | null;
  /** People from before this build: moved onto its pipeline, and put into its follow-up. */
  older?: { carried: number; started: number };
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
  /** They replied STOP or unsubscribed. */
  optedOut?: boolean;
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
  /** The follow-ups a new lead goes into, by name. Empty when there are none. */
  starts?: string[];
  /** Those of them the agent has paused, which send nothing until resumed. */
  paused?: string[];
  /** On the answer to adding or moving a lead: which one, and what that set off. */
  did?: {
    leadId: string;
    started?: string[];
    first?: { sent: 'sms' | 'email' | null; problem: string | null } | null;
  };
}

/** One message to or from a lead, and what became of it in plain words. */
export interface LeadMessage {
  id: string;
  at: string;
  direction: 'in' | 'out';
  channel: 'sms' | 'email';
  to: 'them' | 'you';
  body: string;
  status: string;
  tone: 'good' | 'wait' | 'bad' | 'plain';
}

export interface LeadFollowUp {
  id: string;
  sequenceId: string;
  name: string;
  status: 'running' | 'finished' | 'stopped';
  done: number;
  of: number;
  next: { to: 'them' | 'you'; channel: 'sms' | 'email'; body: string; at: string } | null;
  /** Why the next message is waiting, or will not go. */
  held: string | null;
  retired: boolean;
}

/** One lead, opened: everything on file about them. */
export interface LeadDetail {
  id: string;
  contactId: string;
  name: string;
  firstName: string;
  lastName: string;
  phone: string;
  email: string;
  timezone: string;
  source: string;
  addedAt: string;
  custom: Record<string, unknown>;
  /** Null for somebody on file but not on the pipeline. */
  stage: string | null;
  optedOut: boolean;
  agreed: { sms: boolean; email: boolean };
  consents: ConsentRecord[];
  followUps: LeadFollowUp[];
  startable: { id: string; name: string }[];
  messages: LeadMessage[];
  history: { id: string; at: string; kind: string; body: string }[];
  meetings: { id: string; startsAt: string; kind: string; location: string | null; timezone: string; status: string }[];
  /** On the answer to sending a message: how it went. 'test' when no real service is set up. */
  sent?: 'sms' | 'email' | 'test';
}

export type LeadChange =
  | { do: 'edit'; firstName: string; lastName: string; phone: string; email: string; custom: Record<string, string> }
  | { do: 'note'; body: string }
  | { do: 'consent'; channel: 'sms' | 'email'; granted: boolean }
  /** `at` is 'now', or the instant the first message goes. */
  | { do: 'start'; sequenceId: string; at?: string }
  | { do: 'stop'; enrollmentId: string; replied?: boolean }
  /** `step` is the message on the screen, so a second press cannot send the next one. */
  | { do: 'send_now'; enrollmentId: string; step: number }
  | { do: 'send_at'; enrollmentId: string; step: number; at: string };

/** What the add-lead drawer can say beyond a name and a number. */
export interface AddOptions {
  custom?: Record<string, string>;
  onPipeline?: boolean;
  /** Each in its own field, so neither is guessed from the other. */
  phone?: string;
  email?: string;
  /** When the first message goes: 'now', 'none', or an instant. */
  first?: string;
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

export interface AlertSettings {
  phone: string;
  enabled: boolean;
  consented: boolean;
  quietHours: boolean;
  optedOut: boolean;
  consentText: string;
  termsUrl: string;
  privacyUrl: string;
}

export interface TextingStatus {
  state:
    | 'not_set_up'
    | 'needs_details'
    | 'on_hold'
    | 'ready'
    | 'in_approval'
    | 'queued'
    | 'waiting'
    | 'confirm_phone'
    | 'rejected'
    | 'suspended'
    | 'live';
  detail: string | null;
  /** Why the carriers refused the last attempt, while this one is being corrected. */
  refused: string | null;
  testMode: boolean;
  /** The cell an agent with no EIN is confirmed on. */
  mobile: string | null;
  /** They have replied YES on it. */
  phoneConfirmed: boolean;
  /** What the agent still has to give, in the order it is asked. */
  fields: TextingField[];
  /** Everything on file, to check. */
  details: TextingField[];
  /** Whether what is on file can still be changed. */
  editable: boolean;
  /** What the assistant wrote for the carriers, from the agent's own follow-ups and form. */
  campaign: { description: string; messages: string[]; optIn: string; privacyUrl: string; termsUrl: string } | null;
  /** The account terms, when this account has not agreed to them yet. */
  terms: AccountTerms | null;
}

export interface TextingField {
  key: string;
  label: string;
  /** The same thing as the assistant asks for it. */
  ask: string;
  value: string;
  help?: string;
  options?: string[];
  optional?: boolean;
}

/** The words beside the terms box, and where the two documents are. */
export interface AccountTerms {
  text: string;
  termsUrl: string;
  privacyUrl: string;
}

/** An agent with a texting registration, as Monabright AI's staff see them. */
export interface RegisteredAgent {
  orgId: string;
  name: string;
  contactName: string | null;
  status: string;
  /** Why the last step towards the carriers failed on our side, until one goes through. */
  stuck?: string | null;
  suspended: { reason: string; since: string } | null;
}

/** A registration an agent has sent for approval, with all that staff decide on. */
export interface WaitingRegistration {
  orgId: string;
  name: string;
  sentAt: string;
  fingerprint: string;
  details: { label: string; value: string }[];
  website: string | null;
  websiteProblem: string | null;
  messages: string[];
  description: string;
  optIn: string;
  cost: string;
  lastRejection: string | null;
}

export interface AdminView {
  agents: RegisteredAgent[];
  waiting: WaitingRegistration[];
  sending: boolean;
}

export interface DashboardView {
  name: string;
  source: 'manual';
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
  /** Something still starts it: not only by hand, nor for a stage that has gone. */
  itself: boolean;
  running: number;
  finished: number;
  stopped: number;
  /** Paused by the agent: everyone keeps their place, and nothing is sent. */
  paused: boolean;
  /** Replaced by a newer build, and listed only while somebody is in it. */
  retired: boolean;
  /** In it now with a message already due: what resuming sends at once. */
  due: number;
  steps: { waitHours: number; channel: 'sms' | 'email'; to: 'them' | 'you'; subject: string | null; body: string }[];
  /** The first of the people in it now, whoever is next first. `running` counts them all. */
  people: { leadId: string; name: string; nextAt: string }[];
}

export interface ScheduleView {
  sends: ScheduledSend[];
  groups: SegmentSummary[];
  /** Missing on an older server. */
  followUps?: FollowUp[];
  /** New leads who agreed to be contacted and were never followed up, and what starting them would start. */
  waiting?: { waiting: number; into: string[] };
}

/** What the CRM counts by itself for the overview. */
export interface OverviewCounts {
  sent: number;
  replies: number;
  following: number;
  meetings: number;
}

export interface SessionView {
  id: string;
  mode: 'live' | 'demo';
  stage: 'talking' | 'diagnosed' | 'planned' | 'built';
  channel: 'text' | 'voice';
  history: Turn[];
  /** The first words of the newest reply as audio, when Sage has her own voice. */
  voice?: ReadyVoice;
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
  /** People already in the CRM: moved onto the new pipeline, and waiting for a follow-up. */
  planOlder?: { carried: number; waiting: number } | null;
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
  /** Monabright AI's own staff. */
  platformAdmin?: boolean;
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

let ended: () => void = () => {};

export const account = {
  /** Told when the server ends a login, so the page can offer "Log in" again. */
  onEnded: (tell: () => void) => void (ended = tell),
  current: (): Identity | null => tokens?.identity ?? null,
  signOut: () => keep(null),
};

async function send(path: string, body: unknown, signal?: AbortSignal): Promise<Response> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (tokens) headers.authorization = `Bearer ${tokens.accessToken}`;
  return fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    // Past the server's own minute, so it only ends a wait nobody is on the
    // other end of. Without it a button could stay on "Saving…" for good.
    signal: signal ?? AbortSignal.timeout(75_000),
  }).catch(unreachable);
}

/** "Failed to fetch" is the browser talking to a programmer. */
function unreachable(err: Error): never {
  if (err.name === 'AbortError') throw err;
  if (err.name === 'TimeoutError') throw new Error(failed(504));
  throw new Error('Could not reach the server. Check your internet connection and try again.');
}

/**
 * Swaps an expired access token for a new one, once.
 *
 * Access tokens last an hour. A refusal with a token in hand is most often
 * that hour running out, so it is tried once more with a fresh one before the
 * owner is asked to sign in again.
 *
 * One at a time: a screen asks for several things at once, and each of them
 * renewing with the same one-use token could end the login they all share.
 */
let renewing: Promise<boolean> | null = null;
const renew = (): Promise<boolean> => (renewing ??= swap().finally(() => (renewing = null)));

async function swap(): Promise<boolean> {
  if (!tokens) return false;
  const res = await fetch('/api/auth/refresh', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ refreshToken: tokens.refreshToken }),
  }).catch(unreachable);
  // Only a refusal ends the login. A server that could not answer used to sign
  // the agent out of their CRM as well.
  if (res.status === 401) {
    keep(null);
    ended();
    return false;
  }
  const data = await read<Tokens>(res);
  keep({ accessToken: data.accessToken, refreshToken: data.refreshToken, identity: data.identity });
  return true;
}

/** For a failure the server sent no words for. A blank message was shown for these. */
export function failed(status: number): string {
  if (status === 504 || status === 408) return 'That took too long to answer. Check whether it was saved before trying again.';
  if (status === 429) return 'Too many tries in a short time. Wait a minute and try again.';
  return `Something went wrong on our side (${status}). Try again in a minute.`;
}

async function call<T>(path: string, body?: unknown): Promise<T> {
  let res = await send(path, body);
  if (res.status === 401 && tokens && !path.startsWith('/api/auth/')) {
    if (!(await renew())) {
      throw Object.assign(new Error('Your login has ended. Press “Log in” at the top to carry on.'), { status: 401 });
    }
    res = await send(path, body);
  }
  return read<T>(res);
}

/** The answer, or why there is none. */
async function read<T>(res: Response): Promise<T> {
  // Not JSON: a page from the host rather than an answer from the app.
  const data = (await res.json().catch(() => null)) as { error?: string } | null;
  if (!res.ok || !data) {
    const err = new Error(data?.error || failed(res.status)) as Error & { status: number };
    err.status = res.status;
    throw err;
  }
  return data as unknown as T;
}

/** Whether a failure means "sign in first", which the screen answers with a form. */
export const needsSignIn = (err: unknown): boolean => (err as { status?: number })?.status === 401;

async function signedIn(path: string, body: Record<string, string | boolean>): Promise<Identity> {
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
      ttsAvailable?: boolean;
      terms?: AccountTerms;
    }>('/api/health'),
  /** One of Sage's replies as natural speech (ElevenLabs), as audio. */
  /** The audio as it arrives: the body is still streaming when this resolves. */
  speak: async (id: string, text: string, around: { previous?: string; next?: string } = {}): Promise<Response> => {
    const path = `/api/sessions/${id}/speak`;
    // The server retries ElevenLabs itself; this only stops a request that hung.
    const ask = () => send(path, { text, ...around }, AbortSignal.timeout(20_000));
    let res = await ask();
    if (res.status === 401 && tokens && (await renew())) res = await ask();
    if (!res.ok) throw new Error(`Voice unavailable (${res.status})`);
    return res;
  },
  /** Wakes the server and its voice connection; failures do not matter. */
  warm: () => fetch('/api/warm').catch(() => undefined),
  signUp: (email: string, password: string, businessName: string, agreed: boolean) =>
    signedIn('/api/auth/signup', { email, password, businessName, agreed }),
  signIn: (email: string, password: string) => signedIn('/api/auth/signin', { email, password }),
  /** Emails a one-time link to choose a new password. Says the same whether or not the account exists. */
  forgotPassword: (email: string) => call<{ ok: true; message: string }>('/api/auth/forgot', { email }),
  /** The new password, with the token from that link. Signs in on success. */
  resetPassword: (token: string, password: string) => signedIn('/api/auth/reset', { token, password }),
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
  build: (id: string, startOlder = false) =>
    call<{ ok: boolean } & Partial<SessionView>>(`/api/sessions/${id}/build`, { startOlder }),
  leads: (id: string) => call<Board>(`/api/sessions/${id}/leads`),
  /** One lead, opened. Asked for in the body, so nobody's id is left in an address. */
  lead: (id: string, leadId: string) => call<LeadDetail>(`/api/sessions/${id}/lead`, { leadId }),
  changeLead: (id: string, leadId: string, change: LeadChange) =>
    call<LeadDetail>(`/api/sessions/${id}/lead`, { ...change, leadId }),
  schedule: (id: string) => call<ScheduleView>(`/api/sessions/${id}/schedule`),
  /** Pause or resume a follow-up, or start it for the new leads who never had one. */
  automate: (id: string, what: { do: 'pause' | 'resume'; sequenceId: string } | { do: 'start_waiting' }) =>
    call<ScheduleView>(`/api/sessions/${id}/schedule`, what),
  overview: (id: string) => call<OverviewCounts>(`/api/sessions/${id}/overview`),

  team: (id: string) => call<{ members: TeamMember[] }>(`/api/sessions/${id}/team`),
  // No id adds somebody, an id corrects them. Both give the whole roster back.
  saveTeamMember: (id: string, member: Record<string, unknown>) =>
    call<{ members: TeamMember[] }>(`/api/sessions/${id}/team`, member),

  dashboard: (id: string) => call<DashboardView>(`/api/sessions/${id}/dashboard`),
  /** The agent's own text alerts, and their consent to them. */
  alerts: (id: string) => call<AlertSettings>(`/api/sessions/${id}/alerts`),
  saveAlerts: (id: string, input: { phone: string; consent: boolean; quietHours: boolean }) =>
    call<AlertSettings>(`/api/sessions/${id}/alerts`, input),
  /** Where this agent's texting stands: the carrier registration, in plain words. */
  texting: (id: string) => call<TextingStatus>(`/api/sessions/${id}/texting`),
  /** Starts it, looks again at one on hold, or tries again after a rejection. */
  startTexting: (id: string) => call<TextingStatus>(`/api/sessions/${id}/texting`, { start: true }),
  saveTextingDetails: (id: string, details: Record<string, string>) =>
    call<TextingStatus>(`/api/sessions/${id}/texting`, { details }),
  /** To Monabright AI, with the agent's agreement to the terms when it was asked for. */
  sendTexting: (id: string, acceptTerms: boolean) =>
    call<TextingStatus>(`/api/sessions/${id}/texting`, { send: true, acceptTerms }),
  askTexting: (id: string, question: string) =>
    call<{ answer: string }>(`/api/sessions/${id}/texting-help`, { question }),
  /** No EIN: the confirmation text to their cell, sent again. */
  resendTextingCode: (id: string) => call<TextingStatus>(`/api/sessions/${id}/texting`, { resend: true }),
  /** Every agent registered for texting, and who waits for approval. Monabright AI's staff only. */
  agents: () => call<AdminView>('/api/admin/agents'),
  suspendAgent: (orgId: string, reason: string) =>
    call<AdminView>(`/api/admin/agents/${orgId}/suspend`, { reason }),
  resumeAgent: (orgId: string) => call<AdminView>(`/api/admin/agents/${orgId}/resume`, {}),
  approveRegistration: (orgId: string, fingerprint: string) =>
    call<AdminView>(`/api/admin/agents/${orgId}/approve`, { fingerprint }),
  returnRegistration: (orgId: string, fingerprint: string, reason: string) =>
    call<AdminView>(`/api/admin/agents/${orgId}/return`, { fingerprint, reason }),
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
