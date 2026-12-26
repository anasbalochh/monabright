import { withOrg, type OrgDb } from '@monabright/db';

/**
 * What runs on its own: the numbers it makes, and the switch that stops it.
 */

export interface OverviewCounts {
  /** Follow-up messages that really went to a lead in the last seven days. */
  sent: number;
  /** Texts leads wrote back in the last seven days. Email answers go to the agent's inbox, unseen here. */
  replies: number;
  /** People with a follow-up running now. One that is paused is not running. */
  following: number;
  /** Meetings still to come. */
  meetings: number;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The overview's own numbers.
 *
 * Its tiles showed only what the agent typed in, so a new account opened on
 * dashes while the CRM was busy. These are counted from what happened, and
 * nobody has to enter them.
 */
export async function overviewFor(orgId: string): Promise<OverviewCounts> {
  return withOrg(orgId, (db) => overviewWith(db));
}

export async function overviewWith(db: OrgDb, now = new Date()): Promise<OverviewCounts> {
  const since = new Date(now.getTime() - WEEK_MS).toISOString();
  const count = async (table: string, match: Record<string, unknown>, column: string, from: string) => {
    const { count: n, error } = await db
      .scoped(table, 'id', { count: 'exact', head: true })
      .match(match)
      .gte(column, from);
    if (error) throw new Error(`counting ${table}: ${error.message}`);
    return n ?? 0;
  };
  const [sent, replies, active, sequences, meetings] = await Promise.all([
    count('messages', { direction: 'out', audience: 'contact', status: 'sent' }, 'created_at', since),
    count('messages', { direction: 'in', channel: 'sms' }, 'created_at', since),
    db.selectAll<{ contact_id: string; sequence_id: string }>('enrollments', { status: 'active' }),
    db.selectMany<{ id: string; paused_at?: string | null }>('sequences', {}),
    count('appointments', { status: 'scheduled' }, 'starts_at', now.toISOString()),
  ]);
  const paused = new Set(sequences.filter((s) => s.paused_at).map((s) => s.id));
  const following = new Set(active.filter((e) => !paused.has(e.sequence_id)).map((e) => e.contact_id));
  return { sent, replies, following: following.size, meetings };
}

/**
 * Pause one follow-up, or let it carry on.
 *
 * Nobody is taken out of it. The runner passes over a paused one, so each
 * person keeps their place and gets their next message once it is resumed.
 */
export async function pauseFollowUp(orgId: string, sequenceId: string, pause: boolean): Promise<{ ok: true } | { ok: false; error: string }> {
  return withOrg(orgId, async (db) => {
    const sequence = await db.selectOne<{ id: string }>('sequences', { id: sequenceId });
    if (!sequence) return { ok: false as const, error: 'That follow-up is not here any more.' };
    await db.update('sequences', sequence.id, { paused_at: pause ? new Date().toISOString() : null });
    return { ok: true as const };
  });
}
