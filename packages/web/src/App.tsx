import { useEffect, useState } from 'react';
import { account, api, needsSignIn, type AddOptions, type Identity, type SessionView } from './api.js';
import { Auth } from './screens/Auth.js';
import { Landing } from './screens/Landing.js';
import { Talk, type VoiceMode } from './screens/Talk.js';
import { Results } from './screens/Results.js';
import { Plan } from './screens/Plan.js';
import { Leads } from './screens/Leads.js';

type Screen = 'landing' | 'talk' | 'results' | 'plan' | 'leads' | 'auth';

const STEPS: { key: Screen; label: string }[] = [
  { key: 'talk', label: 'Talk' },
  { key: 'results', label: 'Summary' },
  { key: 'plan', label: 'Build' },
];

type Resume = { id: string; screen: Screen };
const RESUME_KEY = 'monabright.resume';
function readResume(): Resume | null {
  try {
    const raw = localStorage.getItem(RESUME_KEY);
    return raw ? (JSON.parse(raw) as Resume) : null;
  } catch {
    return null;
  }
}
function writeResume(value: Resume | null) {
  try {
    if (value) localStorage.setItem(RESUME_KEY, JSON.stringify(value));
    else localStorage.removeItem(RESUME_KEY);
  } catch {
    // A private window: reloads start over, as they always did.
  }
}

const ACCOUNT_REASON = 'Log in to open your CRM, or create an account and talk to Sage to build one.';

