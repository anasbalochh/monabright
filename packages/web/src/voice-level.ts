/**
 * How loud Sage's voice is right now, so her mouth moves only while there is
 * sound.
 *
 * Her natural voice plays through an <audio> element. Each one is routed
 * through a Web Audio analyser on its way to the speakers, and the face reads
 * the level from it every frame: talking while there is sound, mouth closed
 * in the gaps between sentences.
 *
 * An AudioContext may only run after the person has touched the page. Until
 * it is running nothing is routed (a suspended context would silence the
 * audio), and the face falls back to talking for as long as she speaks. The
 * browser's own voice (speechSynthesis) cannot be measured, so it falls back
 * the same way.
 */

let ctx: AudioContext | null = null;
let analyser: AnalyserNode | null = null;
let buffer: Float32Array<ArrayBuffer> | null = null;
/** Audio elements routed through the analyser and still playing. */
let live = 0;

function context(): AudioContext | null {
  if (ctx) return ctx;
  const Ctor =
    typeof window === 'undefined'
      ? undefined
      : (window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext);
  if (!Ctor) return null;
  try {
    ctx = new Ctor();
    analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0;
    analyser.connect(ctx.destination);
    buffer = new Float32Array(analyser.fftSize);
  } catch {
    ctx = null;
    analyser = null;
  }
  return ctx;
}

/** The first touch or key press starts the context, as browsers require. */
function wake() {
  const c = context();
  if (c && c.state !== 'running') void c.resume().catch(() => {});
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerdown', wake, { capture: true, passive: true });
  window.addEventListener('keydown', wake, { capture: true });
}

/**
 * Routes one piece of her voice through the analyser. Does nothing when the
 * context is not running yet; the audio then plays straight out as before.
 */
export function trackVoice(audio: HTMLAudioElement): void {
  const c = context();
  if (!c || !analyser || c.state !== 'running') return;
  let source: MediaElementAudioSourceNode;
  try {
    source = c.createMediaElementSource(audio);
  } catch {
    return; // already routed, or not allowed: it plays as before
  }
  source.connect(analyser);
  live += 1;
  let done = false;
  const end = () => {
    if (done) return;
    done = true;
    live -= 1;
    // Disconnected once it has finished, so finished pieces do not pile up.
    setTimeout(() => source.disconnect(), 200);
  };
  audio.addEventListener('ended', end);
  audio.addEventListener('error', end);
  audio.addEventListener('pause', end);
}

/** True while a measured piece of her voice is playing. */
export function voiceMeasured(): boolean {
  return live > 0 && ctx?.state === 'running';
}

/** The loudness of her voice this instant (RMS, 0 to about 0.5). */
export function voiceLevel(): number {
  if (!analyser || !buffer || !voiceMeasured()) return 0;
  analyser.getFloatTimeDomainData(buffer);
  let sum = 0;
  for (let i = 0; i < buffer.length; i++) sum += buffer[i]! * buffer[i]!;
  return Math.sqrt(sum / buffer.length);
}

export { voiceGate } from './voice-gate.js';
