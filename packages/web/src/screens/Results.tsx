import { useEffect, useMemo, useState } from 'react';
import { api, type SessionView } from '../api.js';
import { SelectField, TextField, type Confidence } from '../components/Field.js';

interface Requested {
  pipelines: { name: string; stages: string[] }[];
  sequences: { name: string; channel: 'sms' | 'email'; stepCount: number }[];
  forms: { name: string }[];
  dashboards: string[];
  modules: string[];
  trackTeam: boolean;
  customFields: { key: string; label: string; kind: string; options?: string[] }[];
}

/** What the Builder needs before it can build — and only then. */
interface Details {
  legalName: string;
  entityType: string;
  ein: string;
  addressLine1: string;
  city: string;
  state: string;
  postalCode: string;
  website: string;
  contactName: string;
  email: string;
  phone: string;
}

/**
 * The summary, then — only if they want it built — the Builder's details.
 *
 * Two steps, because they are two different moments. The summary is Sage
 * telling them what she understood and what she would build; it asks them
 * nothing. The owner: asking for a legal name and an address next to the
 * summary felt like a form before anyone had decided to build anything, and
 * the practice and lead-source fields asked again for what Sage and the
 * sign-up profile already had. Those are gone; the Builder's details appear
 * when they say "build this".
 *
 * What is submitted is parsed by the real Diagnosis schema on the server, so a
 * detail that would break the carrier registration is an error here, not a
 * CRM built on a guess.
 */
