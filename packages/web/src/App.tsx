import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import {
  account,
  api,
  needsSignIn,
  type AccountTerms,
  type AddOptions,
  type Board,
  type Identity,
  type SessionView,
} from './api.js';
import { Auth } from './screens/Auth.js';
import { Landing } from './screens/Landing.js';
import { Talk, type VoiceMode } from './screens/Talk.js';

/**
 * The screens after the conversation, loaded on their own so the landing page
 * and the login form arrive with less to download. They are fetched as soon
 * as the browser is idle, so by the time someone signs in they are there.
 */
const loadResults = () => import('./screens/Results.js');
const loadPlan = () => import('./screens/Plan.js');
const loadLeads = () => import('./screens/Leads.js');
const loadAdmin = () => import('./screens/Admin.js');
const Results = lazy(() => loadResults().then((m) => ({ default: m.Results })));
const Plan = lazy(() => loadPlan().then((m) => ({ default: m.Plan })));
const Leads = lazy(() => loadLeads().then((m) => ({ default: m.Leads })));
const Admin = lazy(() => loadAdmin().then((m) => ({ default: m.Admin })));
function warmScreens() {
  const go = () => void Promise.all([loadLeads(), loadResults(), loadPlan()]).catch(() => {});
  if ('requestIdleCallback' in window) window.requestIdleCallback(go, { timeout: 2500 });
  else setTimeout(go, 1200);
}

type Screen = 'landing' | 'talk' | 'results' | 'plan' | 'leads' | 'auth' | 'admin';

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

/** Out of a screen that keeps breaking: forgets the place, keeps the login. */
export function leaveForStart() {
  writeResume(null);
  window.location.assign('/');
}

const ACCOUNT_REASON = 'Log in to open your CRM, or create an account and talk to Sage to build one.';

/**
 * The token in a password-reset link, read once as the page loads: the
 * address is cleaned straight after, and an effect that runs twice must
 * still find it.
 */
const RESET_TOKEN_AT_LOAD =
  typeof window === 'undefined' ? '' : (new URLSearchParams(window.location.search).get('token') ?? '');

