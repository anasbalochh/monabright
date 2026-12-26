import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, type TextingField, type TextingStatus } from '../api.js';
import { Icon } from '../components/Icon.js';
import { TEXTING_LABEL, stillNeeded, textingSentence, textingSteps } from '../texting-words.js';

/**
 * Registering an agent's business so their texts can go out.
 *
 * An assistant asks for one detail at a time and says why it is needed; each
 * answer is checked as it is given. Any of them can wait: an agent without an
 * EIN or a website used to be stopped at that question with no way past it.
 * Then the agent looks everything over and sends it to Monabright AI, and the
 * same page follows it from there.
 */
export function Texting({
  sessionId,
  texting,
  onChange,
}: {
  sessionId: string;
  texting: TextingStatus | null;
  onChange(t: TextingStatus): void;
}) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  /** What was asked and answered on this visit. */
  const [given, setGiven] = useState<{ ask: string; answer: string }[]>([]);
  /** Put off until the rest is done. */
  const [later, setLater] = useState<string[]>([]);

  // Asked again each time the page is opened: staff and carriers move it too.
  useEffect(() => {
    api.texting(sessionId).then(onChange).catch((e: Error) => setError(e.message));
  }, [sessionId, onChange]);

  // Where it stands is said at the top, and the button that moves it is at the
  // bottom: after "Send for approval" the page looked as if nothing happened.
  const page = useRef<HTMLDivElement>(null);
  const was = useRef(texting?.state);
  useEffect(() => {
    if (was.current && texting?.state !== was.current) page.current?.scrollIntoView({ block: 'start' });
    was.current = texting?.state;
  }, [texting?.state]);

  /** Runs one step and shows where that leaves it. True when it went through. */
  async function run(step: () => Promise<TextingStatus>): Promise<boolean> {
    setBusy(true);
    setError('');
    try {
      onChange(await step());
      return true;
    } catch (e) {
      setError((e as Error).message);
      return false;
    } finally {
      setBusy(false);
    }
  }

  if (!texting) return <p className={error ? 'err' : 'hint'}>{error || 'Loading…'}</p>;

  const { state, detail } = texting;
  const open = state === 'needs_details' ? texting.fields : [];
  const asking = open.find((f) => !later.includes(f.key));
  const left = open.filter((f) => !later.includes(f.key)).length;
  /** Everything still open was skipped. */
  const parked = !asking && open.length > 0;
  const start = () => run(() => api.startTexting(sessionId));
  const save = (details: Record<string, string>) => run(() => api.saveTextingDetails(sessionId, details));

  return (
    <div className="tx" ref={page}>
      <section className="card tx-main">
        {error && (
          <p className="formerror top" role="alert">
            {error}
          </p>
        )}
        <div className="card-head">
          <h2>
            <Icon name="chat" size={17} /> {TEXTING_LABEL[state]}
          </h2>
        </div>

        <Says>
          {parked
            ? `${stillNeeded(open.map((f) => f.label))} The rest is ready. It goes to Monabright AI once this is in, and what you have given is saved, so you can come back any time.`
            : textingSentence(texting)}
        </Says>
        {detail && (
          <div className={state === 'on_hold' ? 'callout' : 'callout bad'}>
            <strong>{REASON[state] ?? 'What it says'}</strong>
            {detail.split('\n').map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
        )}

        {texting.refused && texting.refused !== detail && (
          <div className="callout bad">
            <strong>What the carriers said last time</strong>
            {texting.refused.split('\n').map((line, i) => (
              <p key={i}>{line}</p>
            ))}
          </div>
        )}

        {/* Once it is all there, the summary says the same thing shorter. */}
        {asking && given.map((g, i) => (
          <div key={i}>
            <Says>{g.ask}</Says>
            <p className="tx-you">{g.answer}</p>
          </div>
        ))}

        {asking && (
          <>
            <Says>
              {asking.ask}
              {asking.help && <small>{asking.help}</small>}
            </Says>
            <Answer
              key={asking.key}
              field={asking}
              busy={busy}
              button="Next"
              onSave={async (value) => {
                if (await save({ [asking.key]: value })) setGiven((g) => [...g, { ask: asking.ask, answer: value }]);
              }}
            />
            <Without
              key={`without:${asking.key}`}
              field={asking}
              name={texting.details.find((d) => d.key === 'contactName')?.value ?? ''}
              busy={busy}
              onOwnName={async (legalName) => {
                const done = await save({ entityType: 'Sole proprietor', ein: '', legalName });
                if (done) setGiven((g) => [...g, { ask: asking.ask, answer: `I have none. I register under my own name, ${legalName}.` }]);
              }}
              onLater={() => setLater((l) => [...l, asking.key])}
            />
            <p className="hint">{left === 1 ? 'This is the last one.' : `${left - 1} more after this.`}</p>
          </>
        )}

        {parked && (
          <div className="formactions">
            <button className="btn" onClick={() => setLater([])}>
              Answer now
            </button>
          </div>
        )}

        {texting.details.some((d) => d.value) && (
          <>
            <h3 className="tx-head">{asking ? 'What you have given so far' : 'Your business details'}</h3>
            <Summary texting={texting} busy={busy} asking={asking?.key} onSave={(key, value) => save({ [key]: value })} />
          </>
        )}
        {state === 'ready' && (
          <Send texting={texting} busy={busy} onSend={(agreed) => void run(() => api.sendTexting(sessionId, agreed))} />
        )}

        {state === 'not_set_up' && (
          <div className="formactions">
            <button className="btn" disabled={busy} onClick={() => void start()}>
              {busy ? 'Starting…' : 'Start'}
            </button>
          </div>
        )}
        {state === 'on_hold' && (
          <div className="formactions">
            <button className="btn" disabled={busy} onClick={() => void start()}>
              {busy ? 'Checking…' : 'Check again'}
            </button>
          </div>
        )}
        {state === 'rejected' && (
          <div className="formactions">
            <button className="btn" disabled={busy} onClick={() => void start()}>
              {busy ? 'Opening…' : 'Correct and send again'}
            </button>
          </div>
        )}
        {state === 'confirm_phone' && (
          <div className="formactions">
            <button className="btn plain" disabled={busy} onClick={() => void run(() => api.resendTextingCode(sessionId))}>
              Send the text again
            </button>
          </div>
        )}
      </section>

      <aside className="tx-side">
        <section className="card">
          <h2>From here to texting</h2>
          <ol className="tx-steps">
            {textingSteps(texting).map((s) => (
              <li key={s.label} className={s.state} aria-current={s.state === 'now' ? 'step' : undefined}>
                <span>{s.state === 'done' && <Icon name="check" size={13} />}</span>
                {s.label}
              </li>
            ))}
          </ol>
          {state !== 'live' && state !== 'suspended' && (
            <p className="hint">Until then, follow-ups go by email to everyone who agreed to email.</p>
          )}
        </section>
        {texting.campaign && (
          <Campaign
            campaign={texting.campaign}
            busy={busy}
            // A detail Twilio refused is corrected first: writing it again would clear what it said.
            onAgain={
              texting.editable && ['needs_details', 'ready', 'on_hold'].includes(state) && !(state === 'needs_details' && detail)
                ? start
                : undefined
            }
          />
        )}
        <Ask sessionId={sessionId} explain={Boolean(detail)} />
      </aside>
    </div>
  );
}

