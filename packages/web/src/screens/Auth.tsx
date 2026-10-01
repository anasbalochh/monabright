import { useState } from 'react';
import { api, type Identity } from '../api.js';
import { ProfileForm } from '../components/ProfileForm.js';

/**
 * Create an account, or sign in to one.
 *
 * Asked for at the moment it is needed — just before the build — rather than
 * at the door. The interview is worth having before anybody commits to an
 * account, and the build is the first thing that writes somewhere a login has
 * to reach again tomorrow.
 */
export function Auth({
  reason,
  initialMode = 'signup',
  onDone,
  onCancel,
}: {
  /** Why they are being asked, in a sentence. */
  reason: string;
  initialMode?: 'signup' | 'signin';
  onDone(identity: Identity): void;
  onCancel(): void;
}) {
  const [mode, setMode] = useState<'signup' | 'signin'>(initialMode);
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [business, setBusiness] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Signed up, and now telling Sage about themselves — once, as a form. */
  const [joined, setJoined] = useState<Identity | null>(null);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const identity =
        mode === 'signup'
          ? await api.signUp(email.trim(), password, business.trim())
          : await api.signIn(email.trim(), password);
      if (mode === 'signup') setJoined(identity);
      else onDone(identity);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  if (joined) {
    return (
      <div className="page">
        <div className="wrap auth">
          <div className="card">
            <h2>Tell Sage about your business</h2>
            <p className="sub">
              Once, here, so your coach already knows you. Phone, email and legal details are not asked for — the
              Builder collects those only when it builds something for you.
            </p>
            <ProfileForm submitLabel="Save and continue" onSaved={() => onDone(joined)} onSkip={() => onDone(joined)} />
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="page">
      <div className="wrap auth">
        <form className="card" onSubmit={submit}>
          <h2>{mode === 'signup' ? 'Create your account' : 'Log in'}</h2>
          <p className="sub">{reason}</p>

          <div className="authtabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signup'}
              className={mode === 'signup' ? 'on' : ''}
              onClick={() => setMode('signup')}
            >
              New here
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'signin'}
              className={mode === 'signin' ? 'on' : ''}
              onClick={() => setMode('signin')}
            >
              I have an account
            </button>
          </div>

          {mode === 'signup' && (
            <div className="field">
              <label htmlFor="auth-business">Business name</label>
              <input
                id="auth-business"
                value={business}
                autoComplete="organization"
                placeholder="Adeyemi Financial Services"
                onChange={(e) => setBusiness(e.target.value)}
              />
            </div>
          )}
          <div className="field">
            <label htmlFor="auth-email">Email</label>
            <input
              id="auth-email"
              type="email"
              required
              value={email}
              autoComplete="email"
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="auth-password">Password</label>
            <input
              id="auth-password"
              type="password"
              required
              minLength={8}
              value={password}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'}
              onChange={(e) => setPassword(e.target.value)}
            />
            {mode === 'signup' && <span className="note">At least 8 characters.</span>}
          </div>

          {error && <p className="err">{error}</p>}

          <div className="actions">
            <button className="btn" type="submit" disabled={busy}>
              {busy ? 'One moment…' : mode === 'signup' ? 'Create account' : 'Log in'}
            </button>
            <span className="spacer" />
            <button className="btn plain" type="button" onClick={onCancel} disabled={busy}>
              Back
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