export function App() {
  const [screen, setScreen] = useState<Screen>('landing');
  const [session, setSession] = useState<SessionView | null>(null);
  const [health, setHealth] = useState<{
    mode: 'live' | 'demo';
    missingEnv: string[];
    vapiWebAvailable?: boolean;
    authAvailable?: boolean;
    ttsAvailable?: boolean;
    terms?: AccountTerms;
  } | null>(null);
  const [identity, setIdentity] = useState<Identity | null>(account.current());
  useEffect(() => account.onEnded(() => setIdentity(null)), []);
  /** What to do once the owner has signed in, and where to go if they back out. */
  const [afterAuth, setAfterAuth] = useState<{
    reason: string;
    then(): void;
    back: Screen;
    mode: 'signup' | 'signin';
    /** From a password-reset email's link: the form opens on a new password. */
    resetToken?: string;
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
    warmScreens();
    api
      .health()
      .then((h) => {
        setHealth(h);
        // Her voice is ready before she speaks: server awake, ElevenLabs connected.
        if (h.ttsAvailable) void api.warm();
      })
      .catch(() => setHealth({ mode: 'demo', missingEnv: [] }));
    // /login and /signup are real addresses, so a link to either lands on the form.
    const path = window.location.pathname.replace(/\/+$/, '');
    if (path === '/login' || path === '/signup') {
      askToSignIn(ACCOUNT_REASON, openIfBuilt, 'landing', path === '/login' ? 'signin' : 'signup');
      return;
    }
    // The link in a password-reset email. Its token stays in the address
    // only until the form has it.
    if (path === '/reset') {
      const resetToken = RESET_TOKEN_AT_LOAD;
      setAfterAuth({ reason: ACCOUNT_REASON, then: openIfBuilt, back: 'landing', mode: 'signin', resetToken });
      setScreen('auth');
      try {
        window.history.replaceState(null, '', '/reset');
      } catch {
        // The address bar is a nicety.
      }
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
      .catch((err) => {
        // Only out of reach, not gone: said, and the next reload tries again.
        const status = (err as { status?: number }).status;
        if (status !== 404 && status !== 401) {
          writeResume(saved);
          setError((err as Error).message);
          return;
        }
        writeResume(null);
        // Expired, but they are signed in and were in their CRM: open it
        // again rather than leaving them on the landing page.
        if (saved.screen === 'leads' && account.current()) void openIfBuilt();
      });
  }, []);

  /** The id of a session whose board was just read with the workspace. */
  const freshBoard = useRef<string | null>(null);

  /**
   * The board, fresh from the database each time it is opened.
   *
   * It was the snapshot taken at build time, so a lead who came in through
   * the public form did not appear until a reload. Found by submitting the
   * form of a newly built CRM.
   */
  useEffect(() => {
    if (screen !== 'leads' || !session || session.mode !== 'live') return;
    // The workspace call that opened this screen read the board a moment ago;
    // reading it again straight away only made the first view of the CRM wait.
    if (freshBoard.current === session.id) {
      freshBoard.current = null;
      return;
    }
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
    if (session && screen !== 'landing' && screen !== 'auth' && screen !== 'admin') writeResume({ id: session.id, screen });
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
  const build = (startOlder: boolean) => {
    const go = () =>
      guard(async () => {
        try {
          const result = await api.build(session!.id, startOlder);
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
      freshBoard.current = s.id;
      setSession(s);
      setScreen('leads');
    });

  /**
   * After signing in from the header: straight to the CRM when there is one.
   * An account with nothing built yet is not an error — it is somebody who
   * has not talked to Sage yet, and the landing page is where they start.
   * One that could not be opened is, and says so: the bare landing page told
   * an agent with a CRM that they had none.
   */
  const openIfBuilt = async () => {
    try {
      const s = await api.workspace();
      if (!('id' in s)) return setScreen('landing');
      freshBoard.current = s.id;
      setSession(s);
      setScreen('leads');
    } catch (err) {
      if (needsSignIn(err)) {
        setIdentity(null);
        askToSignIn('Your session ended. Log in again to open your CRM.', openIfBuilt, 'landing', 'signin');
        return;
      }
      setScreen('landing');
      setError((err as Error).message);
    }
  };

  const signOut = () => {
    account.signOut();
    setIdentity(null);
    restart();
  };

  // The board is session state like everything else, so these just replace it.
  // Both throw what went wrong: the form they came from is what has to say it.
  const onBoard = async (ask: Promise<Board>): Promise<Board> => {
    setBusy(true);
    try {
      const board = await ask;
      setSession((s) => (s ? { ...s, board } : s));
      return board;
    } finally {
      setBusy(false);
    }
  };
  const addLead = (name: string, contact: string, agreed: { sms: boolean; email: boolean }, options?: AddOptions) =>
    onBoard(api.addLead(session!.id, name, contact, agreed, options));
  const moveLead = (leadId: string, stage: string) => onBoard(api.moveLead(session!.id, leadId, stage));

  const restart = () => {
    setVoice('off');
    setSession(null);
    setProblems([]);
    setPlanErrors([]);
    setScreen('landing');
  };

  const mode = session?.mode ?? health?.mode ?? 'demo';
  // Unknown until the server answers. A cold first load showed "Demo" and the
  // demo note on the live site until /api/health came back.
  const modeKnown = Boolean(session || health);

  return (
    <div className="shell">
      <header className="topbar">
        <span className="brand">
          <span className="dot" />
          Monabright
        </span>
        {screen !== 'landing' && screen !== 'auth' && screen !== 'admin' && (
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
                {identity.platformAdmin && (
                  <button className="linkish" onClick={() => setScreen(screen === 'admin' ? 'landing' : 'admin')}>
                    {screen === 'admin' ? 'Close agents' : 'Agents'}
                  </button>
                )}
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
        {modeKnown && <span className={`tag ${mode}`}>{mode === 'live' ? 'Live' : 'Demo'}</span>}
      </header>

      {screen === 'auth' && afterAuth && (
        <Auth
          key={afterAuth.mode}
          reason={afterAuth.reason}
          initialMode={afterAuth.mode}
          resetToken={afterAuth.resetToken || undefined}
          terms={health?.terms}
          onDone={(who) => {
            setIdentity(who);
            leaveAuth(afterAuth.back);
            afterAuth.then();
          }}
          onCancel={() => leaveAuth(afterAuth.back)}
        />
      )}

      <Suspense fallback={null}>
      {screen === 'admin' && identity?.platformAdmin && <Admin />}

      {screen === 'landing' && (
        <Landing
          mode={modeKnown ? mode : 'live'}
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
          naturalVoice={Boolean(health?.ttsAvailable)}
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
          onBoard={(board) => setSession((s) => (s ? { ...s, board } : s))}
          // Straight into a conversation with Sage, talking — not a landing
          // page to click through first.
          onBack={() => {
            restart();
            start(true);
          }}
        />
        </div>
      )}
      </Suspense>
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
