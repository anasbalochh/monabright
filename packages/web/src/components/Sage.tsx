import { useEffect, useRef, useState } from 'react';
import { Orb, type OrbState } from './Orb.js';
import { voiceGate, voiceLevel, voiceMeasured } from '../voice-level.js';

export type { OrbState };

/**
 * Served from public/ under fixed names so index.html can preload the photo:
 * it starts downloading with the page, not after the app has started.
 */
const portrait = '/sage-photo.webp';
/**
 * Short loops made from that photo, muted: one listening, one talking. The
 * talking loop is only the part of its clip where her mouth moves, played
 * forward then back so it joins without a jump; the clip's first and last
 * seconds, mouth closed on the way to and from the photo, are cut out.
 */
const IDLE = '/sage-idle.mp4';
const TALK = '/sage-speak.mp4';

/**
 * Sage's presence on screen: a real-looking woman in a round frame, as if on
 * a video call.
 *
 * It replaced a figure drawn in points of light, at the client's request for
 * a real-looking person. The face is AI-generated and belongs to nobody, and
 * the frame says "AI coach" so she is never taken for a person on staff.
 *
 * Two short video loops made from her photo carry what she is doing: she
 * listens (blinks, breathes, nods) and, while her voice plays, she talks.
 * Her voice is measured as it plays (voice-level.ts): the talking loop runs
 * while there is sound and stops in the gaps between sentences, where the
 * listening loop, mouth closed, shows instead. Where the voice cannot be
 * measured she talks for as long as she is speaking.
 * The listening loop begins and ends on the photo, so it does not jump, and
 * the change from one loop to the other is a short cross-fade. The frame adds the rest:
 *
 *   listening  the ring brightens
 *   thinking   light passes across the frame
 *   speaking   rings rise from the frame
 *
 * The photo sits underneath and shows at once, before the videos arrive, and
 * stays if they cannot play. With prefers-reduced-motion only the photo is
 * shown. If the photo itself cannot load, the flat orb stands in.
 */
export function Sage({ state = 'idle', size = 240 }: { state?: OrbState; size?: number }) {
  const [broken, setBroken] = useState(false);
  const [still] = useState(() => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
  const [ready, setReady] = useState({ idle: false, talk: false });
  const [failed, setFailed] = useState(false);
  const talkRef = useRef<HTMLVideoElement>(null);
  const speaking = state === 'speaking';
  /** Sound is coming out right now (or she is speaking and it cannot be measured). */
  const [voiced, setVoiced] = useState(false);
  const talking = speaking && voiced;

  // While she speaks, follow her voice 25 times a second. A timer, not
  // animation frames: those stop when the tab is not in front, and her
  // voice does not.
  useEffect(() => {
    if (!speaking) {
      setVoiced(false);
      return;
    }
    const gate = voiceGate();
    const tick = () => setVoiced(voiceMeasured() ? gate(voiceLevel(), performance.now()) : true);
    tick();
    const timer = setInterval(tick, 40);
    return () => clearInterval(timer);
  }, [speaking]);

  // The talking loop moves only while there is sound, and carries on from
  // where it stopped.
  useEffect(() => {
    const v = talkRef.current;
    if (!v) return;
    if (talking) v.play().catch(() => {});
    else v.pause();
  }, [talking]);

  if (broken) {
    return (
      <div className="sage-fallback" style={{ width: size, height: size }}>
        <Orb state={state} />
      </div>
    );
  }
  const video = !still && !failed;
  const show = (which: 'idle' | 'talk') =>
    ready[which] && (which === 'talk' ? talking : !(talking && ready.talk)) ? ' on' : '';
  return (
    <div
      className={`sage-portrait ${state}`}
      style={{ width: size, height: size }}
      role="img"
      aria-label={`Sage, your AI business coach, is ${state === 'idle' ? 'ready' : state}`}
    >
      <div className="sage-frame">
        <img src={portrait} alt="" width={size} height={size} draggable={false} onError={() => setBroken(true)} />
        {video && (
          <>
            <video
              className={`sage-loop${show('idle')}`}
              src={IDLE}
              muted
              loop
              autoPlay
              playsInline
              preload="auto"
              aria-hidden="true"
              onPlaying={() => setReady((r) => ({ ...r, idle: true }))}
              onError={() => setFailed(true)}
            />
            <video
              ref={talkRef}
              className={`sage-loop${show('talk')}`}
              src={TALK}
              muted
              loop
              playsInline
              preload="auto"
              aria-hidden="true"
              onCanPlay={() => setReady((r) => ({ ...r, talk: true }))}
              onError={() => setReady((r) => ({ ...r, talk: false }))}
            />
          </>
        )}
      </div>
      <span className={`sage-ai ${size < 150 ? 'small' : ''}`}>{size < 150 ? 'AI' : 'AI coach'}</span>
    </div>
  );
}

/** True below the width where the conversation drops to one column. */
export function useNarrow(breakpoint = 900): boolean {
  const query = `(max-width: ${breakpoint}px)`;
  const [narrow, setNarrow] = useState(() => window.matchMedia?.(query).matches ?? false);
  useEffect(() => {
    const mq = window.matchMedia?.(query);
    if (!mq) return;
    const on = () => setNarrow(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [query]);
  return narrow;
}
