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
}

export interface Board {
  pipeline: string;
  stages: string[];
  leads: Lead[];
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

export interface ScheduleView {
  sends: ScheduledSend[];
  groups: SegmentSummary[];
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

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: res.statusText }));
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`);
  return data as T;
}

export const api = {
  health: () =>
    call<{
      mode: 'live' | 'demo';
      liveAvailable: boolean;
      missingEnv: string[];
      vapiWebAvailable: boolean;
      vapiWebMissingEnv: string[];
    }>('/api/health'),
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
  addLead: (id: string, name: string, contact: string) =>
    call<Board>(`/api/sessions/${id}/leads`, { name, contact }),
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