/** Whose words `detail` is, by where the registration stands. */
const REASON: Partial<Record<TextingStatus['state'], string>> = {
  needs_details: 'What needs correcting',
  ready: 'Monabright AI sent this back',
  on_hold: 'What it is waiting on',
  rejected: 'What the carriers said',
  suspended: 'Why',
};

const Says = ({ children }: { children: ReactNode }) => <div className="tx-says">{children}</div>;

/** One detail, typed or chosen. */
function Answer({
  field,
  busy,
  button,
  onSave,
  onCancel,
}: {
  field: TextingField;
  busy: boolean;
  button: string;
  onSave(value: string): unknown;
  onCancel?(): void;
}) {
  const [value, setValue] = useState(field.value);
  function save(e: FormEvent) {
    e.preventDefault();
    void onSave(value.trim());
  }
  const shared = { 'aria-label': field.label, autoFocus: true, required: !field.optional, value };
  return (
    <form className="tx-answer" onSubmit={save}>
      {field.options ? (
        <select {...shared} onChange={(e) => setValue(e.target.value)}>
          <option value="">Choose one</option>
          {field.options.map((o) => (
            <option key={o}>{o}</option>
          ))}
        </select>
      ) : (
        <input {...shared} maxLength={200} onChange={(e) => setValue(e.target.value)} />
      )}
      <button className="btn" type="submit" disabled={busy}>
        {busy ? 'Checking…' : button}
      </button>
      {onCancel && (
        <button className="btn plain" type="button" onClick={onCancel}>
          Cancel
        </button>
      )}
    </form>
  );
}

