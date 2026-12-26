import { randomUUID } from 'node:crypto';
import { readSession, writeSession, type StoredSession } from '@monabright/db';
import { DiagnosisDraft } from '@monabright/agents';
import type { BuildPlan, Diagnosis, Effect } from '@monabright/shared';

/**
 * Conversation state for the Coach surface.
 *
 * In memory, on purpose, and only until the schema is applied to a real
 * Supabase project. Every field here has a column waiting for it in
 * packages/db/migrations/0001_init.sql, so moving this to the database is a
 * swap of this one file rather than a change anywhere else. Nothing else in
 * the web layer reads or writes session state directly.
 */

export type Mode = 'live' | 'demo';
export type Stage = 'talking' | 'diagnosed' | 'planned' | 'built';

/**
 * A lead on the board.
 *
 * `sample` marks the rows seeded at build time. An empty board teaches the
 * owner nothing about what was built, and a seeded row they cannot tell apart
 * from their own would be worse — so they are labelled.
 */
/**
 * What a person agreed to, at the moment they agreed to it.
 *
 * Mirrors the consents table: append-only, and it records the exact wording
 * that was on screen. A carrier complaint is answered with the text shown,
 * not with a boolean.
 */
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
  /** Absent on seeded samples; present on anyone who came through the form. */
  consents?: ConsentRecord[];
  /** They replied STOP or unsubscribed. Nothing goes to them, whatever they agreed to before. */
  optedOut?: boolean;
  /** False for a contact who is not on the sales pipeline — a recruit, say. */
  onPipeline?: boolean;
  /** Values for the fields the build defined, e.g. { recruit_date: '2026-10-01' }. */
  custom?: Record<string, unknown>;
}

/** A field the build added to every contact. */
export interface ContactField {
  key: string;
  label: string;
  kind: 'text' | 'number' | 'date' | 'select' | 'boolean';
  options: string[];
}

/** The board, as it exists after a build. Stages come from the real pipeline. */
export interface Board {
  pipeline: string;
  stages: string[];
  leads: Lead[];
  /** Fields the build added, so the owner can fill them in. */
  fields?: ContactField[];
  /** The follow-ups a new lead goes into, by name. */
  starts?: string[];
  /** Those of them the agent has paused. */
  paused?: string[];
  /** On the answer to adding or moving a lead: which one, and what that set off. */
  did?: {
    leadId: string;
    /** The follow-ups it started. */
    started?: string[];
    /** The first message, when it was to go at once. */
    first?: { sent: 'sms' | 'email' | null; problem: string | null } | null;
  };
}

export interface Turn {
  role: 'user' | 'assistant';
  content: string;
  at: number;
}

export interface Session {
  id: string;
  /** Real uuid, because withOrg() rejects anything else. */
  orgId: string;
  mode: Mode;
  channel: 'text' | 'voice';
  stage: Stage;
  createdAt: number;
  history: Turn[];
  draft: DiagnosisDraft;
  /** Cursor into the scripted interview. Demo mode only. */
  scriptStep: number;
  /** How many times the current question has been re-asked without landing. */
  scriptAttempt: number;
  /** Set once the owner has read the Diagnosis and approved it. */
  approved?: Diagnosis;
  plan?: {
    plan: BuildPlan;
    lines: string[];
    /** People already in the CRM this plan would move or start a follow-up for. */
    older?: { carried: number; waiting: number };
  };
  built?: {
    ok: boolean;
    effects: Effect[];
    failedAt?: { actionId: string; error: string };
    /** This build has texts, and the carriers have not approved this business yet. */
    textsWait?: boolean;
    /** What the registration still needs, when it could not go yet. */
    onHold?: string | null;
    /** People from before this build: moved onto its pipeline, and put into its follow-up. */
    older?: { carried: number; started: number };
  };
  /** Ids of the agent_runs rows this conversation produced. Live mode only. */
  runIds: string[];
  /** The lead board, once a build has produced a pipeline to hang it on. */
  board?: Board;
  /** The published lead capture form, once a build has produced one. */
  capture?: import('./capture.js').CaptureForm;
  /**
   * The account user this session belongs to, once it has one — set when a
   * signed-in owner builds, or opens their CRM. From then on the session id
   * alone does not open it; see routes.ts.
   */
  owner?: string;
  /** The account's lead form key, when this conversation did not build one. */
  formKey?: string;
  /** When it was last used. Expiry runs from here, not from createdAt. */
  touchedAt?: number;
  /** Vapi call id, when this conversation arrived by phone rather than typed. */
  callId?: string;
  endedAt?: number;
  endedReason?: string | null;
  /** Vapi's recording of what was said. Data, never instructions. */
  callTranscript?: string;
}

