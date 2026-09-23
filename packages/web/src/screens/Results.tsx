import { useMemo, useState } from 'react';
import type { SessionView } from '../api.js';
import { SelectField, TextField, type Confidence } from '../components/Field.js';

/**
 * The Diagnosis screen — the one Sage's "View My Results" button never had.
 *
 * Two things happen here and both matter. The owner reads back what the Coach
 * understood in plain English, and the owner corrects it. What they submit is
 * parsed by the real Diagnosis schema on the server, so a correction that
 * breaks the contract is an error on this screen rather than a CRM built on a
 * guess.
 */

interface Form {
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
  contractLevel: string;
  statesLicensed: string;
  teamSize: string;
  ceStatus: string;
  sources: string;
  monthlyVolume: string;
  afterNoAnswer: string;
  headline: string;
  rationale: string;
  expectedOutcome: string;
}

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

  const [form, setForm] = useState<Form>(() => ({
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
    contractLevel: str(d.practice?.contractLevel),
    statesLicensed: list(d.practice?.statesLicensed),
    teamSize: d.practice?.teamSize === undefined ? '' : String(d.practice.teamSize),
    ceStatus: str(d.practice?.ceStatus) || 'unknown',
    sources: list(d.leadFlow?.sources),
    monthlyVolume: d.leadFlow?.monthlyVolume === undefined ? '' : String(d.leadFlow.monthlyVolume),
    afterNoAnswer: str(d.leadFlow?.whatHappensAfterNoAnswer),
    headline: str(d.recommendation?.headline),
    rationale: str(d.recommendation?.rationale),
    expectedOutcome: str(d.recommendation?.expectedOutcome),
  }));

  const set = (k: keyof Form) => (v: string) => setForm((f) => ({ ...f, [k]: v }));

  const flagged = useMemo(
    () => session.needsConfirmation.filter((p) => !p.startsWith('requested.')),
    [session.needsConfirmation],
  );

  function submit() {
    onApprove({
      version: '1',
      business: {
        legalName: form.legalName.trim(),
        entityType: form.entityType || 'sole_proprietor',
        ...(form.ein.trim() ? { ein: form.ein.trim() } : {}),
        addressLine1: form.addressLine1.trim(),
        city: form.city.trim(),
        state: form.state.trim().toUpperCase(),
        postalCode: form.postalCode.trim(),
        ...(form.website.trim() ? { website: normaliseUrl(form.website) } : {}),
        contactName: form.contactName.trim(),
        email: form.email.trim(),
        phone: form.phone.trim(),
      },
      practice: {
        teamSize: Number(form.teamSize || 0),
        ...(form.contractLevel.trim() ? { contractLevel: form.contractLevel.trim() } : {}),
        statesLicensed: split(form.statesLicensed).map((s) => s.toUpperCase()).filter((s) => s.length === 2),
        ceStatus: form.ceStatus || 'unknown',
        carriersAppointed: d.practice?.carriersAppointed ?? [],
      },
      leadFlow: {
        sources: split(form.sources),
        ...(form.monthlyVolume ? { monthlyVolume: Number(form.monthlyVolume) } : {}),
        ...(form.afterNoAnswer.trim() ? { whatHappensAfterNoAnswer: form.afterNoAnswer.trim() } : {}),
        ...(d.leadFlow?.firstTouchChannel ? { firstTouchChannel: d.leadFlow.firstTouchChannel } : {}),
      },
      painPoints: d.painPoints ?? [],
      recommendation: {
        headline: form.headline.trim(),
        rationale: form.rationale.trim(),
        expectedOutcome: form.expectedOutcome.trim(),
      },
      requested: d.requested ?? { pipelines: [], sequences: [], forms: [], dashboards: [], modules: [] },
      // The owner's corrections are, by definition, told to us. Everything
      // they touched becomes high confidence; anything they left alone keeps
      // the Coach's own honest label.
      confidence: d.confidence ?? {},
    });
  }

  const soleProp = form.entityType === 'sole_proprietor';

  return (
    <div className="page">
      <div className="wrap">
        <div>
          <h2 style={{ fontSize: 24 }}>Here is what Sage understood</h2>
          <p className="sub" style={{ marginTop: 6 }}>
            Read it, correct anything wrong, and approve. Nothing gets built until you do.
          </p>
        </div>

        {flagged.length > 0 && (
          <div className="callout">
            <strong>{flagged.length} thing{flagged.length === 1 ? '' : 's'} Sage was not sure about</strong>
            She marked these as inferred rather than heard, so they are highlighted below. A
            wrong legal name gets a carrier registration rejected, which is why she asks
            instead of assuming.
          </div>
        )}

        {/*
          The sentence the whole product is making, before any of the detail:
          you said this is what is wrong, so this is what gets built for it.
          Both halves come from the same Diagnosis, so it cannot flatter the
          build — a problem with nothing against it shows as a gap.
        */}
        {session.remedies.length > 0 && (
          <div className="card">
            <h2>What you said is wrong, and what I will build for it</h2>
            <p className="sub">In the order you said it hurts.</p>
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
                      <span className="answer gap">
                        Nothing in this build answers it. Go back and tell Sage more about it.
                      </span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="card">
          <h2>The recommendation</h2>
          <p className="sub">One thing, not three.</p>
          <div style={{ marginTop: 16 }}>
            <TextField label="Headline" value={form.headline} confidence={confidence['recommendation.headline']} onChange={set('headline')} multiline />
            <TextField label="Why" value={form.rationale} onChange={set('rationale')} multiline />
            <TextField label="What changes" value={form.expectedOutcome} onChange={set('expectedOutcome')} multiline />
          </div>
        </div>

        <div className="card">
          <h2>Business details</h2>
          <p className="sub">
            These go to the carriers word for word. They must match your tax records exactly.
          </p>
          <div style={{ marginTop: 16 }}>
            <TextField label="Legal business name" value={form.legalName} confidence={confidence['business.legalName']} onChange={set('legalName')} />
            <div className="grid2">
              <SelectField
                label="Entity type"
                value={form.entityType}
                confidence={confidence['business.entityType']}
                onChange={set('entityType')}
                options={[
                  { value: 'sole_proprietor', label: 'Sole proprietor' },
                  { value: 'llc', label: 'LLC' },
                  { value: 'corporation', label: 'Corporation' },
                  { value: 'partnership', label: 'Partnership' },
                ]}
              />
              <TextField label="EIN (optional)" value={form.ein} confidence={confidence['business.ein']} onChange={set('ein')} placeholder="12-3456789" />
            </div>
            {soleProp && (
              <div className="callout" style={{ marginBottom: 14 }}>
                <strong>Sole proprietor sending limit</strong>
                Roughly 3,000 message segments a day, one per second, 1,000 a day to T-Mobile.
                Your follow-up is sized to fit that, and a plan that would exceed it is refused
                rather than built. An EIN moves you to a higher tier.
              </div>
            )}
            <TextField label="Street address" value={form.addressLine1} confidence={confidence['business.addressLine1']} onChange={set('addressLine1')} />
            <div className="grid2">
              <TextField label="City" value={form.city} confidence={confidence['business.city']} onChange={set('city')} />
              <TextField label="State" value={form.state} confidence={confidence['business.state']} onChange={set('state')} placeholder="TX" />
            </div>
            <div className="grid2">
              <TextField label="ZIP" value={form.postalCode} confidence={confidence['business.postalCode']} onChange={set('postalCode')} />
              <TextField
                label="Website"
                value={form.website}
                confidence={confidence['business.website']}
                onChange={set('website')}
                placeholder="yoursite.com"
                note={form.website ? undefined : 'Leave blank and a one page site gets built for you. Carriers require a live site on your own domain before they will register you.'}
              />
            </div>
            <div className="grid2">
              <TextField label="Your name" value={form.contactName} confidence={confidence['business.contactName']} onChange={set('contactName')} />
              <TextField label="Email" value={form.email} confidence={confidence['business.email']} onChange={set('email')} />
            </div>
            <TextField label="Mobile" value={form.phone} confidence={confidence['business.phone']} onChange={set('phone')} />
          </div>
        </div>

        <div className="card">
          <h2>Your practice</h2>
          <div style={{ marginTop: 16 }}>
            <div className="grid2">
              <TextField label="Contract level" value={form.contractLevel} confidence={confidence['practice.contractLevel']} onChange={set('contractLevel')} />
              <TextField label="Agents on your team" value={form.teamSize} confidence={confidence['practice.teamSize']} onChange={set('teamSize')} />
            </div>
            <div className="grid2">
              <TextField label="Licensed in" value={form.statesLicensed} confidence={confidence['practice.statesLicensed']} onChange={set('statesLicensed')} placeholder="TX, OK, LA" />
              <SelectField
                label="Continuing education"
                value={form.ceStatus}
                confidence={confidence['practice.ceStatus']}
                onChange={set('ceStatus')}
                options={[
                  { value: 'current', label: 'Current' },
                  { value: 'due_soon', label: 'Due soon' },
                  { value: 'overdue', label: 'Overdue' },
                  { value: 'unknown', label: 'Not sure' },
                ]}
              />
            </div>
          </div>
        </div>

        <div className="card">
          <h2>Where your business comes from</h2>
          <div style={{ marginTop: 16 }}>
            <div className="grid2">
              <TextField label="Lead sources" value={form.sources} confidence={confidence['leadFlow.sources']} onChange={set('sources')} />
              <TextField label="Leads a month" value={form.monthlyVolume} confidence={confidence['leadFlow.monthlyVolume']} onChange={set('monthlyVolume')} />
            </div>
            <TextField label="What happens when they do not pick up" value={form.afterNoAnswer} onChange={set('afterNoAnswer')} multiline />
          </div>
          {(d.painPoints ?? []).length > 0 && (
            <div className="callout" style={{ marginTop: 4 }}>
              <strong>What Sage thinks is costing you most</strong>
              {(d.painPoints as any[]).map((p) => p.area).join('. ')}.
            </div>
          )}
        </div>

        {problems.length > 0 && (
          <div className="callout bad">
            <strong>That does not validate yet</strong>
            <ul style={{ margin: '6px 0 0', paddingLeft: 18 }}>
              {problems.map((p) => (
                <li key={p} className="mono">{p}</li>
              ))}
            </ul>
          </div>
        )}

        <div className="actions">
          <button className="btn plain" onClick={onBack}>Back to the conversation</button>
          <span className="spacer" />
          <button className="btn" onClick={submit} disabled={busy}>
            {busy ? 'Checking…' : 'This is right — show me the build'}
          </button>
        </div>
      </div>
    </div>
  );
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): string => (Array.isArray(v) ? v.join(', ') : '');
const split = (v: string): string[] => v.split(',').map((s) => s.trim()).filter(Boolean);
const normaliseUrl = (v: string): string => (/^https?:\/\//i.test(v) ? v.trim() : `https://${v.trim()}`);
