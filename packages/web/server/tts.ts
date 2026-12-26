/**
 * Sage's voice, from ElevenLabs.
 *
 * The browser still does the listening; only her speaking voice comes from
 * here. The client: "the voice choice is poor" — the browser's own voices are
 * all she had. The key stays on the server: the page asks for audio, never
 * for the key, so it cannot leak through the browser.
 *
 * Without ELEVENLABS_API_KEY nothing changes: the page keeps the browser
 * voice.
 */

/**
 * The voices tried, in order: ELEVENLABS_VOICE_ID when it is set, then
 * "Jessica" (warm, conversational, American) and "Sarah" as the fallback, so
 * a voice that is not available on the account never leaves her silent.
 */
const VOICES = ['cgSgspJ2msm6clMCkdW9', 'EXAVITQu4vr4xnSDxMaL'];
/** More natural than Flash, still fast enough for conversation. */
const MODEL = 'eleven_turbo_v2_5';
/** A little warmer and less flat than the defaults. */
const SETTINGS = { stability: 0.4, similarity_boost: 0.8, style: 0.2, use_speaker_boost: true };
/** One request is a sentence or two; a reply is never this long in one go. */
export const MAX_CHARS_PER_REQUEST = 600;
/**
 * Characters one conversation may turn into speech: a long onboarding is
 * about 8,000. A ceiling, so a bug or misuse cannot run up the bill.
 */
export const MAX_CHARS_PER_SESSION = 40_000;

/**
 * Characters spoken so far, by conversation. Kept here rather than on the
 * session, so speech never writes the conversation back. Per server
 * instance: still a ceiling on the bill.
 */
const spoken = new Map<string, number>();
function allowSpeech(sessionId: string, chars: number): boolean {
  return (spoken.get(sessionId) ?? 0) + chars <= MAX_CHARS_PER_SESSION;
}
/** Counted once the audio exists: a failed attempt costs nothing. */
function charge(sessionId: string, chars: number): void {
  const used = spoken.get(sessionId) ?? 0;
  spoken.delete(sessionId);
  spoken.set(sessionId, used + chars);
  if (spoken.size > 1000) spoken.delete(spoken.keys().next().value!);
}

/**
 * The key, under either name. The setup guide says ELEVENLABS_API_KEY; an
 * earlier copy was saved as Eleven_Labs_API_Key, and both are honoured
 * rather than asking anyone to touch a secret again.
 */
function apiKey(): string | undefined {
  return (process.env.ELEVENLABS_API_KEY ?? process.env.Eleven_Labs_API_Key)?.trim() || undefined;
}

export function ttsReady(): boolean {
  return Boolean(apiKey());
}

function voices(): string[] {
  const chosen = process.env.ELEVENLABS_VOICE_ID?.trim();
  return chosen ? [chosen, ...VOICES.filter((v) => v !== chosen)] : VOICES;
}
/** The voice that last worked, tried first so a fallback is paid for once. */
let working: string | null = null;

/**
 * Audio already made, by text. The greeting and the short lines that recur
 * play at once the second time, and are not paid for again. Per server
 * instance; small, and the oldest go first.
 */
const cache = new Map<string, Uint8Array>();
const CACHE_ENTRIES = 300;
function remember(text: string, audio: Uint8Array): void {
  cache.delete(text);
  cache.set(text, audio);
  if (cache.size > CACHE_ENTRIES) cache.delete(cache.keys().next().value!);
}
function cachedSpeech(text: string): Uint8Array | undefined {
  return cache.get(text);
}
export function isSpoken(text: string): boolean {
  return cache.has(text);
}
/** Test seam: a fresh instance, with nothing said yet. */
export function forgetSpeech(): void {
  cache.clear();
  spoken.clear();
  working = null;
}

/**
 * Opens the connection to ElevenLabs ahead of the first reply, so her first
 * words do not wait on it. Never fails and never waits long.
 */
export async function warmUp(): Promise<void> {
  if (!ttsReady()) return;
  await fetch('https://api.elevenlabs.io/', { method: 'HEAD', signal: AbortSignal.timeout(800) }).catch(() => {});
}