/**
 * The way past a question with no answer yet.
 *
 * Without an EIN there are two honest ways on: somebody with no registered
 * company registers under their own name, and a company needs its number, which
 * can wait while the rest is filled in.
 */
function Without({
  field,
  name,
  busy,
  onOwnName,
  onLater,
}: {
  field: TextingField;
  name: string;
  busy: boolean;
  onOwnName(legalName: string): void;
  onLater(): void;
}) {
  const [open, setOpen] = useState(false);
  const [own, setOwn] = useState(name);
  const none = { ein: 'I do not have an EIN', website: 'I do not have a website yet' }[field.key];
  if (!none || !open) {
    return (
      <div className="tx-without">
        {none && (
          <button className="linkish" onClick={() => setOpen(true)}>
            {none}
          </button>
        )}
        <button className="linkish" onClick={onLater}>
          Skip for now
        </button>
      </div>
    );
  }
  const later = (
    <button className="btn plain small" disabled={busy} onClick={onLater}>
      Skip for now
    </button>
  );
  if (field.key === 'website') {
    return (
      <div className="tx-choice">
        <strong>Carriers do not approve a business without a website</strong>
        <p>
          One simple page is enough: your business name, what you do, and how to reach you. It has to be your own
          address, not your Sage lead form. Carry on with the rest and add it here when it is live.
        </p>
        {later}
      </div>
    );
  }
  return (
    <>
      <form
        className="tx-choice"
        onSubmit={(e) => {
          e.preventDefault();
          onOwnName(own.trim());
        }}
      >
        <strong>I have no registered company</strong>
        <p>
          Then you register as a sole proprietor, under your own name, and no EIN is needed. The carriers confirm it
          with a text to your cell.
        </p>
        <label>
          Your full legal name
          <input required maxLength={100} value={own} onChange={(e) => setOwn(e.target.value)} />
        </label>
        <button className="btn small" type="submit" disabled={busy || !/\S\s+\S/.test(own.trim())}>
          {busy ? 'Saving…' : 'Register under my own name'}
        </button>
      </form>
      <div className="tx-choice">
        <strong>I have a company, but not its EIN</strong>
        <p>
          An LLC, corporation or partnership registers only with its EIN. It is on the letter the IRS sent the
          business, and a business without one gets it free at irs.gov. Carry on with the rest and add it later.
        </p>
        {later}
      </div>
    </>
  );
}

/** What the carriers are told these texts are, written for the agent and shown before it is sent. */
function Campaign({
  campaign: c,
  busy,
  onAgain,
}: {
  campaign: NonNullable<TextingStatus['campaign']>;
  busy: boolean;
  onAgain?: () => void;
}) {
  return (
    <section className="card tx-campaign">
      <h2>Your campaign, written for you</h2>
      <p className="hint">Made from your own follow-ups and lead form. You do not have to write any of it.</p>
      <h3>What the texts are for</h3>
      <p>{c.description}</p>
      <h3>Texts the carriers are shown</h3>
      {c.messages.length ? (
        <ul>
          {c.messages.map((m, i) => (
            <li key={i}>{m}</li>
          ))}
        </ul>
      ) : (
        <p className="hint">You have no text follow-up yet. Ask Sage to build one, then press the button below.</p>
      )}
      <details>
        <summary>How people agree to be texted</summary>
        <p>{c.optIn}</p>
      </details>
      {c.privacyUrl && (
        <p>
          <a href={c.privacyUrl} target="_blank" rel="noreferrer">
            Your privacy policy
          </a>{' '}
          ·{' '}
          <a href={c.termsUrl} target="_blank" rel="noreferrer">
            Your texting terms
          </a>
        </p>
      )}
      {onAgain && (
        <button className="btn plain small" disabled={busy} onClick={onAgain}>
          {busy ? 'One moment…' : 'Prepare it again from my follow-ups'}
        </button>
      )}
    </section>
  );
}

