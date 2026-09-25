import { useEffect, useState } from 'react';
import { api, type SessionView } from './api.js';
import { Landing } from './screens/Landing.js';
import { Talk, type VoiceMode } from './screens/Talk.js';
import { Results } from './screens/Results.js';
import { Plan } from './screens/Plan.js';
import { Leads } from './screens/Leads.js';

type Screen = 'landing' | 'talk' | 'results' | 'plan' | 'leads';

const STEPS: { key: Screen; label: string }[] = [
  { key: 'talk', label: 'Talk' },
  { key: 'results', label: 'Summary' },
  { key: 'plan', label: 'Build' },
];

export function App() {
  const [screen, setScreen] = useState<Screen>('landing');
  const [session, setSession] = useState<SessionView | null>(null);
  const [health, setHealth] = useState<{
    mode: 'live' | 'demo';
    missingEnv: string[];
    vapiWebAvailable?: boolean;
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
  }, []);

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

  const start = (useVoice: boolean) =>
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

  const build = () =>
    guard(async () => {
      const result = await api.build(session!.id);
      setSession(result as SessionView);
    });

  // The board is session state like everything else, so these just replace it.
  const addLead = (name: string, contact: string) =>
    guard(async () => {
      const board = await api.addLead(session!.id, name, contact);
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
        {screen !== 'landing' && (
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
        <span className={`tag ${mode}`}>{mode === 'live' ? 'Live' : 'Demo'}</span>
      </header>

      {screen === 'landing' && (
        <Landing
          mode={mode}
          missingEnv={health?.missingEnv ?? []}
          starting={busy}
          error={error}
          onStart={start}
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

      {screen === 'leads' && session?.board && (
        <Leads
          board={session.board}
          busy={busy}
          // Live only: the schedule is read from the database, and demo mode
          // has none. Undefined here hides the tab rather than showing one
          // that would explain itself with an error.
          sessionId={session.mode === 'live' ? session.id : undefined}
          onAdd={addLead}
          onMove={moveLead}
          onBack={() => setScreen('plan')}
        />
      )}
    </div>
  );
}
