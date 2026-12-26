import { Sage } from '../components/Sage.js';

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
        {/* First, and it stays in sight: below the buttons it was under the fold. */}
        {error && (
          <p className="formerror top" role="alert">
            {error}
          </p>
        )}
        <button
          className="orbcall"
          onClick={() => onStart(true)}
          disabled={starting}
          aria-label="Talk to Sage"
        >
          <Sage state={starting ? 'thinking' : 'idle'} size={300} />
          <span className="orbcta">{starting ? 'Connecting…' : 'Talk to Sage'}</span>
        </button>

        <h1>Your business coach, whenever you need one.</h1>
        <p className="lede">
          Sage is your business coach, here to guide you through your challenges. Talk through
          whatever is in your way. When the fix is something that should run on its own, she
          shows you exactly what will be built, and builds it once you say yes.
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

        <ol className="how">
          <li>
            <span className="how-n">1</span>
            <strong>Talk</strong>
            <span>Tell Sage what is on your mind, in your own words.</span>
          </li>
          <li>
            <span className="how-n">2</span>
            <strong>Review</strong>
            <span>When a workflow is the fix, read exactly what will be built.</span>
          </li>
          <li>
            <span className="how-n">3</span>
            <strong>Built</strong>
            <span>Your pipeline, lead form and follow-up, live in minutes.</span>
          </li>
        </ol>

        {/* Nothing about the plumbing on the page an agent sees; the demo note
            is only ever shown on a deployment without its keys. */}
        {mode === 'demo' && (
          <p className="note">
            {`Demo. ${missingEnv.join(', ')} are not set, so the conversation itself is a scripted interview.`}
          </p>
        )}
      </div>
    </div>
  );
}
