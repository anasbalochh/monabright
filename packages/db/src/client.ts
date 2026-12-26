import { createClient, type SupabaseClient } from '@supabase/supabase-js';

/**
 * Database access.
 *
 * Two rules, both enforced here rather than by convention:
 *
 *   1. Request paths use the caller's own token. RLS is always on. There is
 *      no "trust the where clause" path in application code.
 *
 *   2. Worker path — withOrg(). This needs the service role, and the service
 *      role has BYPASSRLS: the policies do NOT run. Org scoping here is done
 *      entirely in this file, so it has to be total. OrgDb therefore exposes
 *      no way to build an unscoped query — every read, write and rpc goes
 *      through a method that applies org_id for you, and the service client
 *      is never exported.
 *
 * There is deliberately no session-level guard on the worker path, and the
 * reason is worth keeping: PostgREST runs each request in its own
 * transaction, so a set_config(..., is_local => true) is already gone by the
 * next call — and the service role would bypass the policy it fed anyway.
 * Real defence in depth means the worker holding an org-scoped JWT instead of
 * the service key. That is a deliberate change, not a comment.
 */

// Read on use, not on import. See the same note in packages/agents/src/run.ts:
// importing a module must never require a secret to be present.
function url(): string {
  return requireEnv('SUPABASE_URL');
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing required env var: ${name}`);
  return v;
}

/** Request-path client. Carries the user's JWT, so RLS applies. */
export function userClient(accessToken: string): SupabaseClient {
  return createClient(url(), requireEnv('SUPABASE_ANON_KEY'), {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/**
 * The service-role client.
 *
 * Exported to this PACKAGE and no further: index.ts names what leaves, and
 * this is not on that list. The session store next door needs it — a session
 * is addressed by an id that arrives before we know which org it belongs to,
 * so it cannot go through OrgDb — and moving that code in here to keep the
 * client a local would make one long file out of two clear ones.
 *
 * Nothing outside packages/db can reach it, which is the property that
 * matters: OrgDb stays the only database surface worker code is given.
 */
let service: SupabaseClient | null = null;
export function serviceClient(): SupabaseClient {
  if (!service) {
    service = createClient(url(), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  }
  return service;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-9a-f][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Run worker work scoped to exactly one org.
 *
 * Everything inside gets a handle that stamps org_id on writes and filters it
 * on reads. There is no way to ask this handle for another org's rows.
 */
export async function withOrg<T>(orgId: string, fn: (db: OrgDb) => Promise<T>): Promise<T> {
  if (!UUID.test(orgId)) throw new Error('withOrg: orgId must be a uuid');
  return fn(new OrgDb(serviceClient(), orgId));
}

/**
 * Which orgs exist. Identifiers only.
 *
 * The one unscoped read in this file, and it is deliberately the narrowest
 * possible: a worker cannot scope itself to an org until it knows which orgs
 * there are, and a scheduler that fires once for the whole deployment has no
 * other way to find out. Vercel's cron cannot pass an argument, so without
 * this every client would need their own scheduled job.
 *
 * It returns ids and nothing else — no names, no rows, no way to reach tenant
 * data. Everything that follows still goes through withOrg, one org at a time.
 * Exporting the service client instead would hand any caller the whole
 * database, which is the thing this module exists to prevent.
 */
export async function allOrgIds(): Promise<string[]> {
  // A page at a time: the API answers with a thousand rows at most, and the
  // thousand-and-first agent would never have had a follow-up sent.
  const page = 1000;
  const ids: string[] = [];
  for (let from = 0; ; from += page) {
    const { data, error } = await serviceClient()
      .from('orgs')
      .select('id')
      .order('id', { ascending: true })
      .range(from, from + page - 1);
    if (error) throw new Error(`listing orgs: ${error.message}`);
    ids.push(...(data ?? []).map((row) => String((row as { id: string }).id)));
    if ((data ?? []).length < page) return ids;
  }
}

/**
 * Which org a Twilio Messaging Service belongs to. An id, or null.
 *
 * A text from a lead arrives at one webhook for the whole deployment, carrying
 * the Messaging Service it came in on and nothing about whose it is. Like
 * allOrgIds, this is a narrow unscoped read: one indexed column in, one id
 * out, and everything after it goes through withOrg for that org alone.
 */
export async function orgForMessagingService(sid: string): Promise<string | null> {
  if (!/^MG[0-9a-f]{32}$/.test(sid)) return null;
  const { data, error } = await serviceClient()
    .from('a2p_registrations')
    .select('org_id')
    .eq('messaging_service_sid', sid)
    .neq('status', 'rejected')
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`messaging service lookup: ${error.message}`);
  return (data as { org_id?: string } | null)?.org_id ?? null;
}

/**
 * Which org a Twilio sub-account belongs to. An id, or null.
 *
 * Each agent's registration lives in their own sub-account, and a webhook from
 * it is signed with that sub-account's token. Before that token is read from
 * Twilio, the account has to be one we made: this is that check. Same narrow
 * shape as orgForMessagingService.
 */
export async function orgForTwilioAccount(sid: string): Promise<string | null> {
  if (!/^AC[0-9a-f]{32}$/.test(sid)) return null;
  const { data, error } = await serviceClient()
    .from('a2p_registrations')
    .select('org_id')
    .eq('subaccount_sid', sid)
    .neq('status', 'rejected')
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`twilio account lookup: ${error.message}`);
  return (data as { org_id?: string } | null)?.org_id ?? null;
}

/** One agent's texting, as the admin screen lists it. */
export interface RegisteredAgent {
  orgId: string;
  name: string;
  contactName: string | null;
  /** The registration's status, the newest one when there have been several. */
  status: string;
  /** Why the last step towards the carriers failed on our side, until one goes through. */
  stuck: string | null;
  /** Present while Monabright AI has paused them. */
  suspended: { reason: string; since: string } | null;
}

/**
 * Every agent who has a texting registration, for the platform admin.
 *
 * Unscoped on purpose, like allOrgIds, and as narrow: who they are and where
 * their texting stands. No contacts, no messages, no details of the business.
 * The route that calls it lets nobody but a platform admin through.
 */
export async function registeredAgents(): Promise<RegisteredAgent[]> {
  const sb = serviceClient();
  const [registrations, suspensions] = await Promise.all([
    sb
      .from('a2p_registrations')
      .select('org_id, status, blocked_on, created_at, orgs(name, legal_name, contact_name)')
      .order('created_at', { ascending: false })
      .limit(5000),
    sb.from('texting_suspensions').select('org_id, reason, suspended_at').eq('active', true),
  ]);
  if (registrations.error) throw new Error(`listing registrations: ${registrations.error.message}`);
  if (suspensions.error) throw new Error(`listing suspensions: ${suspensions.error.message}`);

  const paused = new Map(
    (suspensions.data as { org_id: string; reason: string; suspended_at: string }[]).map((s) => [
      s.org_id,
      { reason: s.reason, since: s.suspended_at },
    ]),
  );
  const agents = new Map<string, RegisteredAgent>();
  for (const row of registrations.data as unknown as {
    org_id: string;
    status: string;
    blocked_on: string | null;
    orgs: { name: string | null; legal_name: string | null; contact_name: string | null } | null;
  }[]) {
    // Newest first, so the first row seen for an org is the one that counts.
    if (agents.has(row.org_id)) continue;
    agents.set(row.org_id, {
      orgId: row.org_id,
      name: row.orgs?.legal_name || row.orgs?.name || 'Unnamed business',
      contactName: row.orgs?.contact_name ?? null,
      status: row.status,
      // On a blocked one the column says what the agent still has to give.
      stuck: row.status === 'blocked' || row.status === 'rejected' ? null : row.blocked_on,
      suspended: paused.get(row.org_id) ?? null,
    });
  }
  return [...agents.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Whose registration is waiting for Monabright AI, longest first. Ids only:
 * what is in it is read through withOrg like anything else.
 */
export async function orgsWaitingForApproval(): Promise<string[]> {
  const { data, error } = await serviceClient()
    .from('a2p_registrations')
    .select('org_id')
    .eq('status', 'draft')
    .not('ready_at', 'is', null)
    .order('ready_at', { ascending: true })
    .limit(200);
  if (error) throw new Error(`listing registrations to approve: ${error.message}`);
  return (data as { org_id: string }[]).map((r) => r.org_id);
}

/**
 * How the most recent model call went, anywhere in the deployment.
 *
 * Status, error text and time — nothing else, and nothing that belongs to a
 * tenant. It exists because the free way to ask whether the model is up
 * (listing models) is not subject to the workspace's spending limit, so it
 * said "reachable" while every real call was being refused. The last real
 * call is the honest answer, and every one of them is already recorded here.
 */
export async function lastModelRun(): Promise<{ status: string; error: string | null; at: string } | null> {
  const { data, error } = await serviceClient()
    .from('agent_runs')
    .select('status, error, created_at')
    .neq('status', 'running')
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`reading the last model run: ${error.message}`);
  if (!data) return null;
  const row = data as { status: string; error: string | null; created_at: string };
  return { status: row.status, error: row.error, at: row.created_at };
}

/** Org-scoped handle. The only database surface worker code is given. */
export class OrgDb {
  constructor(private readonly sb: SupabaseClient, readonly orgId: string) {}

  /**
   * How this table is scoped to the tenant.
   *
   * `orgs` IS the tenant row: it is keyed by id and has no org_id column.
   * Every other table carries org_id. Stamping org_id onto orgs fails with
   * "column org_id does not exist" — and it fails nowhere that demo mode
   * exercises, because the in-memory double does have the column. That makes
   * this exactly the kind of mistake that reaches production intact, so the
   * special case lives here once instead of at each call site.
   */
  private scope(table: string): Record<string, unknown> {
    return table === 'orgs' ? { id: this.orgId } : { org_id: this.orgId };
  }

  async insert<T extends Record<string, unknown>>(table: string, row: T): Promise<{ id: string }> {
    const { data, error } = await this.sb
      .from(table)
      .insert({ ...row, ...this.scope(table) })
      .select('id')
      .single();
    if (error) throw new Error(`insert ${table}: ${error.message}`);
    return data as { id: string };
  }

  async insertMany<T extends Record<string, unknown>>(table: string, rows: T[]): Promise<{ id: string }[]> {
    if (rows.length === 0) return [];
    const { data, error } = await this.sb
      .from(table)
      // The spread widens the row type past what the client overload accepts;
      // the shape is checked by the caller and by the database.
      .insert(rows.map((r) => ({ ...r, ...this.scope(table) })) as Record<string, unknown>[])
      .select('id');
    if (error) throw new Error(`insert ${table}: ${error.message}`);
    return (data ?? []) as { id: string }[];
  }

  async selectOne<T>(table: string, match: Record<string, unknown>): Promise<T | null> {
    const { data, error } = await this.sb
      .from(table)
      .select('*')
      .match({ ...match, ...this.scope(table) })
      .maybeSingle();
    if (error) throw new Error(`select ${table}: ${error.message}`);
    return (data as T) ?? null;
  }

  async selectMany<T>(table: string, match: Record<string, unknown>, limit = 500): Promise<T[]> {
    const { data, error } = await this.sb
      .from(table)
      .select('*')
      .match({ ...match, ...this.scope(table) })
      .limit(limit);
    if (error) throw new Error(`select ${table}: ${error.message}`);
    return (data ?? []) as T[];
  }

  /**
   * Every matching row, read a page at a time.
   *
   * selectMany stops at its limit without saying so, which is right for a
   * table with a handful of rows and wrong for contacts: a holiday message to
   * a book of 800 people reached 500 of them. Oldest first, so the order does
   * not change between pages.
   */
  async selectAll<T>(table: string, match: Record<string, unknown>): Promise<T[]> {
    const page = 500;
    const rows: T[] = [];
    for (let from = 0; ; from += page) {
      const { data, error } = await this.sb
        .from(table)
        .select('*')
        .match({ ...match, ...this.scope(table) })
        .order('created_at', { ascending: true })
        .order('id', { ascending: true })
        .range(from, from + page - 1);
      if (error) throw new Error(`select ${table}: ${error.message}`);
      rows.push(...((data ?? []) as T[]));
      if ((data ?? []).length < page) return rows;
    }
  }

  async update(table: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const { error } = await this.sb
      .from(table)
      .update(patch)
      .match({ id, ...this.scope(table) });
    if (error) throw new Error(`update ${table}: ${error.message}`);
  }

  /**
   * Changes a row only while it is still as the caller read it, and says
   * whether it did. For two things that may reach for the same row at once: the
   * one that finds it changed does nothing.
   */
  async updateIf(
    table: string,
    id: string,
    still: Record<string, unknown>,
    patch: Record<string, unknown>,
  ): Promise<boolean> {
    const { data, error } = await this.sb
      .from(table)
      .update(patch)
      .match({ ...still, id, ...this.scope(table) })
      .select('id');
    if (error) throw new Error(`update ${table}: ${error.message}`);
    return (data ?? []).length > 0;
  }

  async deleteById(table: string, id: string): Promise<void> {
    const { error } = await this.sb.from(table).delete().match({ id, ...this.scope(table) });
    if (error) throw new Error(`delete ${table}: ${error.message}`);
  }

  /**
   * Org-scoped query builder, for the reads the helpers above cannot express:
   * ordering, ilike, ranges, exact counts.
   *
   * This replaces a raw() escape hatch, and the difference is not stylistic.
   * A raw client hands back an unscoped builder and relies on every caller
   * remembering to filter org_id — precisely the omission that survives code
   * review. Here org_id is applied before the caller receives the builder, so
   * the cross-tenant query is not expressible.
   */
  scoped(
    table: string,
    columns = '*',
    opts?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean },
  ) {
    return this.sb.from(table).select(columns, opts).match(this.scope(table));
  }

  /**
   * Call a Postgres function for this org.
   *
   * p_org is supplied here rather than by the caller, so an aggregate cannot
   * be asked to span tenants.
   */
  async rpcForOrg<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.sb.rpc(fn, { ...args, p_org: this.orgId });
    if (error) throw new Error(`rpc ${fn}: ${error.message}`);
    return data as T;
  }

  /**
   * Call a Postgres function that deliberately spans every tenant.
   *
   * The only sanctioned use is a single aggregate number that is about the
   * deployment rather than about anybody's data — the spend cap. It is named
   * for what it does so that a cross-tenant call cannot be made by accident,
   * and the functions it can reach are limited by what service_role may
   * execute, not by this method.
   */
  async rpcAcrossOrgs<T>(fn: string, args: Record<string, unknown> = {}): Promise<T> {
    const { data, error } = await this.sb.rpc(fn, args);
    if (error) throw new Error(`rpc ${fn}: ${error.message}`);
    return data as T;
  }
}
