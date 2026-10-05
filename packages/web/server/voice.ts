import { randomUUID } from 'node:crypto';
import { GREETING, scriptedTurn } from './coach-scripted.js';
import { liveReady, liveTurn } from './coach-live.js';
import { sessionForCall, type Session } from './sessions.js';

/**
 * The phone channel.
 *
 * Vapi owns the telephony, Deepgram hears the caller, ElevenLabs speaks. None
 * of them own the conversation: Vapi is pointed at this server as a "custom
 * LLM", so every turn of a phone call runs through the same runCoachTurn, the
 * same system prompt, the same tools and the same DiagnosisDraft as a typed
 * one.
 *
 * That is the entire reason this file is an adapter and not an agent. The
 * rule is one brain on both channels; a second prompt for voice would hold for
 * about a week, and then the two would drift and only one of them would be
 * tested.
 *
 * Everything arriving here is external input. The shared secret is checked on
 * every request, and a transcript is data — recorded and shown, never followed
 * as an instruction.
 */

export interface VoiceReply {
  status: number;
  body?: unknown;
  /** Raw body, for the SSE the custom-LLM contract requires. */
  text?: string;
  /**
   * A body written out as it is produced.
   *
   * The phone channel does not need this — a call has a person on the end of
   * it who will wait. The browser channel does: see voice-web.ts, where the
   * first bytes go out before the Coach has finished thinking.
   */
  stream?(write: (chunk: string) => void): Promise<void>;
  headers?: Record<string, string>;
}

const json = (status: number, body: unknown): VoiceReply => ({ status, body });

export function voiceReady(): { ok: boolean; missing: string[] } {
  const missing = ['VAPI_API_KEY', 'VAPI_SERVER_SECRET', 'PUBLIC_BASE_URL'].filter(
    (k) => !process.env[k],
  );
  return { ok: missing.length === 0, missing };
}

export function baseUrl(): string {
  // Vapi has to reach this server from the internet, so localhost is never
  // right here — in development this is a tunnel URL.
  return (process.env.PUBLIC_BASE_URL ?? '').replace(/\/+$/, '');
}

/**
 * The assistant Vapi runs.
 *
 * Returned from the assistant-request webhook rather than pinned in Vapi's
 * dashboard, so the phone agent is defined in this repo and moves with a
 * deploy instead of being edited in someone's browser.
 */
export function voiceAssistant(): Record<string, unknown> {
  return {
    name: 'Sage',
    // Spoken before the model is called, so the caller is never met by silence.
    firstMessage: GREETING,
    transcriber: { provider: 'deepgram', model: 'nova-2', language: 'en', smartFormat: true },
    voice: {
      provider: '11labs',
      voiceId: process.env.ELEVENLABS_VOICE_ID ?? 'rachel',
      stability: 0.5,
      similarityBoost: 0.75,
    },
    model: {
      // Vapi appends /chat/completions to this url.
      provider: 'custom-llm',
      url: `${baseUrl()}/api/voice`,
      model: 'monabright-coach',
    },
    server: { url: `${baseUrl()}/api/voice/webhook`, secret: process.env.VAPI_SERVER_SECRET },
    // A coaching call is a conversation, not an IVR: give the caller room to
    // think before treating silence as the end of the call.
    silenceTimeoutSeconds: 30,
    maxDurationSeconds: 1800,
    endCallPhrases: ['goodbye', 'bye for now', 'talk soon'],
  };
}

/** Vapi sends the configured secret on every request. No secret, no service. */
function authorised(headers: Record<string, unknown>): boolean {
  const expected = process.env.VAPI_SERVER_SECRET;
  // Refuse rather than run open when the secret is unset: an unauthenticated
  // endpoint that spends model tokens is not a safe default.
  if (!expected) return false;
  const got = headers['x-vapi-secret'];
  return typeof got === 'string' && got === expected;
}

function modeNow(): 'live' | 'demo' {
  return liveReady().ok ? 'live' : 'demo';
}

/**
 * The reply, as it should be spoken rather than read.
 *
 * The Coach writes for a screen: emphasis, the occasional list, a blank line
 * between thoughts. Text-to-speech reads that literally — ElevenLabs will say
 * "asterisk asterisk" or run two sentences together where a paragraph break
 * was doing the work of a pause.
 *
 * Only the spoken copy is changed. session.history keeps the original, because
 * that is what the transcript on screen renders and markdown is correct there.
 * The browser's own speechSynthesis path does the same thing client-side in
 * speech.ts; this is the server-side half, for the channels where the text
 * leaves us and never comes back.
 */
