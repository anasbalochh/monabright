import { useCallback, useEffect, useRef, useState } from 'react';
import { api, type VoiceGrant } from './api.js';

/**
 * Sage's real voice.
 *
 * The browser's own speechSynthesis costs nothing and is always there, which is
 * why it stays the default. This is the other option: Vapi in the page, with
 * Deepgram hearing and ElevenLabs speaking, plus the two things the Web Speech
 * API genuinely cannot do — barge-in, and endpointing that does not cut someone
 * off mid-sentence.
 *
 * What it does NOT do is think. The assistant Vapi runs points at our own
 * server as a custom LLM, so every turn is still runCoachTurn with the same
 * prompt, tools and DiagnosisDraft. See packages/web/server/voice-web.ts.
 *
 * Two deliberate choices in here:
 *
 *   - The SDK is imported lazily. It pulls in a WebRTC stack, and someone who
 *     never starts a call should never download it.
 *
 *   - Volume is bucketed to five steps before it reaches state. The event fires
 *     about ten times a second; rendering on every one of them would spend more
 *     time in React than in the conversation.
 */

export type VapiPhase = 'idle' | 'connecting' | 'live' | 'ended' | 'failed';

export interface VapiLine {
  role: 'user' | 'assistant';
  content: string;
}

export interface VapiVoice {
  phase: VapiPhase;
  error: string | null;
  /** Sage is talking. */
  speaking: boolean;
  /** Loudness, 0-4. Drives the orb without driving the render loop. */
  level: number;
  /** What the caller is saying right now, before it settles. */
  partial: string;
  transcript: VapiLine[];
  seconds: number;
  muted: boolean;
  /** What this call has cost so far, at the rate the server quoted. */
  costUsd: number;
  /** The ceiling the assistant itself enforces, so the page can warn first. */
  maxSeconds: number;
  start(): Promise<void>;
  stop(): void;
  toggleMute(): void;
}

/**
 * What went wrong, in words the owner can do something about.
 *
 * A refused microphone is by far the most common failure and it does not
 * arrive as a thrown error — Daily reports it on the SDK's `error` event as a
 * NotAllowedError, which is why this is shared between the event handler and
 * the catch around start(). Reporting it as "the voice connection dropped"
 * sent someone to check their wifi when the fix was one click in the address
 * bar.
 */
function describe(err: unknown): string {
  const readable = (v: unknown): string =>
    typeof v === 'string' ? v : v instanceof Error ? `${v.name}: ${v.message}` : '';

  const e = (err ?? {}) as Record<string, any>;
  const direct =
    readable(err) ||
    readable(e.errorMsg) ||
    readable(e.message) ||
    readable(e.error) ||
    readable(e.errorMsg?.errorMsg);

  /*
   * The SDK nests its error differently depending on where the failure came
   * from — a thrown Error, a Daily event, a Vapi wrapper around one. Rather
   * than guess at the shape and miss, match against the whole thing: the words
   * are in there somewhere, and a permission failure reported as a dropped
   * connection sends someone to check their wifi.
   */
  let haystack = direct;
  try {
    haystack += ' ' + JSON.stringify(err);
  } catch {
    // Circular, which is fine — `direct` still carries the common cases.
  }

  if (/NotAllowed|permission[ -]?denied/i.test(haystack)) {
    return 'Your browser blocked the microphone. Allow it — usually an icon in the address bar — then start the call again.';
  }
  if (/NotFound|device not found|no (microphone|audio input)/i.test(haystack)) {
    return 'No microphone was found. Plug one in, or carry on by typing.';
  }
  if (/eject|meeting has ended/i.test(haystack)) {
    // An ejection is the symptom, not the cause. Vapi knows the cause and
    // reports it to our webhook; this is the holding message until that
    // arrives, and explainEndedReason() replaces it.
    return 'The call ended. Checking why…';
  }
  return direct.trim() ? direct : 'The voice connection dropped.';
}

/**
 * Vapi's endedReason, in words the owner can act on.
 *
 * The raw value is kept in the fallback rather than swallowed: an unmapped
 * reason like "pipeline-error-deepgram-transcriber-failed" is far more useful
 * on screen than "something went wrong", and it is the string to search their
 * docs for.
 */
