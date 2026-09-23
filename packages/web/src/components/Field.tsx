export type Confidence = 'high' | 'assumed' | 'missing' | undefined;

export function ConfidenceDot({ level }: { level: Confidence }) {
  return <span className={`conf ${level ?? 'missing'}`} title={label(level)} />;
}

export function label(level: Confidence): string {
  if (level === 'high') return 'You told Sage this';
  if (level === 'assumed') return 'Sage inferred this — please check it';
  return 'Never covered';
}

interface TextFieldProps {
  label: string;
  value: string;
  confidence?: Confidence;
  onChange(value: string): void;
  placeholder?: string;
  multiline?: boolean;
  note?: string;
}

export function TextField({ label: name, value, confidence, onChange, placeholder, multiline, note }: TextFieldProps) {
  const flagged = confidence === 'assumed' || confidence === 'missing';
  return (
    <div className={`field ${flagged ? 'flagged' : ''}`}>
      <label>
        <ConfidenceDot level={confidence} />
        {name}
      </label>
      {multiline ? (
        // Sized to the text it holds. The Coach's rationale runs long, and a
        // fixed three rows clips the reasoning the owner is being asked to
        // check — which is the one thing on this screen they must actually read.
        <textarea
          rows={Math.min(12, Math.max(3, Math.ceil(value.length / 68)))}
          value={value}
          placeholder={placeholder}
          onChange={(e) => onChange(e.target.value)}
        />
      ) : (
        <input value={value} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      )}
      {flagged && <span className="why">{confidence === 'assumed' ? 'Sage guessed at this. Check it.' : 'Never covered. Fill this in.'}</span>}
      {note && <span className="note">{note}</span>}
    </div>
  );
}

interface SelectFieldProps {
  label: string;
  value: string;
  options: { value: string; label: string }[];
  confidence?: Confidence;
  onChange(value: string): void;
}

export function SelectField({ label: name, value, options, confidence, onChange }: SelectFieldProps) {
  const flagged = confidence === 'assumed' || confidence === 'missing';
  return (
    <div className={`field ${flagged ? 'flagged' : ''}`}>
      <label>
        <ConfidenceDot level={confidence} />
        {name}
      </label>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Not set</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      {flagged && <span className="why">Sage guessed at this. Check it.</span>}
    </div>
  );
}
