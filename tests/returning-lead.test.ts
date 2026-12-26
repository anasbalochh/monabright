import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * One person is one contact, however they come back.
 *
 * STOP and unsubscribe are kept against the contact. Somebody typed in as
 * "9725550101" who then filled the form as "(972) 555-0101" became a second
 * contact, so they were followed up twice, and a STOP to one left the other
 * still being written to.
 *
 * And the unsubscribe page itself: it used to act as soon as the address was
 * opened, and mail scanners open every link in an email before the person
 * reading it does.
 */

type Row = Record<string, unknown>;

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const CONTACT_ID = '22222222-2222-4222-8222-222222222222';
const tables: Record<string, Row[]> = {};

vi.mock('../packages/db/src/index.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../packages/db/src/index.js')>();
  let n = 0;
  const rowsOf = (t: string) => (tables[t] ??= []);
  const fits = (row: Row, match: Row) => Object.entries(match).every(([k, v]) => row[k] === v);
  const query = (table: string) => {
    let rows = [...rowsOf(table)];
    const q: Record<string, unknown> = {};
    const keep = (f: (r: Row) => boolean) => {
      rows = rows.filter(f);
      return q;
    };
    // As Postgres reads a pattern: % and _ are wildcards unless escaped.
    const like = (p: string) =>
      new RegExp(
        `^${p.replace(/\\(.)|([%_])|([.*+?^${}()|[\]])/g, (_m, esc, wild, special) =>
          esc ? esc.replace(/[.*+?^${}()|[\]\\]/, '\\$&') : wild ? (wild === '%' ? '.*' : '.') : `\\${special}`,
        )}$`,
        'i',
      );
    Object.assign(q, {
      match: (m: Row) => keep((r) => fits(r, m)),
      eq: (k: string, v: unknown) => keep((r) => r[k] === v),
      in: (k: string, v: unknown[]) => keep((r) => v.includes(r[k])),
      not: (k: string) => keep((r) => r[k] != null),
      ilike: (k: string, p: string) => keep((r) => like(p).test(String(r[k] ?? ''))),
      order: () => q,
      limit: (k: number) => {
        rows = rows.slice(0, k);
        return q;
      },
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve),
    });
    return q;
  };
  const db = {
    orgId: '11111111-1111-4111-8111-111111111111',
    selectOne: async (t: string, m: Row) => rowsOf(t).find((r) => fits(r, m)) ?? null,
    selectMany: async (t: string, m: Row) => rowsOf(t).filter((r) => fits(r, m)),
    selectAll: async (t: string, m: Row) => rowsOf(t).filter((r) => fits(r, m)),
    insert: async (t: string, row: Row) => {
      const saved = { id: `${t}-${++n}`, created_at: new Date().toISOString(), ...row };
      rowsOf(t).push(saved);
      return saved;
    },
    insertMany: async (t: string, rows: Row[]) => {
      rowsOf(t).push(...rows);
      return rows;
    },
    update: async (t: string, id: string, patch: Row) => {
      Object.assign(rowsOf(t).find((r) => r.id === id) ?? {}, patch);
    },
    scoped: (t: string) => query(t),
  };
  return { ...real, withOrg: async (_org: string, fn: (d: unknown) => unknown) => fn(db) };
});

const { addLead } = await import('../packages/web/server/crm.js');
const { handle } = await import('../packages/web/server/routes.js');
const { unsubscribeToken } = await import('../packages/messaging/src/providers/resend.js');

beforeEach(() => {
  for (const t of Object.keys(tables)) delete tables[t];
  tables.pipelines = [{ id: 'p1', name: 'Clients' }];
  tables.stages = [{ id: 's1', pipeline_id: 'p1', name: 'New', position: 0 }];
});

const onFile = (extra: Row): Row => ({ id: CONTACT_ID, first_name: 'Sarah', last_name: null, phone: null, email: null, created_at: '2026-01-01', ...extra });

describe('a lead who is already on file', () => {
  it('is the same person however the number was typed', async () => {
    tables.contacts = [onFile({ phone: '9725550101' })];
    for (const phone of ['(972) 555-0101', '+1 972 555 0101', '972.555.0101']) {
      expect((await addLead(ORG_ID, { name: 'Sarah Lee', phone })).ok).toBe(true);
    }
    expect(tables.contacts).toHaveLength(1);
    // The number stays the way it was first typed: it is what the owner searches for.
    expect(tables.contacts[0]).toMatchObject({ phone: '9725550101' });
  });

  it('is the same person when all they leave is the same email', async () => {
    tables.contacts = [onFile({ email: 'Sarah_Lee@example.com' })];
    await addLead(ORG_ID, { name: 'sarah', email: 'sarah_lee@example.com' });
    expect(tables.contacts).toHaveLength(1);
  });

  it('is not somebody whose email only looks similar, or who shares an inbox', async () => {
    tables.contacts = [onFile({ email: 'sarahxlee@example.com' })];
    await addLead(ORG_ID, { name: 'Sarah', email: 'sarah_lee@example.com' });
    expect(tables.contacts).toHaveLength(2);
    await addLead(ORG_ID, { name: 'Omar', email: 'sarah_lee@example.com' });
    expect(tables.contacts).toHaveLength(3);
  });

  it('is not somebody with a different number on the same email', async () => {
    tables.contacts = [onFile({ phone: '+19725550101', email: 's@example.com' })];
    await addLead(ORG_ID, { name: 'Sarah', phone: '+19725550199', email: 's@example.com' });
    expect(tables.contacts).toHaveLength(2);
  });

  it('keeps what they told us this time that we did not have', async () => {
    tables.contacts = [onFile({ phone: '+19725550101' })];
    await addLead(ORG_ID, { name: 'Sarah Lee', phone: '972-555-0101', email: 'sarah@example.com' });
    expect(tables.contacts[0]).toMatchObject({ email: 'sarah@example.com', last_name: 'Lee', first_name: 'Sarah' });
  });

  it('and what we did have is not written over', async () => {
    tables.contacts = [onFile({ phone: '+19725550101', email: 'old@example.com', last_name: 'Khan' })];
    await addLead(ORG_ID, { name: 'Sarah Lee', phone: '972-555-0101', email: 'new@example.com' });
    expect(tables.contacts[0]).toMatchObject({ email: 'old@example.com', last_name: 'Khan' });
  });
});

describe('the unsubscribe page', () => {
  const open = async (method: string) => {
    process.env.INTERNAL_SECRET = 'test-secret';
    const reply = await handle(method, `/u/${unsubscribeToken(ORG_ID, CONTACT_ID, 'test-secret')}`, {});
    delete process.env.INTERNAL_SECRET;
    return reply!;
  };

  it('opening it asks, and changes nothing: scanners open every link', async () => {
    const reply = await open('GET');
    expect(reply.status).toBe(200);
    expect(reply.text).toMatch(/<form method="post"/);
    expect(tables.messages ?? []).toHaveLength(0);
  });

  it('pressing the button, or an inbox’s own unsubscribe, does it once', async () => {
    expect((await open('POST')).text).toMatch(/You are unsubscribed/);
    await open('POST');
    expect(tables.messages).toHaveLength(1);
    expect(tables.messages![0]).toMatchObject({ contact_id: CONTACT_ID, direction: 'in' });
    expect(String(tables.messages![0]!.body)).toMatch(/^STOP/);
  });
});