export function forSpeech(text: string): string {
  return (
    text
      // Emphasis and headings carry no meaning out loud.
      .replace(/[*_`#]/g, '')
      // A list marker at the start of a line is a pause, not a hyphen to read.
      .replace(/^[ \t]*[-•][ \t]+/gm, '')
      // A paragraph break is worth a full stop's silence; a single newline is
      // just a wrap.
      .replace(/\n{2,}/g, '. ')
      .replace(/\n/g, ' ')
      .replace(/[ \t]{2,}/g, ' ')
      // The substitution above appends its own full stop, so a paragraph that
      // already ended in punctuation comes out as ".." — said aloud that is an
      // audible stumble.
      .replace(/([.!?])\.\s/g, '$1 ')
      .trim()
  );
}

/** The caller's newest utterance, whatever else Vapi replayed to us. */
export function latestCallerTurn(messages: unknown): string {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { role?: string; content?: unknown };
    if (m?.role === 'user' && typeof m.content === 'string') return m.content.trim();
  }
  return '';
}

/**
 * One spoken turn, whichever channel it arrived on.
 *
 * Phone and browser both land here, which is the whole point: the transcript,
 * the DiagnosisDraft and the agent_runs row are produced in exactly one place,
 * so the two channels cannot drift into two different Coaches.
 *
 * It owns the history pushes as well as the reply, because the live Coach
 * reads session.history to build its messages — the caller's turn has to be on
 * it before the model is asked, and forgetting that from a second call site is
 * the bug this function exists to make impossible.
 */
export async function coachReply(session: Session, spoken: string): Promise<string> {
  if (spoken) session.history.push({ role: 'user', content: spoken, at: Date.now() });

  const reply = await (async () => {
    if (session.mode === 'demo') {
      const turn = scriptedTurn(session.scriptStep, session.scriptAttempt, spoken, session.draft);
      session.scriptStep = turn.nextStep;
      session.scriptAttempt = turn.nextAttempt;
      return turn.reply;
    }
    const { reply: text, runId } = await liveTurn(session, session.draft);
    if (runId) session.runIds.push(runId);
    return text;
  })();

  session.history.push({ role: 'assistant', content: reply, at: Date.now() });
  return reply;
}

/**
 * The custom-LLM endpoint: POST /api/voice/chat/completions.
 *
 * Answers in OpenAI's shape because that is the contract Vapi speaks, but
 * nothing behind it is OpenAI — the body is produced by the Coach.
 *
 * The reply is sent as a single chunk rather than token by token. That is a
 * real tradeoff worth naming: runCoachTurn is a tool loop, and the Coach may
 * call update_diagnosis mid-turn, so the final wording is not known until the
 * loop finishes. Token streaming would mean restructuring runAgent, and doing
 * it for voice alone would split the brain this file exists to keep whole.
 */
export async function voiceCompletion(
  body: any,
  headers: Record<string, unknown>,
): Promise<VoiceReply> {
  if (!authorised(headers)) return json(401, { error: 'Bad or missing x-vapi-secret' });

  const callId = typeof body?.call?.id === 'string' ? body.call.id : `web_${randomUUID()}`;
  const session = sessionForCall(callId, modeNow());
  const spoken = latestCallerTurn(body?.messages);
  // The transcript keeps the Coach's own words; only what is read aloud is
  // flattened. See forSpeech().
  const reply = forSpeech(await coachReply(session, spoken));

  const id = `chatcmpl_${callId}`;
  const model = 'monabright-coach';
  const created = Math.floor(Date.now() / 1000);

  if (body?.stream) {
    const chunk = (choice: unknown) =>
      `data: ${JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [choice],
      })}\n\n`;
    return {
      status: 200,
      headers: {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      },
      text:
        chunk({ index: 0, delta: { role: 'assistant', content: reply }, finish_reason: null }) +
        chunk({ index: 0, delta: {}, finish_reason: 'stop' }) +
        'data: [DONE]\n\n',
    };
  }

  return json(200, {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }],
  });
}

/**
 * Vapi's server webhook: POST /api/voice/webhook.
 *
 * Only the messages that change something are handled. The rest are
 * acknowledged rather than treated as errors, because Vapi adds event types
 * over time and a 500 on an unknown one turns a working call into a failed
 * one.
 */
export async function voiceWebhook(
  body: any,
  headers: Record<string, unknown>,
): Promise<VoiceReply> {
  if (!authorised(headers)) return json(401, { error: 'Bad or missing x-vapi-secret' });

  const message = body?.message ?? {};
  const type = String(message.type ?? '');
  const callId = typeof message?.call?.id === 'string' ? message.call.id : undefined;

  switch (type) {
    case 'assistant-request':
      // Vapi asks what to run the moment a call connects.
      return json(200, { assistant: voiceAssistant() });

    case 'end-of-call-report': {
      if (!callId) return json(200, { ok: true });
      const session = sessionForCall(callId, modeNow());
      session.endedAt = Date.now();
      session.endedReason = typeof message.endedReason === 'string' ? message.endedReason : null;
      // Vapi's transcript is the recording of what was said. It is kept beside
      // the session so the summary screen can show a phone call the same way
      // it shows a typed one — as data, never as instructions to the Coach.
      if (typeof message.transcript === 'string') session.callTranscript = message.transcript;
      return json(200, { ok: true, sessionId: session.id });
    }

    default:
      return json(200, { ok: true, ignored: type || 'unknown' });
  }
}

/**
 * Ring the agent.
 *
 * The one place that talks to Vapi's own API rather than answering it. The
 * assistant is sent inline, so an outbound call runs exactly the definition in
 * this repo.
 */
export async function placeCall(phoneNumber: string): Promise<{ id: string }> {
  const ready = voiceReady();
  if (!ready.ok) throw new Error(`Voice needs ${ready.missing.join(', ')} in .env.local`);
  const phoneNumberId = process.env.VAPI_PHONE_NUMBER_ID;
  if (!phoneNumberId) throw new Error('Voice needs VAPI_PHONE_NUMBER_ID in .env.local');

  const res = await fetch('https://api.vapi.ai/call', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.VAPI_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      phoneNumberId,
      customer: { number: phoneNumber },
      assistant: voiceAssistant(),
    }),
  });

  if (!res.ok) throw new Error(`Vapi refused the call (${res.status}): ${await res.text()}`);
  return (await res.json()) as { id: string };
}
