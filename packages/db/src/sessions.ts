import { serviceClient } from './client.js';

/**
 * Where a conversation lives between requests.
 *
 * The second unscoped surface in this package, after allOrgIds(), and it gets
 * the same treatment: narrow, named, and written down rather than achieved by
 * handing somebody the service client.
 *
 * Why it cannot go through OrgDb: a request arrives carrying a session id and
 * nothing else. The org id is *inside* the row we are trying to read, so
 * scoping the read by org would require already knowing the answer. The
 * session id is the capability here — a random uuid the browser holds, the
 * way a signed cookie is — and the row is addressed by it directly.
 *
 * What that means in practice is worth being clear about: anyone holding a
 * session id can read that conversation. That was equally true of the Map this
 * replaces, and it is the same property a session cookie has.
 */

export interface StoredSession {
  id: string;
  orgId: string;
  mode: 'live' | 'demo';
  data: Record<string, unknown>;
  expiresAt: Date;
}

/**
 * One conversation, if it is still one.
 *
 * Expiry is checked here rather than trusted to the sweep. A row past its time
 * must not answer, whether or not anything has got round to deleting it —
 * otherwise a session's lifetime quietly becomes "until somebody runs the
 * cleanup", which is not a lifetime anybody designed.
 */
export async function readSession(id: string, now: Date = new Date()): Promise<StoredSession | null> {
  const { data, error } = await serviceClient()
    .from('coach_sessions')
    .select('id, org_id, mode, data, expires_at')
    .eq('id', id)
    .maybeSingle();

  if (error) throw new Error(`reading session: ${error.message}`);
  if (!data) return null;

  const row = data as { id: string; org_id: string; mode: 'live' | 'demo'; data: Record<string, unknown>; expires_at: string };
  const expiresAt = new Date(row.expires_at);
  if (expiresAt <= now) return null;

  return { id: row.id, orgId: row.org_id, mode: row.mode, data: row.data, expiresAt };
}

/**
 * Writes the conversation as it now stands.
 *
 * An upsert, because every turn rewrites the same row and the caller should
 * not have to know whether this is the first one. The whole document goes
 * each time: it is read and written as one thing, and a partial update would
 * mean deciding which half of a conversation is the fresh half.
 */
export async function writeSession(session: StoredSession): Promise<void> {
  const { error } = await serviceClient()
    .from('coach_sessions')
    .upsert(
      {
        id: session.id,
        org_id: session.orgId,
        mode: session.mode,
        data: session.data,
        updated_at: new Date().toISOString(),
        expires_at: session.expiresAt.toISOString(),
      },
      { onConflict: 'id' },
    );

  if (error) throw new Error(`writing session: ${error.message}`);
}

/** Drops one conversation. Used when a session is deliberately ended. */
export async function deleteSession(id: string): Promise<void> {
  const { error } = await serviceClient().from('coach_sessions').delete().eq('id', id);
  if (error) throw new Error(`deleting session: ${error.message}`);
}

/**
 * Clears out what has expired.
 *
 * Not on the read path. Sweeping on every request would add a delete to every
 * page load to tidy rows that already refuse to answer — the expiry check in
 * readSession is what makes them harmless, and this is only about the table
 * not growing forever.
 */
export async function sweepSessions(now: Date = new Date()): Promise<number> {
  const { data, error } = await serviceClient()
    .from('coach_sessions')
    .delete()
    .lt('expires_at', now.toISOString())
    .select('id');

  if (error) throw new Error(`sweeping sessions: ${error.message}`);
  return (data ?? []).length;
}