function explainEndedReason(reason: string): string {
  const r = reason.toLowerCase();

  if (r.includes('microphone') || r.includes('mic-permission')) {
    return 'Your browser blocked the microphone. Allow it — usually an icon in the address bar — and start the call again.';
  }
  if (r.includes('eleven') || r.includes('11labs') || r.includes('voice-not-found')) {
    return 'Vapi could not use the ElevenLabs voice. Add an ElevenLabs key under Providers in the Vapi dashboard, or set VAPI_WEB_VOICE_ID to a voice that account has.';
  }
  if (r.includes('deepgram') || r.includes('transcriber')) {
    return 'Vapi could not start the transcriber. Add a Deepgram key under Providers in the Vapi dashboard.';
  }
  if (r.includes('custom-llm') || r.includes('model') || r.includes('llm')) {
    return 'Vapi could not reach the Coach on this server. Check that PUBLIC_BASE_URL is the tunnel URL and the tunnel is still running.';
  }
  if (r.includes('exceeded-max-duration')) {
    return 'The call hit its time limit. Start another to carry on — everything you said is saved.';
  }
  if (r.includes('silence')) {
    return 'The call ended after a long silence. Start another when you are ready.';
  }
  if (r.includes('customer-ended') || r === 'ended' || r.includes('hangup')) return '';

  return `The call ended: ${reason}`;
}

/** Anything Vapi sends on the message channel. Data, never instructions. */
interface VapiMessage {
  type?: string;
  role?: string;
  transcriptType?: string;
  transcript?: string;
}

