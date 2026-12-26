import { createClient } from '@supabase/supabase-js';
import { withOrg } from '@monabright/db';
import { acceptTerms, type AcceptedBy } from '@monabright/messaging';
import { capabilitiesOf, isRole, type Capability, type Role } from '@monabright/shared';

/**
 * Login, and the org that comes with it.
 *
 * The important part is not the password check — Supabase Auth does that. It
 * is the claim: app.allowed_orgs(), which every RLS policy reads, looks for
 * org ids in the token's app_metadata. A user whose token does not carry them
 * can authenticate perfectly and then see nothing, which is a confusing way
 * to be broken.
 *
 * So signup is one transaction in spirit: create the user, create their org,
 * record the membership, and stamp the org onto app_metadata. Only the last
 * step makes the first three usable, and only the service role may do it —
 * app_metadata is deliberately not writable by the user it describes.
 */

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

export function authReady(): { ok: boolean; missing: string[] } {
  const missing = ['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'].filter(
    (k) => !process.env[k],
  );
  return { ok: missing.length === 0, missing };
}

/** Admin client. Never exported — it can mint and edit any user. */
function admin() {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** Public client, for password grants. */
function pub() {
  return createClient(requireEnv('SUPABASE_URL'), requireEnv('SUPABASE_ANON_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * The login service did not answer, which says nothing about the login.
 *
 * Thrown rather than returned, so no route can mistake it for a refusal: it
 * used to tell an agent with the right password that it did not match, and to
 * sign them out when it fell on the hourly renewal. Answered as a 503 by
 * failureReply in routes.ts.
 */
export class LoginUnavailable extends Error {}

/** Throws when an error means "no answer", and lets a real refusal through. */
function answered(error: { name?: string; status?: number; message?: string } | null | undefined): void {
  if (!error) return;
  const none = error.name === 'AuthRetryableFetchError' || error.name === 'AuthUnknownError';
  if (none || error.status === 429 || (error.status ?? 0) >= 500) {
    throw new LoginUnavailable(`${error.name ?? 'error'} ${error.status ?? ''}: ${error.message ?? ''}`);
  }
}

export interface Identity {
  userId: string;
  email: string;
  orgId: string;
  role: Role;
  capabilities: Capability[];
  /**
   * Monabright AI's own staff, who can pause an agent's texting. Set by hand
   * on the user's app_metadata, which only the service role can write. Never
   * decided by email address: signing up does not prove an address is yours.
   */
  platformAdmin?: boolean;
}

export interface AuthResult {
  ok: boolean;
  error?: string;
  accessToken?: string;
  refreshToken?: string;
  identity?: Identity;
}

/**
 * Creates a user, their org, and the membership that ties them together.
 *
 * The org is created first and the user second, so a failure part-way leaves
 * an orphan org (harmless, invisible) rather than a user who can log in and
 * belongs nowhere (confusing, and they cannot fix it themselves).
 */
export async function signUp(
  email: string,
  password: string,
  businessName: string,
  /** Whether the terms box was ticked, and where the request came from. */
  terms: { agreed: boolean } & Omit<AcceptedBy, 'userId'>,
): Promise<AuthResult> {
  // Input first, configuration second. Someone who sent a bad password should
  // be told that, not told the server is misconfigured — and it means the
  // validation is testable without a live project.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'That email does not look right.' };
  if (password.length < 8) return { ok: false, error: 'Use at least 8 characters.' };
  if (!terms.agreed) return { ok: false, error: 'Please tick the box to agree to the terms.' };
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };

  const sb = admin();

  const { data: org, error: orgError } = await sb
    .from('orgs')
    .insert({ name: businessName.trim() || 'My practice' })
    .select('id')
    .single();
  if (orgError) throw new LoginUnavailable(`could not create the workspace: ${orgError.message}`);

  const { data: created, error: userError } = await sb.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    // Stamped here because RLS reads it. A token without org_ids sees nothing.
    app_metadata: { org_ids: [org.id] },
  });
  answered(userError);
  if (userError || !created.user) {
    return { ok: false, error: userError?.message ?? 'Could not create that account.' };
  }

  const { error: memberError } = await sb
    .from('memberships')
    .insert({ org_id: org.id, user_id: created.user.id, role: 'owner' });
  if (memberError) {
    // Taken back, so the same email can try again. Left there, it could log in
    // to an account with nothing in it, and signing up again said it was taken.
    await sb.auth.admin.deleteUser(created.user.id);
    throw new LoginUnavailable(`could not record the membership: ${memberError.message}`);
  }

  try {
    await withOrg(org.id, (db) =>
      acceptTerms(db, { userId: created.user.id, ip: terms.ip, userAgent: terms.userAgent }),
    );
  } catch (err) {
    // The account exists and works. With no record of the agreement the CRM
    // asks for it again, and nothing is registered for texting until it has it.
    console.error('could not record the terms agreement:', err instanceof Error ? err.message : err);
  }

  return signIn(email, password);
}

export async function signIn(email: string, password: string): Promise<AuthResult> {
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };

  const { data, error } = await pub().auth.signInWithPassword({ email, password });
  answered(error);
  if (error || !data.session) {
    // Deliberately not "no such user" vs "wrong password" — that difference
    // tells an attacker which emails are registered.
    return { ok: false, error: 'That email and password do not match.' };
  }

  const identity = await identityForSession(data.session.access_token, data.user ?? data.session.user);
  if (!identity) return { ok: false, error: 'Signed in, but that account has no workspace yet.' };

  return {
    ok: true,
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token,
    identity,
  };
}