/**
 * The audio for a line, whole: from the cache, or made now. Throws only when
 * ElevenLabs could not give it after every retry.
 */
/**
 * The sentences either side of a line. ElevenLabs reads them for tone only:
 * each line is made on its own, and without them every one started afresh,
 * so a reply sounded like separate recordings put end to end.
 */
export interface Around {
  previous?: string;
  next?: string;
}

export async function speak(sessionId: string, text: string, around: Around = {}): Promise<Uint8Array> {
  const cached = cachedSpeech(text);
  if (cached) return cached;
  if (!allowSpeech(sessionId, text.length)) throw new SpeechLimit();
  const audio = await synthesize(text, around);
  charge(sessionId, text.length);
  remember(text, audio);
  return audio;
}

/** The same, for the voice sent with a reply: a reply never fails over it. */
export async function speakNow(sessionId: string, text: string, around: Around = {}): Promise<Uint8Array | undefined> {
  if (!ttsReady()) return undefined;
  return speak(sessionId, text, around).catch((err) => {
    console.error('voice with the reply:', err instanceof Error ? err.message : err);
    return undefined;
  });
}

export class SpeechLimit extends Error {
  constructor() {
    super('Voice limit for this conversation reached.');
  }
}

/** Waits between attempts at one line, while ElevenLabs is busy or blinked. */
const RETRY_MS = [250, 600, 1200];
/** One attempt never hangs a reply: a line is made in well under a second. */
const ATTEMPT_MS = 10_000;

/**
 * One line of speech, made whole, in her own voice.
 *
 * Nothing on our side gives up on it early or changes her voice:
 * - busy (429, the plan's limit on requests at once), an ElevenLabs error
 *   (5xx), a dropped connection or a hung request is tried again, in the
 *   same voice;
 * - only a voice the account cannot use (400/404) moves to the next voice,
 *   and that one is kept from then on;
 * - a key or billing problem (401/402/403) stops at once: no retry fixes it.
 *
 * Whole rather than streamed: Vercel delivers it in one burst anyway, and a
 * whole answer can be checked and retried, where a stream that broke halfway
 * would have played half a sentence.
 */
async function synthesize(text: string, around: Around = {}): Promise<Uint8Array> {
  const context = {
    ...(around.previous?.trim() ? { previous_text: around.previous.trim().slice(-MAX_CHARS_PER_REQUEST) } : {}),
    ...(around.next?.trim() ? { next_text: around.next.trim().slice(0, MAX_CHARS_PER_REQUEST) } : {}),
  };
  const key = apiKey();
  if (!key) throw new Error('ElevenLabs is not configured.');
  const order = working ? [working, ...voices().filter((v) => v !== working)] : voices();
  let last = 'ElevenLabs did not answer.';
  for (const voice of order) {
    for (let attempt = 0; ; attempt++) {
      let status = 0;
      try {
        const res = await fetch(
          `https://api.elevenlabs.io/v1/text-to-speech/${encodeURIComponent(voice)}?output_format=mp3_44100_128`,
          {
            method: 'POST',
            headers: { 'xi-api-key': key, 'content-type': 'application/json', accept: 'audio/mpeg' },
            body: JSON.stringify({ text, model_id: MODEL, voice_settings: SETTINGS, ...context }),
            signal: AbortSignal.timeout(ATTEMPT_MS),
          },
        );
        status = res.status;
        if (res.ok) {
          const audio = new Uint8Array(await res.arrayBuffer());
          if (audio.byteLength > 0) {
            working = voice;
            return audio;
          }
          last = 'ElevenLabs sent no audio.';
        } else {
          // The status and ElevenLabs' own reason, never the key.
          last = `ElevenLabs refused (${res.status}): ${(await res.text().catch(() => '')).slice(0, 200)}`;
        }
      } catch (err) {
        last = `ElevenLabs unreachable: ${err instanceof Error ? err.message : String(err)}`;
      }
      if (status === 401 || status === 402 || status === 403) throw new Error(last);
      if (status === 400 || status === 404) break; // this voice, not this moment
      const wait = RETRY_MS[attempt];
      if (wait === undefined) throw new Error(last);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  throw new Error(last);
}