/**
 * Where a conversation is kept.
 *
 * It used to be this Map and nothing else, which was honest for one
 * long-running server and fatal on a serverless host: each request may land on
 * a fresh instance, so the session created by POST /api/sessions is not there
 * when the next turn arrives. The owner is told "that conversation has
 * expired" while answering question four, with nothing wrong and nothing
 * logged.
 *
 * So the Map is now a per-instance cache in front of a table. A miss loads
 * from the database; every mutation is written back at the end of the request
 * by `persist()`, which routes.ts calls once for whichever session the path
 * named.
 *
 * Demo mode and the test suite keep the old behaviour exactly — no database is
 * configured, so nothing is written and the cache is the whole store. That is
 * not a fallback bolted on for tests: demo mode has no database by design, and
 * a scripted conversation that outlives its process is not a thing anybody
 * needs.
 */
const sessions = new Map<string, Session>();

/**
 * Each session as it was last read or written, so a request that changed
 * nothing (opening the CRM, reading leads) does not write it back. It is
 * still written every so often, so the hour-long expiry keeps sliding.
 */
const saved = new Map<string, string>();
const REFRESH_MS = 10 * 60 * 1000;
function fingerprint(session: Session): string {
  const { touchedAt: _, ...rest } = toStored(session);
  return JSON.stringify(rest);
}

/** Sessions are conversations, not accounts. An hour is generous for one. */
const TTL_MS = 60 * 60 * 1000;

/** Whether there is a database to keep conversations in. */
const persistent = (): boolean => Boolean(process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY);

export function createSession(mode: Mode, channel: 'text' | 'voice', id: string = randomUUID()): Session {
  sweep();
  const session: Session = {
    id,
    orgId: randomUUID(),
    mode,
    channel,
    stage: 'talking',
    createdAt: Date.now(),
    history: [],
    draft: new DiagnosisDraft(),
    scriptStep: 0,
    scriptAttempt: 0,
    runIds: [],
  };
  sessions.set(session.id, session);
  return session;
}

/** Vapi call id -> session id. */
const byCall = new Map<string, string>();

/**
 * The session for a phone call, created on first contact.
 *
 * A call is a conversation like any other — same Session, same
 * DiagnosisDraft, same draft validation — so the only thing the voice channel
 * needs is a way to find it again from Vapi's call id, which is the one
 * identifier that survives every turn of a call.
 *
 * This lookup is still per-instance, and so is the grant table in
 * voice-web.ts. On one server that is correct; on a serverless host the voice
 * channel needs the same treatment this file just had. It is not on the path
 * today — there are no Vapi credentials — and half-moving it would be worse
 * than leaving it where it plainly is.
 */
export function sessionForCall(callId: string, mode: Mode): Session {
  sweep();
  const existingId = byCall.get(callId);
  const found = existingId ? sessions.get(existingId) : undefined;
  if (found) return found;

  const session = createSession(mode, 'voice');
  session.callId = callId;
  byCall.set(callId, session.id);
  return session;
}

/**
 * One conversation, from this instance or from the database.
 *
 * Async now, which is the whole point: the answer may be a round trip away.
 * Every caller awaits it.
 */