/**
 * A fresh access token for a signed-in browser.
 *
 * Access tokens live an hour. Without this an owner who opened their CRM in
 * the morning is told "Sign in to continue" on the first click after lunch.
 */
export async function refresh(refreshToken: string): Promise<AuthResult> {
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };
  if (!refreshToken) return { ok: false, error: 'Sign in to continue.' };

  const { data, error } = await pub().auth.refreshSession({ refresh_token: refreshToken });
  answered(error);
  if (error || !data.session) return { ok: false, error: 'Sign in to continue.' };

  const identity = await identityForSession(data.session.access_token, data.user ?? data.session.user);
  if (!identity) return { ok: false, error: 'Signed in, but that account has no workspace yet.' };
  return {
    ok: true,
    accessToken: data.session.access_token,
    refreshToken: data.session.refresh_token,
    identity,
  };
}

/**
 * Who a token belongs to, and what they may do.
 *
 * The role is read from the database rather than from the token: a token
 * lives for an hour, and a role change should not wait that long to take
 * effect. The org, by contrast, comes from the token, because that is what
 * RLS will enforce regardless of what this function believes.
 */
/**
 * Who a token belongs to, remembered for a minute. Every CRM request asks,
 * and each answer is a call to Supabase plus a membership read; an agent
 * clicking through the CRM sends the same token again and again.
 */
const known = new Map<string, { identity: Identity | null; until: number }>();
const KNOWN_MS = 60_000;

export async function identify(accessToken: string): Promise<Identity | null> {
  if (!authReady().ok || !accessToken) return null;
  const hit = known.get(accessToken);
  if (hit && hit.until > Date.now()) return hit.identity;
  const identity = await lookUp(accessToken);
  // A refusal is not remembered: the next try may be a freshly renewed token.
  if (identity) {
    known.set(accessToken, { identity, until: Date.now() + KNOWN_MS });
    if (known.size > 500) known.delete(known.keys().next().value!);
  }
  return identity;
}

async function lookUp(accessToken: string): Promise<Identity | null> {
  const { data, error } = await admin().auth.getUser(accessToken);
  answered(error);
  if (error || !data.user) return null;
  return identityOf(data.user);
}

type AuthUser = { id: string; email?: string | null; app_metadata?: Record<string, unknown> };

/** The identity for a user Supabase has already vouched for: one membership read. */
async function identityOf(user: AuthUser): Promise<Identity | null> {
  const orgIds = (user.app_metadata?.org_ids ?? []) as string[];
  const orgId = orgIds[0];
  if (!orgId) return null;

  const membership = await withOrg(orgId, (db) =>
    db.selectOne<{ role: string }>('memberships', { user_id: user.id }),
  );
  const role: Role = isRole(membership?.role) ? membership.role : 'viewer';

  return {
    userId: user.id,
    email: user.email ?? '',
    orgId,
    role,
    capabilities: capabilitiesOf(role),
    ...(user.app_metadata?.platform_admin === true ? { platformAdmin: true } : {}),
  };
}

/**
 * The identity for a session Supabase just issued.
 *
 * A password grant or a refresh already returns the user, so asking Supabase
 * "whose token is this?" straight after was a second round trip on every
 * login for an answer we were holding. The token is remembered too, so the
 * request that follows the login does not ask either.
 */
async function identityForSession(accessToken: string, user: AuthUser): Promise<Identity | null> {
  const identity = await identityOf(user);
  if (identity) known.set(accessToken, { identity, until: Date.now() + KNOWN_MS });
  return identity;
}

/** The bearer token on a request, if there is one. */
export function bearer(headers: Record<string, unknown>): string {
  const raw = headers['authorization'];
  return typeof raw === 'string' && raw.toLowerCase().startsWith('bearer ')
    ? raw.slice(7).trim()
    : '';
}