/** Everything on file, with a way to change each one while that is still possible. */
function Summary({
  texting,
  busy,
  asking,
  onSave,
}: {
  texting: TextingStatus;
  busy: boolean;
  /** The one being asked above, which is not offered a second time here. */
  asking?: string | undefined;
  onSave(key: string, value: string): Promise<boolean>;
}) {
  const [changing, setChanging] = useState<string | null>(null);
  // While questions are being asked, only what has been answered.
  const shown = texting.details.filter((d) => d.key !== asking && (d.value || (texting.editable && !asking)));
  return (
    <dl className="tx-sum">
      {shown.map((d) => (
        <div key={d.key}>
          <dt>{d.label}</dt>
          {changing === d.key ? (
            <dd className="wide">
              <Answer
                field={d}
                busy={busy}
                button="Save"
                onCancel={() => setChanging(null)}
                onSave={async (value) => {
                  if (await onSave(d.key, value)) setChanging(null);
                }}
              />
              {d.help && <small className="hint">{d.help}</small>}
            </dd>
          ) : (
            <dd>
              <span>{d.value || <em>{d.optional ? 'None' : 'Not given yet'}</em>}</span>
              {texting.editable && (
                <button className="linkish" aria-label={`Change: ${d.label}`} onClick={() => setChanging(d.key)}>
                  {d.value ? 'Change' : 'Add'}
                </button>
              )}
            </dd>
          )}
        </div>
      ))}
    </dl>
  );
}

function Send({
  texting,
  busy,
  onSend,
}: {
  texting: TextingStatus;
  busy: boolean;
  onSend(agreed: boolean): void;
}) {
  const [agreed, setAgreed] = useState(false);
  const { terms } = texting;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSend(agreed);
      }}
    >
      {terms && (
        <label className="check">
          <input type="checkbox" required checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
          <span>
            <em>
              {terms.text}{' '}
              <a href={terms.termsUrl} target="_blank" rel="noreferrer">
                Terms of Service
              </a>{' '}
              ·{' '}
              <a href={terms.privacyUrl} target="_blank" rel="noreferrer">
                Privacy Policy
              </a>
            </em>
          </span>
        </label>
      )}
      <div className="formactions">
        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Sending…' : 'Send for approval'}
        </button>
      </div>
    </form>
  );
}

/** A question the page did not answer by itself. */
function Ask({ sessionId, explain }: { sessionId: string; explain: boolean }) {
  const [question, setQuestion] = useState('');
  const [asked, setAsked] = useState<{ question: string; answer: string } | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function ask(q: string) {
    setBusy(true);
    setError('');
    try {
      const { answer } = await api.askTexting(sessionId, q);
      setAsked({ question: q, answer });
      setQuestion('');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h2>Not sure about something?</h2>
      {asked && (
        <div aria-live="polite">
          <p className="tx-you">{asked.question}</p>
          <Says>{asked.answer}</Says>
        </div>
      )}
      <form
        className="tx-answer"
        onSubmit={(e) => {
          e.preventDefault();
          if (question.trim()) void ask(question.trim());
        }}
      >
        <input
          aria-label="Your question"
          placeholder="Why do they need my address?"
          maxLength={500}
          value={question}
          onChange={(e) => setQuestion(e.target.value)}
        />
        <button className="btn plain" type="submit" disabled={busy || !question.trim()}>
          {busy ? 'One moment…' : 'Ask'}
        </button>
      </form>
      {explain && !busy && (
        <button className="linkish" onClick={() => void ask('What does the message on my page mean, and what should I change?')}>
          Explain what it says
        </button>
      )}
      {error && (
        <p className="formerror" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
