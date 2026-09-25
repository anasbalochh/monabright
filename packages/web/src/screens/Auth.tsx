import { useState } from 'react';
import { api, type Identity } from '../api.js';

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

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const identity =
        mode === 'signup'
          ? await api.signUp(email.trim(), password, business.trim())
          : await api.signIn(email.trim(), password);
      onDone(identity);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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