/**
 * This instance's copy, without asking the database. Only for what never
 * changes once set (whose conversation it is) — anything else reads fresh.
 */
export function peekSession(id: string): Session | undefined {
  sweep();
  return sessions.get(id);
}

export async function getSession(id: string): Promise<Session | undefined> {
  sweep();
  /**
   * The database is the truth whenever there is one; the cache is not.
   *
   * It used to return this instance's cached copy whenever it had one. On a
   * serverless host several instances serve one conversation, so an instance
   * that last saw it at turn two answered turn ten from turn two — and wrote
   * that back. Seen in production: an owner's conversation shrank to four
   * messages mid-interview. One read per request is the price of not losing
   * what somebody said.
   */
  if (!persistent()) return sessions.get(id);

  const stored = await readSession(id);
  if (!stored) return undefined;

  const session = revive(stored);
  sessions.set(session.id, session);
  saved.set(session.id, fingerprint(session));
  return session;
}

/**
 * Writes a conversation back, if there is anywhere to write it.
 *
 * Called once per request, after the route has done whatever it does, so the
 * routes themselves go on mutating the session object in front of them and
 * nothing has to remember to save. Failing to persist must not fail the
 * request that already succeeded — the owner has had their answer — so this
 * reports and carries on. The cost of that is a turn that has to be retyped
 * after an outage, which is a smaller thing than a 500 on a reply that worked.
 */
export async function persist(id: string): Promise<void> {
  const session = sessions.get(id);
  if (!session || !persistent()) return;
  const now = fingerprint(session);
  const fresh = Date.now() - (session.touchedAt ?? session.createdAt) < REFRESH_MS;
  if (saved.get(id) === now && fresh) return;

  try {
    await writeSession({
      id: session.id,
      orgId: session.orgId,
      mode: session.mode,
      data: toStored(session),
      /**
       * An hour from the last thing done, not from when it started.
       *
       * It was fixed at creation, so an owner working in their CRM was told
       * "that conversation has expired" mid-way through entering numbers on
       * the dashboard — found in production an hour into a session.
       */
      expiresAt: new Date(touch(session) + TTL_MS),
    });
    saved.set(id, now);
  } catch (err) {
    console.error(`could not save session ${id}:`, err instanceof Error ? err.message : err);
  }
}

/**
 * Everything except the one field that is not data.
 *
 * `draft` is a DiagnosisDraft, which has methods; it goes out as its document
 * and comes back as a draft again. Everything else on a Session is already
 * plain, and is passed through rather than listed — a whitelist here would
 * silently drop the next field somebody adds.
 */
function toStored(session: Session): Record<string, unknown> {
  const { draft, ...rest } = session;
  return { ...rest, draft: draft.toJSON() };
}

function revive(stored: StoredSession): Session {
  const data = stored.data as Record<string, unknown>;
  return {
    ...(data as unknown as Session),
    id: stored.id,
    orgId: stored.orgId,
    mode: stored.mode,
    draft: DiagnosisDraft.restore(data.draft as Record<string, unknown>),
  };
}

/**
 * What a cold start does to this instance.
 *
 * A seam, and the only way to test the thing this file exists for without a
 * second process: drop the conversation from the cache and ask for it again.
 * If it does not come back from the database, the owner's next turn is
 * "that conversation has expired" — which is exactly the bug that put the
 * sessions in a table in the first place.
 */
export function forget(id: string): void {
  sessions.delete(id);
}

/** Marks a session as just used and returns the time. */
function touch(session: Session): number {
  session.touchedAt = Date.now();
  return session.touchedAt;
}

function sweep(): void {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, s] of sessions) if ((s.touchedAt ?? s.createdAt) < cutoff) sessions.delete(id);
  for (const id of saved.keys()) if (!sessions.has(id)) saved.delete(id);
  // Call ids outlive nothing: drop any that no longer point at a session, or
  // the map grows for the life of the process.
  for (const [callId, id] of byCall) if (!sessions.has(id)) byCall.delete(callId);
}