export function App() {
  const [screen, setScreen] = useState<Screen>('landing');
  const [session, setSession] = useState<SessionView | null>(null);
  const [health, setHealth] = useState<{
    mode: 'live' | 'demo';
    missingEnv: string[];
    vapiWebAvailable?: boolean;
    authAvailable?: boolean;
  } | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(account.current());
  /** What to do once the owner has signed in, and where to go if they back out. */
  const [afterAuth, setAfterAuth] = useState<{
    reason: string;
    then(): void;
    back: Screen;
    mode: 'signup' | 'signin';
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [planErrors, setPlanErrors] = useState<string[]>([]);
  /**
   * How the owner is answering.
   *
   * Vapi when it is configured, because it hears better and can be interrupted;
   * the browser's own voice when it is not, because that costs nothing and is
   * always there. Either way this is a preference, not a commitment — the
   * composer stays on screen in all three modes.
   */
  const [voice, setVoice] = useState<VoiceMode>('off');

  useEffect(() => {
    api.health().then(setHealth).catch(() => setHealth({ mode: 'demo', missingEnv: [] }));
    // /login and /signup are real addresses, so a link to either lands on the form.
    const path = window.location.pathname.replace(/\/+$/, '');
    if (path === '/login' || path === '/signup') {
      askToSignIn(ACCOUNT_REASON, openIfBuilt, 'landing', path === '/login' ? 'signin' : 'signup');
      return;
    }
    /**
     * Back where they were after a reload.
     *
     * The conversation, summary and plan all live on the server; only the
     * page forgot which one it was showing. A reload — or the browser
     * discarding a background tab — used to drop the owner on the landing
     * page mid-build, with no way back. Seen in production.
     */
    const saved = readResume();
    if (!saved) return;
    /**
     * Opening Sage is a new conversation, not the last one on screen.
     *
     * The owner: "when I open Sage, she does not start talking". A reload
     * brought back the last conversation, silent, voice off, waiting on them.
     * She remembers it anyway — memory carries it into the next one — so the
     * landing page, where one tap starts her talking, is the way in. A
     * summary, a plan or the CRM is still brought back: those are work in
     * progress, not a conversation.
     */
    if (saved.screen === 'talk') {
      writeResume(null);
      return;
    }
    api
      .get(saved.id)
      .then((s) => {
        setSession(s);
        setScreen(saved.screen === 'leads' && !s.board ? 'plan' : saved.screen);
      })
      .catch(() => {
        writeResume(null);
        // Expired, but they are signed in and were in their CRM: open it
        // again rather than leaving them on the landing page.
        if (saved.screen === 'leads' && account.current()) void openIfBuilt();
      });
  }, []);

  /**
   * The board, fresh from the database each time it is opened.
   *
   * It was the snapshot taken at build time, so a lead who came in through
   * the public form did not appear until a reload. Found by submitting the
   * form of a newly built CRM.
   */
  useEffect(() => {
    if (screen !== 'leads' || !session || session.mode !== 'live') return;
    let live = true;
    api
      .leads(session.id)
      .then((board) => {
        if (live) setSession((s) => (s ? { ...s, board } : s));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [screen, session?.id]);

  // Remember where they are, so a reload can come back to it.
  useEffect(() => {
    if (session && screen !== 'landing' && screen !== 'auth') writeResume({ id: session.id, screen });
    if (!session) writeResume(null);
  }, [session?.id, screen]);

  async function guard<T>(fn: () => Promise<T>): Promise<T | null> {
    setBusy(true);
    setError(null);
    try {
      return await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return null;
    } finally {
      setBusy(false);
    }
  }

  /**
   * Sage talks to an agent with an account: she reads their profile before
   * her first word and remembers them next time. So a live conversation
   * starts signed in.
   */
  const start = (useVoice: boolean) => {
    if (health?.authAvailable && health.mode === 'live' && !account.current()) {
      askToSignIn(
        'Sage is your coach, and she remembers you. Create an account — or log in — and she will already know your business.',
        () => void begin(useVoice),
        'landing',
        'signup',
      );
      return;
    }
    return begin(useVoice);
  };

  const begin = (useVoice: boolean) =>
    guard(async () => {
      const mode: VoiceMode = useVoice
        ? health?.vapiWebAvailable
          ? 'vapi'
          : 'browser'
        : 'off';
      setVoice(mode);
      // Told now, because the greeting this request produces is spoken aloud.
      const s = await api.start(undefined, mode === 'off' ? 'text' : 'voice');
      setSession(s);
      setScreen('talk');
    });

  /** True when the turn landed. The Talk screen keeps the text until it has. */
  const send = async (message: string): Promise<boolean> =>
    (await guard(async () => {
      setSession(await api.turn(session!.id, message));
      return true;
    })) === true;

  /**
   * Pick up a turn the server ran without us.
   *
   * A Vapi call goes browser -> Vapi -> our custom-LLM endpoint, so the page
   * never sees the request that produced the answer. This is how the transcript
   * and the Diagnosis catch up — once per spoken turn, on a push from the SDK,
   * rather than on a timer. It deliberately does not touch `busy`: the
   * conversation is happening in audio, and greying out the screen mid-sentence
   * would be a lie about what the page is waiting for.
   */
  const refresh = () => {
    const id = session?.id;
    if (!id) return;
    api.get(id).then(setSession).catch(() => {});
  };

  const approve = (diagnosis: unknown) =>
    guard(async () => {
      const result = await api.approveDiagnosis(session!.id, diagnosis);
      if (!result.ok) {
        setProblems(result.problems ?? []);
        return;
      }
      setProblems([]);
      // Approval and planning are one action to the owner: they say yes, and
      // the plan is what they see next.
      const planned = await api.plan(session!.id);
      setPlanErrors(planned.ok ? [] : (planned.errors ?? []));
      setSession(planned as SessionView);
      setScreen('plan');
    });

  function askToSignIn(
    reason: string,
    then: () => void,
    back: Screen,
    mode: 'signup' | 'signin' = 'signup',
  ) {
    setAfterAuth({ reason, then, back, mode });
    setScreen('auth');
    try {
      window.history.replaceState(null, '', mode === 'signin' ? '/login' : '/signup');
    } catch {
      // The address bar is a nicety.
    }
  }

  function leaveAuth(to: Screen) {
    setScreen(to);
    try {
      window.history.replaceState(null, '', '/');
    } catch {
      // As above.
    }
  }

  /**
   * Build, into the owner's account.
   *
   * The CRM is written somewhere they will come back to, so on a deployment
   * with accounts they sign in first. The server refuses a build without one
   * regardless; asking here just means the refusal is a form, not an error.
   */
  const build = () => {
    const go = () =>
      guard(async () => {
        try {
          const result = await api.build(session!.id);
          setSession(result as SessionView);
        } catch (err) {
          if (!needsSignIn(err)) throw err;
          setIdentity(null);
          askToSignIn('Your session ended. Sign in again and the build carries on.', go, 'plan');
        }
      });
    if (health?.authAvailable && !account.current()) {
      askToSignIn(
        'Your CRM is saved to your account, so you can open it again tomorrow. One step, then it builds.',
        go,
        'plan',
      );
      return;
    }
    return go();
  };

  /** The CRM this account already has. */
  const openWorkspace = () =>
    guard(async () => {
      const s = await api.workspace();
      if (!('id' in s)) throw new Error('Nothing is built on this account yet. Talk to Sage to build it.');
      setSession(s);
      setScreen('leads');
    });

  /**
   * After signing in from the header: straight to the CRM when there is one.
   * An account with nothing built yet is not an error — it is somebody who
   * has not talked to Sage yet, and the landing page is where they start.
   */
  const openIfBuilt = async () => {
    try {
      const s = await api.workspace();
      if (!('id' in s)) return setScreen('landing');
      setSession(s);
      setScreen('leads');
    } catch {
      setScreen('landing');
    }
  };

  const signOut = () => {
    account.signOut();
    setIdentity(null);
    restart();
  };

  // The board is session state like everything else, so these just replace it.
  const addLead = (name: string, contact: string, agreed: { sms: boolean; email: boolean }, options?: AddOptions) =>
    guard(async () => {
      const board = await api.addLead(session!.id, name, contact, agreed, options);
      setSession({ ...session!, board });
    });

  const moveLead = (leadId: string, stage: string) =>
    guard(async () => {
      const board = await api.moveLead(session!.id, leadId, stage);
      setSession({ ...session!, board });
    });

  const restart = () => {
    setVoice('off');
    setSession(null);
    setProblems([]);
    setPlanErrors([]);
    setScreen('landing');
  };

  const mode = session?.mode ?? health?.mode ?? 'demo';

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <span className="dot" />
          Monabright
        </span>
        {screen !== 'landing' && screen !== 'auth' && (
          <div className="steps">
            {STEPS.map((s, i) => (
              <span key={s.key} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                {i > 0 && <span className="bar" />}
                <span className={`step ${screen === s.key ? 'on' : ''} ${STEPS.findIndex((x) => x.key === screen) > i ? 'done' : ''}`}>
                  <span className="n">{i + 1}</span>
                  {s.label}
                </span>
              </span>
            ))}
          </div>
        )}
        <span className="spacer" />
        {/*
          The landing page and the conversation show the error beside the
          thing that failed, which is where a person is looking. Showing it
          here as well put the same sentence on the screen twice.
        */}
        {error && screen !== 'landing' && screen !== 'talk' && <span className="err">{error}</span>}
        {health?.authAvailable && screen !== 'auth' && (
          <span className="who">
            {identity ? (
              <>
                <span>{identity.email}</span>
                <button className="linkish" onClick={signOut}>
                  Sign out
                </button>
              </>
            ) : (
              <>
                <button
                  className="btn plain small"
                  onClick={() => askToSignIn(ACCOUNT_REASON, openIfBuilt, screen, 'signin')}
                >
                  Log in
                </button>
                <button
                  className="btn small"
                  onClick={() => askToSignIn(ACCOUNT_REASON, openIfBuilt, screen, 'signup')}
                >
                  Sign up
                </button>
              </>
            )}
          </span>
        )}
        <span className={`tag ${mode}`}>{mode === 'live' ? 'Live' : 'Demo'}</span>
      </header>

      {screen === 'auth' && afterAuth && (
        <Auth
          key={afterAuth.mode}
          reason={afterAuth.reason}
          initialMode={afterAuth.mode}
          onDone={(who) => {
            setIdentity(who);
            leaveAuth(afterAuth.back);
            afterAuth.then();
          }}
          onCancel={() => leaveAuth(afterAuth.back)}
        />
      )}

      {screen === 'landing' && (
        <Landing
          mode={mode}
          missingEnv={health?.missingEnv ?? []}
          starting={busy}
          error={error}
          onStart={start}
          onOpen={identity ? openWorkspace : undefined}
        />
      )}

      {screen === 'talk' && session && (
        <Talk
          session={session}
          busy={busy}
          voice={voice}
          error={error}
          onSend={send}
          onReview={() => setScreen('results')}
          onVoiceChange={setVoice}
          onRefresh={refresh}
        />
      )}

      {screen === 'results' && session && (
        <Results
          session={session}
          busy={busy}
          problems={problems}
          onBack={() => setScreen('talk')}
          onApprove={approve}
        />
      )}

      {screen === 'plan' && session && (
        <Plan
          session={session}
          busy={busy}
          errors={planErrors}
          onBack={() => setScreen('results')}
          onBuild={build}
          onRestart={restart}
          onLeads={() => setScreen('leads')}
        />
      )}

      {/*
        In a scrolling page like every other screen. The shell does not scroll
        — each screen brings its own — and the board did not, so anything
        below the first row of stages could not be reached. Found by the owner.
      */}
      {screen === 'leads' && session?.board && (
        <div className="page crm-page">
        <Leads
          board={session.board}
          busy={busy}
          owner={ownerName(session)}
          formUrl={session.formUrl}
          // Live only: the schedule is read from the database, and demo mode
          // has none. Undefined here hides the tab rather than showing one
          // that would explain itself with an error.
          sessionId={session.mode === 'live' ? session.id : undefined}
          onAdd={addLead}
          onMove={moveLead}
          // Straight into a conversation with Sage, talking — not a landing
          // page to click through first.
          onBack={() => {
            restart();
            start(true);
          }}
        />
        </div>
      )}
    </div>
  );
}

/**
 * The name on the build, until the profile's own name arrives — the CRM
 * greets them by the name they asked Sage to use.
 */
function ownerName(session: SessionView): string | undefined {
  const b = (session.approved?.business ?? session.draft?.business ?? {}) as Record<string, unknown>;
  return typeof b.contactName === 'string' && b.contactName.trim() ? b.contactName.trim() : undefined;
}