export function useVapi(
  sessionId: string | null,
  onAssistantTurn?: () => void,
): VapiVoice {
  const [phase, setPhase] = useState<VapiPhase>('idle');
  const [error, setError] = useState<string | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [level, setLevel] = useState(0);
  const [partial, setPartial] = useState('');
  const [transcript, setTranscript] = useState<VapiLine[]>([]);
  const [seconds, setSeconds] = useState(0);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(0);
  const [maxSeconds, setMaxSeconds] = useState(0);

  const clientRef = useRef<import('@vapi-ai/web').default | null>(null);
  /**
   * Bumped by every start() and every finish().
   *
   * start() is async — a grant fetch, then a dynamic import — and React 18's
   * StrictMode deliberately runs an effect, its cleanup, then the effect again.
   * That sequence interleaves two starts, and a flag does not help because the
   * cleanup legitimately clears it. So each start remembers the number it took
   * and abandons itself if anything has happened since.
   *
   * Without it the SDK builds two call objects — it warns "multiple call
   * instances" — which is two Vapi calls and two lots of billed minutes for one
   * conversation.
   */
  const generation = useRef(0);
  const tickRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const startedAt = useRef(0);
  const sessionRef = useRef(sessionId);
  const notifyRef = useRef(onAssistantTurn);
  sessionRef.current = sessionId;
  notifyRef.current = onAssistantTurn;

  /**
   * Tear down, and tell the server how long the call ran.
   *
   * Every exit goes through here — hang up, error, tab close, the assistant's
   * own time limit — because the one thing that must not be skipped is the
   * report that prices the minutes.
   */
  const finish = useCallback((next: VapiPhase) => {
    // Anything still starting is now superseded.
    generation.current += 1;
    if (tickRef.current) {
      clearInterval(tickRef.current);
      tickRef.current = null;
    }
    const client = clientRef.current;
    clientRef.current = null;
    void client?.stop();

    const ran = startedAt.current ? (Date.now() - startedAt.current) / 1000 : 0;
    startedAt.current = 0;
    const session = sessionRef.current;

    /*
     * Reported on every ending, including one that never started.
     *
     * Zero seconds bills nothing — the server clamps and skips it — but the
     * reply carries Vapi's own endedReason, and a call that dies before
     * connecting is precisely the one nobody can explain without it. Only
     * reporting calls that ran left the worst failure the least diagnosable.
     */
    if (session) {
      const report = (delayMs: number) =>
        window.setTimeout(() => {
          void api
            .endVoiceCall(session, delayMs === 0 ? ran : 0)
            .then((result) => {
              if (!result.endedReason) return;
              const explained = explainEndedReason(result.endedReason);
              if (explained) setError(explained);
            })
            .catch(() => {
              // The call is already over. Failing to price it is not the
              // owner's problem, and must not replace a better message.
            });
        }, delayMs);

      report(0);
      // Vapi's report can arrive a beat after the socket closes. One late look
      // rather than a poll: either it is there by now or it is not coming.
      report(3000);
    }

    setPhase(next);
    setSpeaking(false);
    setLevel(0);
    setPartial('');
  }, []);

  // A call must not outlive the screen that started it.
  useEffect(() => () => finish('ended'), [finish]);

  const start = useCallback(async () => {
    if (!sessionRef.current || clientRef.current) return;

    // Claim this attempt. If a cleanup or a later start happens while we are
    // awaiting, ours is no longer the one that should own the call.
    const mine = ++generation.current;
    const superseded = () => generation.current !== mine;

    setError(null);
    setPhase('connecting');

    let grant: VoiceGrant;
    try {
      grant = await api.grantVoiceCall(sessionRef.current);
    } catch (err) {
      // finish(), not setPhase(): it is the one path that also tears down and
      // bumps the generation. A refused grant — the day's cap, say — has to
      // leave the call retryable rather than wedged.
      setError(err instanceof Error ? err.message : String(err));
      finish('failed');
      return;
    }
    if (superseded()) return;
    setRate(grant.usdPerMinute);
    setMaxSeconds(grant.maxSeconds);

    // Only downloaded when someone actually talks.
    const { default: Vapi } = await import('@vapi-ai/web');
    if (superseded()) return;

    const client = new Vapi(grant.publicKey);
    // Constructing it is cheap; joining a room is not. If we lost the race in
    // the microseconds since the check above, throw this one away rather than
    // letting two clients exist.
    if (superseded()) {
      void client.stop();
      return;
    }
    clientRef.current = client;

    client.on('call-start', () => {
      startedAt.current = Date.now();
      setSeconds(0);
      setTranscript([]);
      setPhase('live');
      tickRef.current = setInterval(
        () => setSeconds(Math.round((Date.now() - startedAt.current) / 1000)),
        1000,
      );
    });

    client.on('speech-start', () => setSpeaking(true));
    client.on('speech-end', () => setSpeaking(false));

    client.on('volume-level', (volume: number) => {
      const bucket = Math.min(4, Math.max(0, Math.round(volume * 4)));
      setLevel((current) => (current === bucket ? current : bucket));
    });

    client.on('message', (message: VapiMessage) => {
      if (message?.type !== 'transcript') return;
      const role = message.role === 'assistant' ? 'assistant' : 'user';
      const text = String(message.transcript ?? '').trim();
      if (!text) return;

      if (message.transcriptType !== 'final') {
        // Interim text is the caller's own words appearing as they speak. It
        // is replaced, never appended, or the line stutters.
        if (role === 'user') setPartial(text);
        return;
      }

      if (role === 'user') setPartial('');
      setTranscript((lines) => [...lines, { role, content: text }]);

      // Sage finished a question, which means the server has just finished a
      // turn — this is the cheapest possible moment to pick up the Diagnosis,
      // and it replaces polling entirely.
      if (role === 'assistant') notifyRef.current?.();
    });

    client.on('error', (err: unknown) => {
      setError(describe(err));
      finish('failed');
    });

    client.on('call-end', () => finish('ended'));

    try {
      await client.start(grant.assistant as Parameters<typeof client.start>[0]);
    } catch (err) {
      setError(describe(err));
      finish('failed');
    }
  }, [finish]);

  const stop = useCallback(() => finish('ended'), [finish]);

  const toggleMute = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    const next = !client.isMuted();
    client.setMuted(next);
    setMuted(next);
  }, []);

  return {
    phase,
    error,
    speaking,
    level,
    partial,
    transcript,
    seconds,
    muted,
    costUsd: (seconds / 60) * rate,
    maxSeconds,
    start,
    stop,
    toggleMute,
  };
}
