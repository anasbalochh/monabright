import { useEffect, useRef, useState } from 'react';
import { api, type AgentProfile, type SessionView } from '../api.js';
import { ProfileForm } from '../components/ProfileForm.js';
import { ConfidenceDot, type Confidence } from '../components/Field.js';
import { Sage, useNarrow, type OrbState } from '../components/Sage.js';
import { useSpeech } from '../speech.js';
import { useVapi } from '../vapi.js';

/**
 * The conversation.
 *
 * One column, one question at a time. The Diagnosis used to sit in a panel
 * down the right-hand side, filling in as you talked — which was informative
 * and made the whole thing read as a form with a chat attached to it. It is
 * still here, one tap away, but the conversation is the screen now.
 *
 * Three ways to answer, and the screen is the same conversation in all three:
 *
 *   - `off`     — typing. Always available, and always the fallback.
 *   - `browser` — the machine's own speechSynthesis and SpeechRecognition.
 *                 Free, no keys, no account. Chrome and Edge only for hearing.
 *   - `vapi`    — a real call in the page: Deepgram hears, ElevenLabs speaks,
 *                 and barge-in works. Costs by the minute, so the meter is on
 *                 screen rather than on a dashboard somebody checks later.
 *
 * The server's transcript is what gets rendered in every mode. Vapi's own
 * transcript events are used only for the line the caller is still saying —
 * which means there is exactly one record of the conversation, and it is the
 * one the Coach actually read.
 */

export type VoiceMode = 'off' | 'browser' | 'vapi';

const WATCHED: { path: string; label: string }[] = [
  { path: 'practice.productsSold', label: 'Products' },
  { path: 'practice.teamSize', label: 'Team size' },
  { path: 'leadFlow.sources', label: 'Lead sources' },
  { path: 'leadFlow.monthlyVolume', label: 'Leads a month' },
  { path: 'leadFlow.whatHappensAfterNoAnswer', label: 'After no answer' },
  { path: 'operations.currentTools', label: 'Uses today' },
  { path: 'operations.channels', label: 'Follow up by' },
  { path: 'goals.twelveMonths', label: 'Twelve month goal' },
  { path: 'practice.ceStatus', label: 'CE status' },
];

const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

