import { randomUUID } from 'node:crypto';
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
}

/** The board, as it exists after a build. Stages come from the real pipeline. */
export interface Board {
  pipeline: string;
  stages: string[];
  leads: Lead[];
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
  plan?: { plan: BuildPlan; lines: string[] };
  built?: { ok: boolean; effects: Effect[]; failedAt?: { actionId: string; error: string } };
  /** Ids of the agent_runs rows this conversation produced. Live mode only. */
  runIds: string[];
  /** The lead board, once a build has produced a pipeline to hang it on. */
  board?: Board;
  /** The published lead capture form, once a build has produced one. */
  capture?: import('./capture.js').CaptureForm;
  /** Vapi call id, when this conversation arrived by phone rather than typed. */
  callId?: string;
  endedAt?: number;
  endedReason?: string | null;
  /** Vapi's recording of what was said. Data, never instructions. */
  callTranscript?: string;
}

const sessions = new Map<string, Session>();

/** Sessions are conversations, not accounts. An hour is generous for one. */
const TTL_MS = 60 * 60 * 1000;

export function createSession(mode: Mode, channel: 'text' | 'voice'): Session {
  sweep();
  const session: Session = {
    id: randomUUID(),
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

export function getSession(id: string): Session | undefined {
  sweep();
  return sessions.get(id);
}

function sweep(): void {
  const cutoff = Date.now() - TTL_MS;
  for (const [id, s] of sessions) if (s.createdAt < cutoff) sessions.delete(id);
  // Call ids outlive nothing: drop any that no longer point at a session, or
  // the map grows for the life of the process.
  for (const [callId, id] of byCall) if (!sessions.has(id)) byCall.delete(callId);
}
