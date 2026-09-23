import { useCallback, useEffect, useRef, useState } from 'react';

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
 * Sage's questions are written to be read on screen, so a few things have to
 * come out before they are spoken: markdown emphasis reads as noise, and the
 * blank line between paragraphs becomes a pause rather than a swallowed break.
 */
function forSpeech(text: string): string {
  return text
    .replace(/[*_`#]/g, '')
    .replace(/\n{2,}/g, '. ')
    .replace(/\n/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** A settled, natural English voice if the machine has one. */
function pickVoice(): SpeechSynthesisVoice | null {
  const all = window.speechSynthesis.getVoices().filter((v) => v.lang.startsWith('en'));
  if (!all.length) return null;
  const preferred = ['Samantha', 'Google UK English Female', 'Microsoft Aria', 'Microsoft Jenny', 'Google US English'];
  for (const name of preferred) {
    const hit = all.find((v) => v.name.includes(name));
    if (hit) return hit;
  }
  return all.find((v) => v.lang === 'en-US') ?? all[0]!;
}

export interface Speech {
  canSpeak: boolean;
  canListen: boolean;
  speaking: boolean;
  listening: boolean;
  /** Speak, then call onDone. Calls onDone even when speech is unavailable. */
  say(text: string, onDone?: () => void): void;
  /** Listen for one answer. */
  hear(onResult: (transcript: string) => void, onFail?: () => void): void;
  /** Stop everything, now. */
  hush(): void;
}

export function useSpeech(): Speech {
  const [speaking, setSpeaking] = useState(false);
  const [listening, setListening] = useState(false);
  const recogRef = useRef<Recognition | null>(null);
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
    recogRef.current?.abort();
  }, []);

  const hush = useCallback(() => {
    if (canSpeak()) window.speechSynthesis.cancel();
    recogRef.current?.abort();
    recogRef.current = null;
    setSpeaking(false);
    setListening(false);
  }, []);

  const say = useCallback((text: string, onDone?: () => void) => {
    if (!canSpeak() || !text.trim()) { onDone?.(); return; }
    window.speechSynthesis.cancel();

    const utterance = new SpeechSynthesisUtterance(forSpeech(text));
    if (voiceRef.current) utterance.voice = voiceRef.current;
    utterance.rate = 1.02;
    utterance.pitch = 1;

    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      setSpeaking(false);
      onDone?.();
    };
    utterance.onend = done;
    // A speech error must not strand the conversation with no way forward.
    utterance.onerror = done;

    setSpeaking(true);
    window.speechSynthesis.speak(utterance);
  }, []);

  const hear = useCallback((onResult: (t: string) => void, onFail?: () => void) => {
    const Ctor = recognitionCtor();
    if (!Ctor) { onFail?.(); return; }

    recogRef.current?.abort();
    const recognition = new Ctor();
    recogRef.current = recognition;
    recognition.lang = 'en-US';
    recognition.continuous = false;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    let heard = '';
    recognition.onresult = (e: any) => {
      heard = String(e.results?.[0]?.[0]?.transcript ?? '').trim();
    };
    recognition.onerror = () => { heard = ''; };
    recognition.onend = () => {
      setListening(false);
      recogRef.current = null;
      if (heard) onResult(heard);
      else onFail?.();
    };

    setListening(true);
    try {
      recognition.start();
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
