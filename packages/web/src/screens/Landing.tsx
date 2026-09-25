import { Orb } from '../components/Orb.js';

/**
 * The way in.
 *
 * One face, one button. The prototype had the right instinct here: a person to
 * talk to reads as a conversation, where a chat box reads as a form. The
 * difference is that the face is part of the orb rather than an image pinned
 * on top of a third-party widget by a requestAnimationFrame loop — so it
 * scales, survives a resize, and needs nothing from anyone else's script.
 *
 * Typing stays available, as a quieter second option. Speech recognition
 * mishears, and the fallback should not be starting over.
 */
export function Landing({
  mode,
  missingEnv,
  starting,
  error,
  onStart,
  onOpen,
}: {
  mode: 'live' | 'demo';
  missingEnv: string[];
  starting: boolean;
  error: string | null;
  onStart(voice: boolean): void;
  /** Present when signed in: straight back to the CRM already built. */
  onOpen?(): void;
}) {
  return (
    <div className="hero">
      <div className="hero-inner">
        <button
          className="orbcall"
          onClick={() => onStart(true)}
          disabled={starting}
          aria-label="Talk to Sage"
        >
          <Orb state={starting ? 'thinking' : 'idle'} />
          <span className="orbcta">{starting ? 'Connecting…' : 'Talk to Sage'}</span>
        </button>

        <h1>One conversation. A working CRM.</h1>
        <p className="lede">
          Sage asks about your practice the way a good consultant would, writes up what she
          found, shows you exactly what she intends to build, and then builds it. You never
          open a settings screen.
        </p>

        <div className="actions" style={{ justifyContent: 'center' }}>
          <button className="btn plain" onClick={() => onStart(false)} disabled={starting}>
            Type instead
          </button>
          {onOpen && (
            <button className="btn" onClick={onOpen} disabled={starting}>
              Open my CRM
            </button>
          )}
        </div>

        {error && <p className="err">{error}</p>}

        <p className="note">
          {mode === 'live'
            ? 'Live. The Coach is the real one, and every model call is recorded as an agent_runs row with its messages, tokens and cost.'
            : `Demo. ${missingEnv.join(', ')} are not set, so the conversation itself is a scripted interview. Everything after it is production code: the same Diagnosis schema, the same build catalog, the same sending limits.`}
        </p>
      </div>
    </div>
  );
}