export function Results({
  session,
  busy,
  problems,
  onBack,
  onApprove,
}: {
  session: SessionView;
  busy: boolean;
  problems: string[];
  onBack(): void;
  onApprove(diagnosis: unknown): void;
}) {
  const d = session.draft;
  const confidence = (d.confidence ?? {}) as Record<string, Confidence>;
  const rec = d.recommendation ?? {};
  const [step, setStep] = useState<'summary' | 'details'>(problems.length ? 'details' : 'summary');

  const [details, setDetails] = useState<Details>(() => ({
    legalName: str(d.business?.legalName),
    entityType: str(d.business?.entityType),
    ein: str(d.business?.ein),
    addressLine1: str(d.business?.addressLine1),
    city: str(d.business?.city),
    state: str(d.business?.state),
    postalCode: str(d.business?.postalCode),
    website: str(d.business?.website),
    contactName: str(d.business?.contactName),
    email: str(d.business?.email),
    phone: str(d.business?.phone),
  }));
  const set = (k: keyof Details) => (v: string) => setDetails((f) => ({ ...f, [k]: v }));

  // Their practice comes from what they told Sage and their profile — never
  // asked for again on this screen.
  const [profile, setProfile] = useState<{ contractLevel?: string | null; statesLicensed?: string[] }>({});
  useEffect(() => {
    api.profile().then(({ profile: p }) => setProfile(p)).catch(() => {});
  }, []);

  /**
   * What will be built, which they can cut down before approving. Adding
   * something new is a conversation with Sage.
   */
  const [requested, setRequested] = useState<Requested>(() => ({
    pipelines: d.requested?.pipelines ?? [],
    sequences: d.requested?.sequences ?? [],
    forms: d.requested?.forms ?? [],
    dashboards: d.requested?.dashboards ?? [],
    modules: d.requested?.modules ?? [],
    trackTeam: d.requested?.trackTeam ?? false,
    customFields: d.requested?.customFields ?? [],
  }));
  const drop = <K extends 'pipelines' | 'sequences' | 'forms' | 'dashboards' | 'customFields'>(key: K, i: number) =>
    setRequested((r) => ({ ...r, [key]: (r[key] as unknown[]).filter((_, j) => j !== i) }));
  const nothingLeft =
    requested.pipelines.length +
      requested.sequences.length +
      requested.forms.length +
      requested.dashboards.length +
      requested.customFields.length ===
      0 && !requested.trackTeam;

  const flagged = useMemo(
    () => session.needsConfirmation.filter((p) => p.startsWith('business.')),
    [session.needsConfirmation],
  );

  function submit() {
    const states = list(d.practice?.statesLicensed) ? (d.practice?.statesLicensed as string[]) : (profile.statesLicensed ?? []);
    onApprove({
      version: '1',
      business: {
        legalName: details.legalName.trim(),
        entityType: details.entityType || 'sole_proprietor',
        ...(details.ein.trim() ? { ein: details.ein.trim() } : {}),
        addressLine1: details.addressLine1.trim(),
        city: details.city.trim(),
        state: details.state.trim().toUpperCase(),
        postalCode: details.postalCode.trim(),
        ...(details.website.trim() ? { website: normaliseUrl(details.website) } : {}),
        contactName: details.contactName.trim(),
        email: details.email.trim(),
        phone: details.phone.trim(),
      },
      practice: {
        teamSize: Number(d.practice?.teamSize ?? 0),
        ...(str(d.practice?.contractLevel) || profile.contractLevel
          ? { contractLevel: str(d.practice?.contractLevel) || profile.contractLevel }
          : {}),
        statesLicensed: states.map((s) => s.toUpperCase()).filter((s) => s.length === 2),
        ceStatus: str(d.practice?.ceStatus) || 'unknown',
        carriersAppointed: d.practice?.carriersAppointed ?? [],
      },
      leadFlow: d.leadFlow ?? { sources: [] },
      operations: d.operations ?? {},
      goals: d.goals ?? {},
      painPoints: d.painPoints ?? [],
      recommendation: {
        headline: str(rec.headline),
        rationale: str(rec.rationale),
        expectedOutcome: str(rec.expectedOutcome),
      },
      requested,
      confidence: d.confidence ?? {},
    });
  }

  if (step === 'details') {
    const soleProp = details.entityType === 'sole_proprietor';
    return (
      <div className="page">
        <div className="wrap">
          <div>
            <h2 style={{ fontSize: 24 }}>Before the Builder starts</h2>
            <p className="sub" style={{ marginTop: 6 }}>
              Texts go out under your business, so carriers need these exactly as they are on your
              tax records. Anything you have given before is already filled in.
            </p>
          </div>

          {flagged.length > 0 && (
            <div className="callout">
              <strong>Please check the highlighted fields</strong>
              They were filled in from what you said, not typed by you.
            </div>
          )}

          <div className="card">
            <TextField label="Legal business name" value={details.legalName} confidence={confidence['business.legalName']} onChange={set('legalName')} />
            <div className="grid2">
              <SelectField
                label="Entity type"
                value={details.entityType}
                confidence={confidence['business.entityType']}
                onChange={set('entityType')}
                options={[
                  { value: 'sole_proprietor', label: 'Sole proprietor' },
                  { value: 'llc', label: 'LLC' },
                  { value: 'corporation', label: 'Corporation' },
                  { value: 'partnership', label: 'Partnership' },
                ]}
              />
              <TextField label="EIN (optional)" value={details.ein} confidence={confidence['business.ein']} onChange={set('ein')} placeholder="12-3456789" />
            </div>
            {soleProp && (
              <div className="callout" style={{ marginBottom: 14 }}>
                <strong>Sole proprietor sending limit</strong>
                Roughly 3,000 message segments a day. Your follow-up is sized to fit it; an EIN
                moves you to a higher tier.
              </div>
            )}
            <TextField label="Street address" value={details.addressLine1} confidence={confidence['business.addressLine1']} onChange={set('addressLine1')} />
            <div className="grid2">
              <TextField label="City" value={details.city} confidence={confidence['business.city']} onChange={set('city')} />
              <TextField label="State" value={details.state} confidence={confidence['business.state']} onChange={set('state')} placeholder="TX" />
            </div>
            <div className="grid2">
              <TextField label="ZIP" value={details.postalCode} confidence={confidence['business.postalCode']} onChange={set('postalCode')} />
              <TextField
                label="Website"
                value={details.website}
                confidence={confidence['business.website']}
                onChange={set('website')}
                placeholder="yoursite.com"
                note={details.website ? undefined : 'Carriers open it before they approve texting. No website yet? You can add it later.'}
              />
            </div>
            <div className="grid2">
              <TextField label="Your name" value={details.contactName} confidence={confidence['business.contactName']} onChange={set('contactName')} />
              <TextField label="Email" value={details.email} confidence={confidence['business.email']} onChange={set('email')} />
            </div>
            <TextField label="Mobile" value={details.phone} confidence={confidence['business.phone']} onChange={set('phone')} />
          </div>

          {problems.length > 0 && (
            <div className="callout bad">
              <strong>A few details still need fixing</strong>
              <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          )}

          <div className="actions">
            <button className="btn plain" onClick={() => setStep('summary')}>Back to the summary</button>
            <span className="spacer" />
            <button className="btn" onClick={submit} disabled={busy}>
              {busy ? 'Checking…' : 'Show me the build'}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="wrap">
        <div>
          <h2 style={{ fontSize: 24 }}>Your summary</h2>
          <p className="sub" style={{ marginTop: 6 }}>
            What Sage heard, and what she would build for it. Nothing gets built until you say so.
          </p>
        </div>

        {session.remedies.length > 0 && (
          <div className="card">
            <h2>What you told me is going wrong, and what I will build for it</h2>
            <div className="remedies">
              {session.remedies.map((r) => (
                <div className={`remedy ${r.addressed ? '' : 'gap'}`} key={r.area}>
                  <div className="problem">
                    <span className="sev" aria-label={`severity ${r.severity} of 5`}>
                      {'●'.repeat(r.severity)}
                      <span className="dim">{'○'.repeat(5 - r.severity)}</span>
                    </span>
                    <strong>{r.problem}</strong>
                    <em>“{r.evidence}”</em>
                  </div>
                  <div className="builds">
                    {r.addressed ? (
                      <>
                        <span className="answer">{r.answer}</span>
                        <ul>
                          {r.builds.map((b, i) => (
                            <li key={i}>{b}</li>
                          ))}
                        </ul>
                      </>
                    ) : (
                      <span className="answer gap">Nothing in this build answers it yet. Tell Sage more about it.</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {str(rec.headline) && (
          <div className="card">
            <h2>{str(rec.headline)}</h2>
            {str(rec.rationale) && <p style={{ marginTop: 10 }}>{str(rec.rationale)}</p>}
            {str(rec.expectedOutcome) && <p className="sub" style={{ marginTop: 10 }}>{str(rec.expectedOutcome)}</p>}
          </div>
        )}

        <div className="card">
          <h2>What will be built</h2>
          <p className="sub">Remove anything you do not want. To change or add something, tell Sage.</p>
          <ul className="buildlist">
            {requested.pipelines.map((p, i) => (
              <li key={`p${i}`}>
                <span>
                  <strong>Pipeline</strong> {p.name}
                  <span className="dim"> — {(p.stages ?? []).join(' → ')}</span>
                </span>
                <button className="linkish" onClick={() => drop('pipelines', i)}>Remove</button>
              </li>
            ))}
            {requested.sequences.map((q, i) => (
              <li key={`s${i}`}>
                <span>
                  <strong>{q.channel === 'sms' ? 'Text follow-up' : 'Email follow-up'}</strong> {q.name}
                  <span className="dim"> — {q.stepCount} messages</span>
                </span>
                <button className="linkish" onClick={() => drop('sequences', i)}>Remove</button>
              </li>
            ))}
            {requested.forms.map((f, i) => (
              <li key={`f${i}`}>
                <span><strong>Lead form</strong> {f.name}</span>
                <button className="linkish" onClick={() => drop('forms', i)}>Remove</button>
              </li>
            ))}
            {requested.dashboards.map((name, i) => (
              <li key={`d${i}`}>
                <span><strong>Dashboard</strong> {name}</span>
                <button className="linkish" onClick={() => drop('dashboards', i)}>Remove</button>
              </li>
            ))}
            {requested.customFields.map((f, i) => (
              <li key={`c${i}`}>
                <span><strong>Contact field</strong> {f.label}</span>
                <button className="linkish" onClick={() => drop('customFields', i)}>Remove</button>
              </li>
            ))}
            {requested.trackTeam && (
              <li>
                <span><strong>Team roster</strong> your agents, levels and CE dates</span>
                <button className="linkish" onClick={() => setRequested((r) => ({ ...r, trackTeam: false }))}>
                  Remove
                </button>
              </li>
            )}
          </ul>
          {nothingLeft && <p className="err">Nothing is left to build. Keep at least one thing, or go back to Sage.</p>}
        </div>

        <div className="actions">
          <button className="btn plain" onClick={onBack}>Back to Sage</button>
          <span className="spacer" />
          <button className="btn" onClick={() => setStep('details')} disabled={busy || nothingLeft}>
            Build this for me
          </button>
        </div>
      </div>
    </div>
  );
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): string => (Array.isArray(v) ? v.join(', ') : '');
const normaliseUrl = (v: string): string => (/^https?:\/\//i.test(v) ? v.trim() : `https://${v.trim()}`);