export function Talk({
  session,
  busy,
  voice,
  error,
  onSend,
  onReview,
  onVoiceChange,
  onRefresh,
}: {
  session: SessionView;
  busy: boolean;
  voice: VoiceMode;
  /** Why the last thing sent did not get an answer. Shown where they are looking. */
  error?: string | null;
  /** Resolves true when the turn landed, so the box is only cleared then. */
  onSend(message: string): Promise<boolean> | void;
  onReview(): void;
  onVoiceChange(mode: VoiceMode): void;
  /** Pull the server's transcript and Diagnosis after a spoken turn lands. */
  onRefresh(): void;
}) {
  const [text, setText] = useState('');
  /** What they just sent, shown in the thread while Sage answers. */
  const [sent, setSent] = useState<string | null>(null);
  const [missed, setMissed] = useState(false);
  const [showCaptured, setShowCaptured] = useState(false);
  /** The sign-up profile Sage reads before her first word. */
  const [profile, setProfile] = useState<AgentProfile | null>(null);
  const [editing, setEditing] = useState(false);
  useEffect(() => {
    // Asked of the server rather than gated on the stored identity: a login
    // saved before identities were stored has a token and no identity, and
    // the panel showed nothing for a signed-in agent. Not signed in is a 401,
    // which is simply no profile.
    api.profile().then((r) => setProfile(r.profile)).catch(() => {});
    // Read again after each of Sage's turns: she fills blanks in the profile
    // (on WFG, licensed states) as the conversation tells her them.
  }, [session.history.length]);
  const endRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const speech = useSpeech();
  const call = useVapi(session.id, onRefresh);

  // How much of the transcript has already been read aloud. A ref, not state,
  // so re-rendering never makes Sage repeat herself.
  const spokenTo = useRef(0);

  // Vapi's own turn-taking replaces this one entirely: the call is placed once
  // when the mode is chosen, and Vapi decides when to listen from then on.
  useEffect(() => {
    if (voice === 'vapi' && call.phase === 'idle') void call.start();
    if (voice !== 'vapi' && (call.phase === 'live' || call.phase === 'connecting')) call.stop();
  }, [voice, call.phase]);

  // The call went wrong, or ran out its limit. Typing is always still there.
  useEffect(() => {
    if (voice === 'vapi' && call.phase === 'failed') onVoiceChange('off');
  }, [voice, call.phase]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [session.history.length, busy, call.partial]);

  // The keyboard should be ready the moment she stops asking.
  useEffect(() => {
    if (voice === 'off' && !busy) inputRef.current?.focus();
  }, [session.history.length, busy, voice]);

  // Speak each new question, then listen for the answer. Browser mode only.
  useEffect(() => {
    if (voice !== 'browser' || busy) return;
    const last = session.history.length - 1;
    if (last < 0 || spokenTo.current > last) return;

    const turn = session.history[last]!;
    spokenTo.current = last + 1;
    if (turn.role !== 'assistant') return;

    setMissed(false);
    speech.say(turn.content, () => {
      speech.hear(
        (heard) => onSend(heard),
        // Nothing usable came back — no mic, no permission, or silence.
        () => setMissed(true),
      );
    });
  }, [session.history.length, busy, voice]);

  /**
   * Their message goes into the thread the moment they send it.
   *
   * It used to wait in the box until Sage had answered, so the owner watched
   * Sage "typing" under a message that looked unsent. Now it moves to the
   * thread straight away; if the turn fails, it comes back to the box so
   * nothing they typed is lost.
   */
  async function send() {
    const message = text.trim();
    if (!message || busy) return;
    setMissed(false);
    setSent(message);
    setText('');
    const landed = await onSend(message);
    setSent(null);
    if (landed === false) setText(message);
  }

  function listenAgain() {
    setMissed(false);
    speech.hear((heard) => onSend(heard), () => setMissed(true));
  }

  const confidence = (session.draft.confidence ?? {}) as Record<string, Confidence>;
  const known = WATCHED.filter((f) => value(session.draft, f.path) !== null).length;

  const status = speech.speaking
    ? 'Sage is speaking…'
    : speech.listening
      ? 'Listening — just answer out loud'
      : missed
        ? "Didn't catch that. Tap the mic, or type below."
        : 'Tap the mic to answer';

  /**
   * The caller's line, before the server has it.
   *
   * Rendered separately from the transcript rather than merged into it: the
   * server's history is the record, and a line only joins it once the Coach has
   * actually read it. Until then this is what the caller sees themselves say.
   */
  const lastHeard = [...session.history].reverse().find((t) => t.role === 'user')?.content ?? '';
  const settled = call.transcript.filter((l) => l.role === 'user').at(-1)?.content ?? '';
  const pending = call.partial || (settled && settled !== lastHeard ? settled : '');

  const nearLimit = call.maxSeconds > 0 && call.seconds > call.maxSeconds - 60;
  const narrow = useNarrow();

  /**
   * What Sage is doing, as the 3D form shows it. A turn running beats
   * everything; then her voice; then the owner's — typing counts as talking.
   */
  const orbState: OrbState = busy
    ? 'thinking'
    : speech.speaking || (voice === 'vapi' && call.speaking)
      ? 'speaking'
      : speech.listening || (voice === 'vapi' && call.phase === 'live') || text.trim()
        ? 'listening'
        : 'idle';
  const presence: Record<OrbState, string> = {
    idle: 'Your turn',
    listening: voice === 'off' ? 'Reading along…' : 'Listening',
    thinking: 'Thinking about what you said…',
    speaking: 'Speaking',
  };
  /** The question on the table: the newest thing Sage said. Everything before it steps back. */
  const latestSage = session.history.map((t) => t.role).lastIndexOf('assistant');

  return (
    <div className="talk">
      <aside className="presence">
        <Sage state={orbState} size={narrow ? 84 : 220} />
        <div className="presence-text">
          <div className="presence-name">Sage</div>
          <div className={`presence-status ${orbState}`} aria-live="polite">
            <span className="pulse-dot" />
            {presence[orbState]}
          </div>
        </div>
        {!narrow && (
          <div className="known">
            <div className="known-head">
              <span>What Sage knows about you</span>
              {profile && (
                <button className="linkish" onClick={() => setEditing((v) => !v)}>
                  {editing ? 'Close' : 'Edit'}
                </button>
              )}
            </div>
            {editing && profile ? (
              <ProfileForm
                initial={profile}
                submitLabel="Save"
                onSaved={(p) => {
                  setProfile(p);
                  setEditing(false);
                }}
              />
            ) : (
              <ul className="topics">
                {profileLines(profile).map(([label, v]) => (
                  <li key={label} className="got">
                    <span className="tick" aria-hidden="true" />
                    <span className="topic-label">{label}</span>
                    <span className="topic-value">{v}</span>
                  </li>
                ))}
                {WATCHED.map((f) => {
                  const v = value(session.draft, f.path);
                  if (v === null) return null;
                  return (
                    <li key={f.path} className="got">
                      <span className="tick" aria-hidden="true" />
                      <span className="topic-label">{f.label}</span>
                      <span className="topic-value">{v}</span>
                    </li>
                  );
                })}
                {profileLines(profile).length === 0 && known === 0 && (
                  <li className="empty-known">
                    Nothing yet. Whatever you tell Sage, she keeps — you never have to say it twice.{profile ? " Or fill in your profile with Edit." : ""}
                  </li>
                )}
              </ul>
            )}
          </div>
        )}
      </aside>

    <div className="chat">
      <div className="thread">
        {session.history.map((turn, i) => (
          <div key={i} className={`say ${turn.role} ${i === latestSage ? 'latest' : ''}`}>
            {i === latestSage && !busy && (
              <span className="say-who">Sage</span>
            )}
            {emphasised(turn.content)}
          </div>
        ))}
        {voice === 'vapi' && pending && <div className="say user pending">{pending}</div>}
        {busy && sent && <div className="say user">{sent}</div>}
        {busy && (
          <div className="say assistant thinking" aria-label="Sage is thinking">
            <i />
            <i />
            <i />
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="ask">
        {voice === 'vapi' && (
          <div className={`callbar ${call.phase} ${call.speaking ? 'speaking' : ''}`}>
            <span className="levels" aria-hidden="true">
              {[0, 1, 2, 3, 4].map((i) => (
                <span key={i} className={`lvl ${i <= call.level ? 'on' : ''}`} />
              ))}
            </span>

            <span className="callstatus">
              {call.phase === 'connecting'
                ? 'Connecting…'
                : call.phase === 'live'
                  ? call.speaking
                    ? 'Sage is speaking — interrupt any time'
                    : call.muted
                      ? 'Microphone off'
                      : 'Listening'
                  : 'Call ended'}
            </span>

            {/* The credit meter, on screen while it runs rather than on an
                invoice afterwards. */}
            <span className={`meter ${nearLimit ? 'warn' : ''}`} title="This call, so far">
              {clock(call.seconds)} · ${call.costUsd.toFixed(3)}
              {nearLimit && <em> · ends at {clock(call.maxSeconds)}</em>}
            </span>

            {/* Vapi ends a call on its own at the duration limit, or when the
                owner says goodbye. Offer the way back rather than making them
                restart the conversation. */}
            {call.phase === 'ended' ? (
              <button className="linkish" onClick={() => void call.start()}>
                Call again
              </button>
            ) : (
              <button className="linkish" onClick={call.toggleMute} disabled={call.phase !== 'live'}>
                {call.muted ? 'Unmute' : 'Mute'}
              </button>
            )}
            <button className="linkish" onClick={() => onVoiceChange('off')}>
              {call.phase === 'ended' ? 'Back to typing' : 'End call'}
            </button>
          </div>
        )}

        {voice === 'browser' && (
          <div
            className={`voicebar ${speech.listening ? 'listening' : ''} ${speech.speaking ? 'speaking' : ''}`}
          >
            <button
              className="mic"
              onClick={speech.listening ? speech.hush : listenAgain}
              disabled={busy || speech.speaking || !speech.canListen}
              aria-label={speech.listening ? 'Stop listening' : 'Answer out loud'}
            >
              <span className="micglyph" />
            </button>
            <span className="voicestatus">
              {speech.canListen
                ? status
                : 'This browser cannot listen — Chrome or Edge can. Sage will still read aloud; type your answers.'}
            </span>
            <button className="linkish" onClick={() => { speech.hush(); onVoiceChange('off'); }}>
              Switch to typing
            </button>
          </div>
        )}

        {call.error && <p className="err">{call.error}</p>}

        {/*
          Right above the box they typed into, because that is where they are
          looking. It used to go in the header, which on this screen is the
          one place nobody is looking while they wait for a reply.
        */}
        {error && (
          <p className="err" role="alert">
            {error} {text.trim() ? 'What you wrote is still in the box.' : ''}
          </p>
        )}

        <div className="composer">
          <textarea
            ref={inputRef}
            rows={1}
            value={text}
            placeholder={voice === 'off' ? 'Type your answer, then press Enter' : 'Or type your answer'}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                send();
              }
            }}
          />
          <button className="btn" onClick={send} disabled={busy || !text.trim()}>
            Send
          </button>
        </div>

        <div className="underbar">
          {narrow && (
            <button className="linkish" onClick={() => setShowCaptured((v) => !v)}>
              {showCaptured ? 'Hide' : 'What Sage knows'}
            </button>
          )}

          {voice === 'off' && speech.canSpeak && (
            <button
              className="linkish"
              onClick={() => {
                // Read the question already on screen rather than waiting for
                // the next one, or turning voice on looks like it did nothing.
                spokenTo.current = Math.max(0, session.history.length - 1);
                onVoiceChange('browser');
              }}
            >
              Let Sage speak
            </button>
          )}

          <span className="spacer" />

          {/* Only once Sage has handed a workflow off. There is no interview
              to skip to the end of: a conversation may end with an answer and
              nothing to build. */}
          {session.complete && (
            <button
              className="btn small"
              onClick={() => {
                if (voice === 'vapi') onVoiceChange('off');
                onReview();
              }}
            >
              Review my summary
            </button>
          )}
        </div>

        {narrow && showCaptured && (
          <div className="captured">
            <p className="hint">
              A gold dot means she inferred it rather than heard it, and you get asked about it
              before anything is built.
            </p>
            <div className="kv">
              {WATCHED.map((f) => {
                const v = value(session.draft, f.path);
                return (
                  <div className="row" key={f.path}>
                    <span className="k">
                      <ConfidenceDot level={confidence[f.path]} />
                      {f.label}
                    </span>
                    <span className={`v ${v === null ? 'empty' : ''}`}>
                      {v === null ? 'not yet' : v}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    </div>
    </div>
  );
}

function value(draft: Record<string, any>, path: string): string | null {
  const raw = path.split('.').reduce<any>((o, k) => (o == null ? o : o[k]), draft);
  if (raw === undefined || raw === null || raw === '') return null;
  if (Array.isArray(raw)) return raw.length ? raw.join(', ') : null;
  if (typeof raw === 'string') return raw.replace(/_/g, ' ');
  return String(raw);
}

/** The profile, as the lines Sage reads. Only what was answered. */
function profileLines(p: AgentProfile | null): [string, string][] {
  if (!p) return [];
  const out: [string, string][] = [];
  if (p.preferredName) out.push(['Called', p.preferredName]);
  if (p.isWfg != null) out.push(['Agency', p.isWfg ? 'WFG' : p.agency || 'Not WFG']);
  if (p.contractLevel) out.push(['Contract level', p.contractLevel]);
  if (p.statesLicensed.length) out.push(['Licensed in', p.statesLicensed.join(', ')]);
  if (p.lifeLicensed != null) out.push(['Life licensed', p.lifeLicensed ? 'Yes' : 'Not yet']);
  if (p.buildingTeam != null) out.push(['Team', p.buildingTeam ? (p.teamSize ? `${p.teamSize} people` : 'Building one') : 'Solo']);
  if (p.workflowDisplayName) out.push(['Workflows sign as', p.workflowDisplayName]);
  return out;
}

/**
 * **Bold** in a reply, as bold. The summary Sage reads back names the
 * headline and the button in bold, and the asterisks were showing.
 */
function emphasised(text: string): React.ReactNode {
  const parts = text.split('**');
  if (parts.length < 3) return text;
  return parts.map((part, i) => (i % 2 === 1 ? <strong key={i}>{part}</strong> : part));
}