/**
 * Guards a route.
 *
 * Returns the identity, or the reason it refused. Separating "not signed in"
 * from "not allowed" matters: the first is fixed by logging in, the second
 * never is, and telling someone to try logging in again when their role is
 * the problem sends them in a circle.
 */
export async function requires(
  headers: Record<string, unknown>,
  capability: Capability,
): Promise<{ ok: true; identity: Identity } | { ok: false; status: 401 | 403; error: string }> {
  const identity = await identify(bearer(headers));
  if (!identity) return { ok: false, status: 401, error: 'Sign in to continue.' };

  if (!identity.capabilities.includes(capability)) {
    return {
      ok: false,
      status: 403,
      error: `Your role (${identity.role}) cannot do that. An owner or admin can.`,
    };
  }
  return { ok: true, identity };
}

/**
 * A forgotten password: a one-time link by email, then a new password.
 *
 * Supabase makes the token (generateLink, which sends nothing itself); the
 * email goes out through Resend from the platform's own domain, so it does
 * not arrive from a Supabase address under Supabase's hourly limit. The link
 * opens /reset on this site, and the token in it can be used once, within
 * the hour Supabase allows.
 *
 * The answer is the same whether or not the address has an account, so the
 * form cannot be used to learn who is registered.
 */
export const RESET_SENT =
  'If that email has an account, a link to set a new password is on its way. It works once, for an hour.';

/** One email per address per minute, per server instance. */
const lastReset = new Map<string, number>();
const RESET_GAP_MS = 60_000;

export interface ResetDeps {
  /** Sends the email. Swapped out in tests. */
  send?(to: string, link: string): Promise<void>;
  now?(): number;
}

export function resetEmailReady(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.RESEND_API_KEY && env.EMAIL_DOMAIN && env.PUBLIC_BASE_URL);
}

async function sendResetEmail(to: string, link: string): Promise<void> {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: {
      authorization: `Bearer ${requireEnv('RESEND_API_KEY')}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from: `Sage <no-reply@${requireEnv('EMAIL_DOMAIN')}>`,
      to: [to],
      subject: 'Set a new password for Sage',
      text: [
        'Someone asked to set a new password for this email on Sage.',
        '',
        'To choose a new password, open this link:',
        link,
        '',
        'It works once, for one hour.',
        '',
        'If you did not ask for this, ignore this email. Your password stays as it is.',
      ].join('\n'),
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Resend refused the reset email (${res.status}): ${detail.slice(0, 200)}`);
  }
}

export async function requestPasswordReset(email: string, deps: ResetDeps = {}): Promise<AuthResult> {
  const address = email.trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return { ok: false, error: 'That email does not look right.' };
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };
  if (!deps.send && !resetEmailReady()) {
    return { ok: false, error: 'Password reset by email is not set up yet. Contact support.' };
  }

  const now = (deps.now ?? Date.now)();
  const last = lastReset.get(address);
  if (last && now - last < RESET_GAP_MS) return { ok: true };
  lastReset.set(address, now);
  if (lastReset.size > 1000) lastReset.delete(lastReset.keys().next().value!);

  const { data, error } = await admin().auth.admin.generateLink({ type: 'recovery', email: address });
  // Nothing was sent, so they may ask again straight away. This is the same
  // for every address, so it does not say which ones have an account.
  try {
    answered(error);
  } catch (err) {
    lastReset.delete(address);
    throw err;
  }
  const token = data?.properties?.hashed_token;
  // No such user, most often. Said nowhere, for the reason above.
  if (error || !token) return { ok: true };

  const base = (process.env.PUBLIC_BASE_URL ?? '').trim().replace(/\/+$/, '');
  const link = `${base}/reset?token=${encodeURIComponent(token)}`;
  try {
    await (deps.send ?? sendResetEmail)(address, link);
  } catch (err) {
    lastReset.delete(address);
    console.error('could not send the reset email:', err instanceof Error ? err.message : err);
    return { ok: false, error: 'The email could not be sent just now. Try again in a minute.' };
  }
  return { ok: true };
}

/** Sets the new password with the token from the email, and signs them in. */
export async function resetPassword(token: string, password: string): Promise<AuthResult> {
  if (!token) return { ok: false, error: 'This link is not complete. Ask for a new one.' };
  if (password.length < 8) return { ok: false, error: 'Use at least 8 characters.' };
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };

  const { data, error } = await pub().auth.verifyOtp({ token_hash: token, type: 'recovery' });
  answered(error);
  const user = data?.user;
  if (error || !user?.email) {
    return { ok: false, error: 'This link has expired or was already used. Ask for a new one.' };
  }

  const { error: updateError } = await admin().auth.admin.updateUserById(user.id, { password });
  if (updateError) return { ok: false, error: `Could not set the new password: ${updateError.message}` };

  return signIn(user.email, password);
}
