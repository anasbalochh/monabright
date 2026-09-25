import { createClient } from '@supabase/supabase-js';
import { withOrg } from '@monabright/db';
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

export interface Identity {
  userId: string;
  email: string;
  orgId: string;
  role: Role;
  capabilities: Capability[];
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
): Promise<AuthResult> {
  // Input first, configuration second. Someone who sent a bad password should
  // be told that, not told the server is misconfigured — and it means the
  // validation is testable without a live project.
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return { ok: false, error: 'That email does not look right.' };
  if (password.length < 8) return { ok: false, error: 'Use at least 8 characters.' };
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };

  const sb = admin();

  const { data: org, error: orgError } = await sb
    .from('orgs')
    .insert({ name: businessName.trim() || 'My practice' })
    .select('id')
    .single();
  if (orgError) return { ok: false, error: `Could not create the workspace: ${orgError.message}` };

  const { data: created, error: userError } = await sb.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    // Stamped here because RLS reads it. A token without org_ids sees nothing.
    app_metadata: { org_ids: [org.id] },
  });
  if (userError || !created.user) {
    return { ok: false, error: userError?.message ?? 'Could not create that account.' };
  }

  const { error: memberError } = await sb
    .from('memberships')
    .insert({ org_id: org.id, user_id: created.user.id, role: 'owner' });
  if (memberError) return { ok: false, error: `Could not record membership: ${memberError.message}` };

  return signIn(email, password);
}

export async function signIn(email: string, password: string): Promise<AuthResult> {
  if (!authReady().ok) return { ok: false, error: 'Auth is not configured on this server.' };

  const { data, error } = await pub().auth.signInWithPassword({ email, password });
  if (error || !data.session) {
    // Deliberately not "no such user" vs "wrong password" — that difference
    // tells an attacker which emails are registered.
    return { ok: false, error: 'That email and password do not match.' };
  }

  const identity = await identify(data.session.access_token);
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
  if (error || !data.session) return { ok: false, error: 'Sign in to continue.' };

  const identity = await identify(data.session.access_token);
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
export async function identify(accessToken: string): Promise<Identity | null> {
  if (!authReady().ok || !accessToken) return null;

  const { data, error } = await admin().auth.getUser(accessToken);
  if (error || !data.user) return null;

  const orgIds = (data.user.app_metadata?.org_ids ?? []) as string[];
  const orgId = orgIds[0];
  if (!orgId) return null;

  const membership = await withOrg(orgId, (db) =>
    db.selectOne<{ role: string }>('memberships', { user_id: data.user.id }),
  );
  const role: Role = isRole(membership?.role) ? membership.role : 'viewer';

  return {
    userId: data.user.id,
    email: data.user.email ?? '',
    orgId,
    role,
    capabilities: capabilitiesOf(role),
  };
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
