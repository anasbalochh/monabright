import { useState } from 'react';
import { api, type AgentProfile } from '../api.js';

/**
 * The sign-up profile, as form fields.
 *
 * The coach brief: the structured facts an agent already has on their WFG
 * account are collected once, here, not asked for by Sage in conversation.
 * Sage reads them before her first word. Phone, email and legal name are not
 * here on purpose — the Workflow Builder collects those when it builds.
 */
type Form = {
  preferredName: string;
  isWfg: '' | 'yes' | 'no';
  agency: string;
  country: string;
  contractLevel: string;
  statesLicensed: string;
  lifeLicensed: '' | 'yes' | 'no';
  buildingTeam: '' | 'yes' | 'no';
  teamSize: string;
};

const yn = (v: boolean | null | undefined): '' | 'yes' | 'no' => (v === true ? 'yes' : v === false ? 'no' : '');

export function ProfileForm({
  initial,
  submitLabel,
  onSaved,
  onSkip,
}: {
  initial?: AgentProfile | null;
  submitLabel: string;
  onSaved(profile: AgentProfile): void;
  /** Offered at sign-up: everything here is optional. */
  onSkip?(): void;
}) {
  const [form, setForm] = useState<Form>({
    preferredName: initial?.preferredName ?? '',
    isWfg: yn(initial?.isWfg),
    agency: initial?.agency ?? '',
    country: initial?.country ?? 'United States',
    contractLevel: initial?.contractLevel ?? '',
    statesLicensed: (initial?.statesLicensed ?? []).join(', '),
    lifeLicensed: yn(initial?.lifeLicensed),
    buildingTeam: yn(initial?.buildingTeam),
    teamSize: initial?.teamSize == null ? '' : String(initial.teamSize),
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const set = <K extends keyof Form>(k: K) => (v: Form[K]) => setForm((f) => ({ ...f, [k]: v }));

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      const { profile } = await api.saveProfile({
        preferredName: form.preferredName,
        isWfg: form.isWfg || null,
        agency: form.isWfg === 'no' ? form.agency : '',
        country: form.country,
        contractLevel: form.contractLevel,
        statesLicensed: form.statesLicensed,
        lifeLicensed: form.lifeLicensed || null,
        buildingTeam: form.buildingTeam || null,
        teamSize: form.buildingTeam === 'yes' ? form.teamSize : form.buildingTeam === 'no' ? 0 : '',
      });
      onSaved(profile);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'That did not save.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="profileform" onSubmit={save}>
      <div className="field">
        <label htmlFor="pf-name">What should Sage call you?</label>
        <input id="pf-name" value={form.preferredName} placeholder="Marcus" onChange={(e) => set('preferredName')(e.target.value)} />
      </div>

      <div className="field">
        <span className="flabel">Are you with WFG?</span>
        <Choice value={form.isWfg} onChange={set('isWfg')} />
        {form.isWfg === 'no' && (
          <input value={form.agency} placeholder="Which agency?" onChange={(e) => set('agency')(e.target.value)} />
        )}
      </div>

      <div className="grid2">
        <div className="field">
          <label htmlFor="pf-country">Country</label>
          <select id="pf-country" value={form.country} onChange={(e) => set('country')(e.target.value)}>
            <option>United States</option>
            <option>Canada</option>
            <option>Other</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="pf-level">Contract level</label>
          <input id="pf-level" value={form.contractLevel} placeholder="e.g. 50, SMD" onChange={(e) => set('contractLevel')(e.target.value)} />
        </div>
      </div>

      <div className="field">
        <label htmlFor="pf-states">States you are licensed in</label>
        <input id="pf-states" value={form.statesLicensed} placeholder="TX, OK, LA" onChange={(e) => set('statesLicensed')(e.target.value)} />
      </div>

      <div className="grid2">
        <div className="field">
          <span className="flabel">Life licensed?</span>
          <Choice value={form.lifeLicensed} onChange={set('lifeLicensed')} />
        </div>
        <div className="field">
          <span className="flabel">Building a team?</span>
          <Choice value={form.buildingTeam} onChange={set('buildingTeam')} />
          {form.buildingTeam === 'yes' && (
            <input value={form.teamSize} inputMode="numeric" placeholder="How many people now?" onChange={(e) => set('teamSize')(e.target.value)} />
          )}
        </div>
      </div>

      <p className="dim small">Sage reads this before your first conversation, so she never has to ask. You can change it any time.</p>
      {error && <p className="err">{error}</p>}
      <div className="row" style={{ gap: 10, marginTop: 6 }}>
        <button className="btn" type="submit" disabled={busy}>
          {busy ? 'Saving…' : submitLabel}
        </button>
        {onSkip && (
          <button className="btn plain" type="button" onClick={onSkip} disabled={busy}>
            Skip for now
          </button>
        )}
      </div>
    </form>
  );
}

function Choice({ value, onChange }: { value: '' | 'yes' | 'no'; onChange(v: '' | 'yes' | 'no'): void }) {
  return (
    <div className="choice" role="radiogroup">
      {(['yes', 'no'] as const).map((v) => (
        <button
          key={v}
          type="button"
          role="radio"
          aria-checked={value === v}
          className={value === v ? 'on' : ''}
          onClick={() => onChange(value === v ? '' : v)}
        >
          {v === 'yes' ? 'Yes' : 'No'}
        </button>
      ))}
    </div>
  );
}
