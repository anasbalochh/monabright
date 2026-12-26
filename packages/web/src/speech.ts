import { useCallback, useEffect, useRef, useState } from 'react';
import { trackVoice } from './voice-level.js';
import { forSpeech, remoteChunks, speechPieces, type ReadyVoice } from './speech-text.js';

export type { ReadyVoice };

/**
 * Voice in the browser.
 *
 * The phone channel (Vapi -> Deepgram -> ElevenLabs) is the production one and
 * it needs keys, a phone number and a public URL. This is the same
 * conversation on the page in front of you, using what the browser already
 * has: speechSynthesis to speak and SpeechRecognition to listen.
 *
 * It costs nothing, needs no keys, and works today. The tradeoff is honest —
 * the voice is the operating system's rather than ElevenLabs', and recognition
 * is Chrome and Edge only. Where a piece is missing the screen degrades to
 * typing rather than breaking.
 */

type Recognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  start(): void;
  stop(): void;
  abort(): void;
  onresult: ((e: any) => void) | null;
  onerror: ((e: any) => void) | null;
  onend: (() => void) | null;
};

function recognitionCtor(): (new () => Recognition) | null {
  if (typeof window === 'undefined') return null;
  const w = window as any;
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

const canSpeak = () => typeof window !== 'undefined' && 'speechSynthesis' in window;

/**
 * One female English voice, the same one every time.
 *
 * Sage is a woman. Seen by the client: her first line came out in a man's
 * voice — the machine default, spoken before the voice list had loaded —
 * and the next line in a woman's. The list is female voices in order of how
 * natural they sound; a male voice is never chosen, even as a fallback.
 */
const FEMALE = [
  'Microsoft Aria Online',
  'Microsoft Jenny Online',
  'Microsoft Ava Online',
  'Microsoft Emma Online',
  'Google US English',
  'Samantha',
  'Ava',
  'Allison',
  'Susan',
  'Microsoft Aria',
  'Microsoft Jenny',
  'Microsoft Zira',
  'Google UK English Female',
  'Karen',
  'Moira',
  'Tessa',
  'Victoria',
  'Hazel',
];
const MALE = /david|mark|guy|ryan|daniel|alex\b|fred|george|james|thomas|christopher|eric|roger|steffan|brian|andrew|male/i;

function pickVoice(): SpeechSynthesisVoice | null {
  const all = window.speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
  if (!all.length) return null;
  for (const name of FEMALE) {
    const hit = all.find((v) => v.name.includes(name));
    if (hit) return hit;
  }
  return all.find((v) => v.lang === 'en-US' && !MALE.test(v.name)) ?? all.find((v) => !MALE.test(v.name)) ?? null;
}

/** The voice list, once the browser has it — it arrives late on first load. */
function voicesReady(timeoutMs = 2000): Promise<void> {
  if (!canSpeak() || window.speechSynthesis.getVoices().length) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      window.speechSynthesis.removeEventListener('voiceschanged', done);
      resolve();
    };
    window.speechSynthesis.addEventListener('voiceschanged', done);
    setTimeout(done, timeoutMs);
  });
}

export interface Speech {
  canSpeak: boolean;
  canListen: boolean;
  speaking: boolean;
  listening: boolean;
  /** Speak, then call onDone. Calls onDone even when speech is unavailable. */
  say(text: string, onDone?: () => void, ready?: ReadyVoice): void;
  /** Listen for one answer. */
  hear(onResult: (transcript: string) => void, onFail?: () => void): void;
  /** Stop everything, now. */
  hush(): void;
}

/** How long audio may sit silent before she goes on without it. */
const STALL_MS = 4000;
/** Waits before a failed request for her voice is asked again. */
const RETRIES_MS = [400, 1000];

function fromBase64(audio: string): Blob {
  const raw = atob(audio);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: 'audio/mpeg' });
}

/** Audio for a piece of text, from the server (ElevenLabs). */
/** Her voice for one chunk, told the chunks either side so it flows on. */
export type RemoteVoice = (text: string, around?: { previous?: string; next?: string }) => Promise<Response>;

/**
 * @param remote Sage's natural voice, when it is set up. Without it, or when
 *   it fails, she speaks with the browser's own voice.
 */
