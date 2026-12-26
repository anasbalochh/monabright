import type { OrgDb } from '../../packages/db/src/client.js';
import type { MessageProvider, OutboundMessage } from '../../packages/shared/src/index.js';

/**
 * A database for the send path, with the rules the real one enforces: the
 * unique indexes, and the check that a text has at least one segment. A fake
 * without them is how a STOP that could never be saved passed every test.
 */

export type Row = Record<string, unknown>;

export const ORG_ID = '11111111-1111-4111-8111-111111111111';
export const DAYTIME = new Date('2026-12-15T19:00:00Z'); // a Tuesday, 1pm in Chicago

export function database(seed: Record<string, Row[]>, clock: () => Date) {
  const tables: Record<string, Row[]> = {
    orgs: [{ id: ORG_ID, legal_name: 'Acme Life LLC', brand_tier: 'low_volume_standard', campaign_status: 'approved' }],
    contacts: [{ id: 'c1', first_name: 'Sarah', phone: '+12145550101', email: 'sarah@example.com', timezone: 'America/Chicago' }],
    consents: [
      { id: 'k1', contact_id: 'c1', channel: 'sms', kind: 'marketing', granted: true, created_at: '2026-01-01T00:00:00Z' },
      { id: 'k2', contact_id: 'c1', channel: 'sms', kind: 'transactional', granted: true, created_at: '2026-01-01T00:00:00Z' },
      { id: 'k3', contact_id: 'c1', channel: 'email', kind: 'marketing', granted: true, created_at: '2026-01-01T00:00:00Z' },
    ],
    messages: [],
    enrollments: [],
    sequence_steps: [],
    trigger_fires: [],
    ...seed,
  };
  const rowsOf = (t: string) => (tables[t] ??= []);
  const fits = (row: Row, match: Row) => Object.entries(match).every(([k, v]) => row[k] === v);
  let n = 0;

  const unique: Record<string, string[][]> = {
    messages: [['idempotency_key']],
    enrollments: [['sequence_id', 'contact_id']],
    trigger_fires: [['trigger_id', 'contact_id', 'occurrence']],
  };

  const query = (table: string, head: boolean) => {
    let rows = [...rowsOf(table)];
    const q: Record<string, unknown> = {};
    const keep = (f: (r: Row) => boolean) => {
      rows = rows.filter(f);
      return q;
    };
    Object.assign(q, {
      match: (m: Row) => keep((r) => fits(r, m)),
      eq: (k: string, v: unknown) => keep((r) => r[k] === v),
      in: (k: string, v: unknown[]) => keep((r) => v.includes(r[k])),
      is: (k: string, v: unknown) => keep((r) => (r[k] ?? null) === v),
      not: (k: string) => keep((r) => r[k] != null),
      gte: (k: string, v: string) => keep((r) => String(r[k]) >= v),
      lte: (k: string, v: string) => keep((r) => String(r[k]) <= v),
      ilike: (k: string, p: string) => keep((r) => String(r[k] ?? '').toLowerCase().startsWith(p.replace('%', '').toLowerCase())),
      order: (k: string, o: { ascending: boolean }) => {
        rows.sort((a, b) => String(a[k]).localeCompare(String(b[k])) * (o.ascending ? 1 : -1));
        return q;
      },
      limit: (k: number) => {
        rows = rows.slice(0, k);
        return q;
      },
      maybeSingle: async () => ({ data: rows[0] ?? null, error: null }),
      then: (resolve: (v: unknown) => unknown) =>
        Promise.resolve(head ? { count: rows.length, error: null } : { data: rows, error: null }).then(resolve),
    });
    return q;
  };

  const db = {
    orgId: ORG_ID,
    async selectOne(table: string, match: Row) {
      return rowsOf(table).find((r) => fits(r, match)) ?? null;
    },
    /** Stops at its limit, as the real one does. */
    async selectMany(table: string, match: Row, limit = 500) {
      return rowsOf(table).filter((r) => fits(r, match)).slice(0, limit);
    },
    async selectAll(table: string, match: Row) {
      return rowsOf(table).filter((r) => fits(r, match));
    },
    async insert(table: string, row: Row) {
      if (table === 'messages' && row.channel === 'sms' && !(Number(row.segments ?? 1) >= 1)) {
        throw new Error('insert messages: violates check constraint "messages_segments_check"');
      }
      for (const columns of unique[table] ?? []) {
        if (columns.some((c) => row[c] == null)) continue;
        if (rowsOf(table).some((r) => columns.every((c) => r[c] === row[c]))) {
          throw new Error(`insert ${table}: duplicate key value violates unique constraint`);
        }
      }
      const saved = { id: `${table}-${++n}`, created_at: clock().toISOString(), ...row };
      rowsOf(table).push(saved);
      return saved;
    },
    async insertMany(table: string, rows: Row[]) {
      const saved = [];
      for (const row of rows) saved.push(await db.insert(table, row));
      return saved;
    },
    async update(table: string, id: string, patch: Row) {
      const row = rowsOf(table).find((r) => r.id === id);
      if (row) Object.assign(row, patch);
    },
    async updateIf(table: string, id: string, still: Row, patch: Row) {
      const row = rowsOf(table).find((r) => r.id === id && fits(r, still));
      if (row) Object.assign(row, patch);
      return Boolean(row);
    },
    async deleteById(table: string, id: string) {
      tables[table] = rowsOf(table).filter((r) => r.id !== id);
    },
    scoped: (table: string, _columns?: string, opts?: { head?: boolean }) => query(table, opts?.head === true),
    async rpcForOrg() {
      return 0;
    },
  } as unknown as OrgDb;

  return { db, rows: rowsOf };
}

/** A carrier that answers each text with the next thing in the list, then delivers. */
export function carrier(...answers: (Error | null)[]): MessageProvider & { asked: OutboundMessage[] } {
  const asked: OutboundMessage[] = [];
  const answer = async (msg: OutboundMessage) => {
    asked.push(msg);
    const next = answers.shift();
    if (next) throw next;
    return { providerId: `SM${asked.length}`, simulated: false };
  };
  return { asked, name: 'fake', send: answer, sendEmail: answer, campaignStatus: async () => 'approved' as const };
}
