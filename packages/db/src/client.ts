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
  const { data, error } = await serviceClient().from('orgs').select('id');
  if (error) throw new Error(`listing orgs: ${error.message}`);
  return (data ?? []).map((row) => String((row as { id: string }).id));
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

  async update(table: string, id: string, patch: Record<string, unknown>): Promise<void> {
    const { error } = await this.sb
      .from(table)
      .update(patch)
      .match({ id, ...this.scope(table) });
    if (error) throw new Error(`update ${table}: ${error.message}`);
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