export function useSpeech(remote?: RemoteVoice): Speech {
  const [speaking, setSpeaking] = useState(false);
  const [listening, setListening] = useState(false);
  const recogRef = useRef<Recognition | null>(null);
  const remoteRef = useRef<RemoteVoice | undefined>(remote);
  remoteRef.current = remote;
  const audioRef = useRef<HTMLAudioElement | null>(null);
  /** The latest say(): an earlier one still waiting for voices is dropped. */
  const sayToken = useRef(0);
  const voiceRef = useRef<SpeechSynthesisVoice | null>(null);

  // Voices load asynchronously, and on some browsers the first getVoices() is
  // empty. Grab them when they arrive.
  useEffect(() => {
    if (!canSpeak()) return;
    const load = () => { voiceRef.current = pickVoice(); };
    load();
    window.speechSynthesis.addEventListener('voiceschanged', load);
    return () => window.speechSynthesis.removeEventListener('voiceschanged', load);
  }, []);

  // Never leave a voice talking to an empty room.
  useEffect(() => () => {
    if (canSpeak()) window.speechSynthesis.cancel();
    audioRef.current?.pause();
    recogRef.current?.abort();
  }, []);

  const hush = useCallback(() => {
    // Whatever was being said is over; nothing it was going to start follows.
    sayToken.current += 1;
    if (canSpeak()) window.speechSynthesis.cancel();
    audioRef.current?.pause();
    recogRef.current?.abort();
    recogRef.current = null;
    setSpeaking(false);
    setListening(false);
  }, []);

  /**
   * One piece of audio, played to the end. False when it could not play
   * (blocked, or broken), so the caller can fall back to the browser voice.
   */
  /**
   * Played whole. Playing while it downloads (MediaSource) was tried: it
   * stalled with the tab in the background, and Vercel delivers the audio in
   * one burst anyway, so it gained nothing.
   */
  const playAudio = (blob: Blob): Promise<'played' | 'failed' | 'stuck'> => {
    const url = URL.createObjectURL(blob);
    return new Promise((resolve) => {
      const audio = new Audio(url);
      audioRef.current = audio;
      // Measured, so her mouth moves with the sound and closes in the gaps.
      trackVoice(audio);
      let over = false;
      let stall: ReturnType<typeof setTimeout> | undefined;
      const finish = (how: 'played' | 'failed' | 'stuck') => {
        if (over) return;
        over = true;
        clearTimeout(stall);
        document.removeEventListener('visibilitychange', watch);
        audio.onended = audio.onerror = audio.onpause = audio.onplaying = audio.onwaiting = null;
        if (how === 'stuck') audio.pause();
        URL.revokeObjectURL(url);
        resolve(how);
      };
      /**
       * Audio that will not start must not leave her "speaking" for ever.
       * Only counted while the page is in front: Chrome holds media back in a
       * tab that is not, and there she simply waits and speaks when they come
       * back, in her own voice.
       */
      let started = false;
      const watch = () => {
        clearTimeout(stall);
        if (!started && document.visibilityState === 'visible') stall = setTimeout(() => finish('stuck'), STALL_MS);
      };
      document.addEventListener('visibilitychange', watch);
      audio.onplaying = () => {
        started = true;
        clearTimeout(stall);
      };
      audio.onended = () => finish('played');
      audio.onerror = () => finish('failed');
      // Paused by hush(): over, on purpose.
      audio.onpause = () => finish('played');
      watch();
      audio.play().catch(() => finish('failed'));
    });
  };

  /**
   * The browser's own voice, a sentence or so at a time. Chrome's network
   * voices stop silently on a long utterance, so pieces stay short.
   */
  const speakBrowser = (pieces: string[], token: number, done: () => void) => {
    if (!canSpeak() || !pieces.length) return done();
    void voicesReady().then(() => {
      if (token !== sayToken.current) return;
      voiceRef.current = voiceRef.current ?? pickVoice();
      pieces.forEach((piece, i) => {
        const utterance = new SpeechSynthesisUtterance(piece);
        if (voiceRef.current) {
          utterance.voice = voiceRef.current;
          utterance.lang = voiceRef.current.lang;
        }
        utterance.rate = 1.02;
        utterance.pitch = 1;
        if (i === pieces.length - 1) utterance.onend = done;
        // A speech error must not strand the conversation with no way forward.
        utterance.onerror = () => {
          // Only the reply still being said is stopped; a newer one is not.
          if (token === sayToken.current) window.speechSynthesis.cancel();
          done();
        };
        window.speechSynthesis.speak(utterance);
      });
    });
  };

  const say = useCallback((text: string, onDone?: () => void, ready?: ReadyVoice) => {
    if (!text.trim() || (!canSpeak() && !remoteRef.current)) { onDone?.(); return; }
    if (canSpeak()) window.speechSynthesis.cancel();
    audioRef.current?.pause();
    /**
     * Never listen while she talks. Seen in a Chrome run: the agent typed an
     * answer while the mic was still open, Sage spoke the reply ("Hasan, good
     * to hear from you…"), and the mic heard her and sent "Kisan" as the
     * agent's next message.
     */
    recogRef.current?.abort();
    recogRef.current = null;
    setListening(false);
    setSpeaking(true);

    // Only the latest request speaks: seen in a Chrome run, opening Sage from
    // the CRM asked twice while the voices loaded, and the greeting was
    // queued twice.
    const token = ++sayToken.current;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      // Stopped on purpose (hush, or a newer reply): the mic stays shut.
      if (token !== sayToken.current) return;
      setSpeaking(false);
      onDone?.();
    };

    const pieces = speechPieces(forSpeech(text));
    const remote = remoteRef.current;
    // The browser's voice only where her own is not set up at all.
    if (!remote) return speakBrowser(pieces, token, done);

    /**
     * Her own voice, and only her own. Seen by the client: she started in her
     * voice, switched to the robotic browser voice for a moment, then came
     * back. Now a request that fails is asked again, twice; audio that will
     * not play is tried again; and what still cannot be had is skipped (the
     * words are on the screen) — never said in another voice.
     *
     * The first words usually came with the reply, so she starts at once.
     * Each later chunk is asked for while the one before it plays, so there
     * is no gap between sentences.
     */
    const chunks = remoteChunks(pieces);
    const fetchAudio = async (i: number): Promise<Blob> => {
      const chunk = chunks[i]!;
      if (ready && ready.text === chunk) return fromBase64(ready.audio);
      for (let attempt = 0; ; attempt++) {
        try {
          return await (await remote(chunk, { previous: chunks[i - 1], next: chunks[i + 1] })).blob();
        } catch (err) {
          const wait = RETRIES_MS[attempt];
          if (wait === undefined || token !== sayToken.current) throw err;
          await new Promise((r) => setTimeout(r, wait));
        }
      }
    };
    void (async () => {
      let next: Promise<Blob> | null = fetchAudio(0);
      for (let i = 0; i < chunks.length; i++) {
        let blob: Blob | null;
        try {
          blob = await next!;
        } catch {
          blob = null;
        }
        if (token !== sayToken.current) return;
        next = i + 1 < chunks.length ? fetchAudio(i + 1) : null;
        next?.catch(() => {});
        if (blob && (await playAudio(blob)) !== 'played' && token === sayToken.current) await playAudio(blob);
        if (token !== sayToken.current) return;
      }
      done();
    })();
  }, []);

  /**
   * Listen for one answer, however long, and wait for it.
   *
   * It used to stop at the first pause and give up after one silence, so an
   * agent who took a breath mid-answer was cut off, and one who paused to
   * think got "Didn't catch that. Tap the mic" — the conversation stopped
   * until they found the button. Now it keeps listening through pauses,
   * ends the answer after a short silence once they have spoken, and starts
   * listening again by itself if they have not said anything yet.
   */
  const hear = useCallback((onResult: (t: string) => void, onFail?: () => void) => {
    const Ctor = recognitionCtor();
    if (!Ctor) { onFail?.(); return; }

    // How long a pause ends their answer. 1.8 s felt slow to the client;
    // 1.2 s still lets someone take a breath mid-sentence.
    const QUIET_AFTER_SPEECH_MS = 1200;
    const MAX_WAITS = 4; // Chrome ends a silent session after ~7 s; about half a minute in all.
    let waits = 0;
    let finals = '';
    let interim = '';
    let silence: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    // Cut off on purpose — she started speaking, or they typed instead. What
    // was half-heard then is not an answer.
    let aborted = false;

    const start = () => {
      recogRef.current?.abort();
      const recognition = new Ctor();
      recogRef.current = recognition;
      recognition.lang = 'en-US';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognition.maxAlternatives = 1;

      recognition.onresult = (e: any) => {
        interim = '';
        for (let i = e.resultIndex ?? 0; i < e.results.length; i++) {
          const piece = String(e.results[i]?.[0]?.transcript ?? '');
          if (e.results[i].isFinal) finals = `${finals} ${piece}`.trim();
          else interim = `${interim} ${piece}`.trim();
        }
        // They are talking: the answer ends only after a quiet moment.
        if (silence) clearTimeout(silence);
        silence = setTimeout(() => recognition.stop(), QUIET_AFTER_SPEECH_MS);
      };
      recognition.onerror = (e: any) => {
        if (e?.error === 'aborted') {
          stopped = true;
          aborted = true;
        }
        if (e?.error === 'not-allowed' || e?.error === 'service-not-allowed') stopped = true;
      };
      recognition.onend = () => {
        if (silence) clearTimeout(silence);
        if (recogRef.current === recognition) recogRef.current = null;
        if (aborted) return;
        const heard = `${finals} ${interim}`.trim();
        if (heard) {
          setListening(false);
          onResult(heard);
          return;
        }
        // Nothing yet: keep the door open rather than stopping the call.
        if (!stopped && waits < MAX_WAITS) {
          waits += 1;
          try {
            start();
            return;
          } catch {
            // fall through to a miss
          }
        }
        setListening(false);
        onFail?.();
      };

      recognition.start();
    };

    setListening(true);
    try {
      start();
    } catch {
      // start() throws if one is already running; treat it as a miss.
      setListening(false);
      onFail?.();
    }
  }, []);

  return {
    canSpeak: canSpeak(),
    canListen: recognitionCtor() !== null,
    speaking,
    listening,
    say,
    hear,
    hush,
  };
}
