import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * A conversation is read from the database on every request.
 *
 * Seen in production: an owner's conversation shrank to four messages
 * mid-interview. Several serverless instances served it; one that had cached
 * it at turn two answered a later turn from that stale copy and wrote it back
 * over everything said since.
 *
 * Two instances are simulated here by one process and a database the test
 * writes to behind the cache's back — which is exactly what another instance
 * does.
 */

const table = new Map<string, { id: string; orgId: string; mode: 'live'; data: Record<string, unknown>; expiresAt: Date }>();

vi.mock('@monabright/db', async (importOriginal) => {
  const real = await importOriginal<typeof import('@monabright/db')>();
  return {
    ...real,
    readSession: async (id: string) => table.get(id) ?? null,
    writeSession: async (row: { id: string; orgId: string; mode: 'live'; data: Record<string, unknown>; expiresAt: Date }) => {
      table.set(row.id, row);
    },
  };
});

const ORIGINAL = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };
afterEach(() => {
  process.env.SUPABASE_URL = ORIGINAL.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = ORIGINAL.key;
  if (ORIGINAL.url === undefined) delete process.env.SUPABASE_URL;
  if (ORIGINAL.key === undefined) delete process.env.SUPABASE_SERVICE_ROLE_KEY;
});

describe('another instance has moved the conversation on', () => {
  it('this instance answers from the database, not from what it cached earlier', async () => {
    process.env.SUPABASE_URL = 'http://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
    const { createSession, getSession, persist } = await import('../packages/web/server/sessions.js');

    // This instance starts the conversation and caches it at two turns.
    const s = createSession('live', 'text');
    s.history.push({ role: 'assistant', content: 'What is your name?', at: 1 });
    s.history.push({ role: 'user', content: 'Anas', at: 2 });
    await persist(s.id);
    expect((await getSession(s.id))!.history).toHaveLength(2);

    // Another instance takes the next six turns and saves them.
    const row = table.get(s.id)!;
    const later = [...(row.data.history as unknown[])];
    for (let i = 0; i < 6; i++) later.push({ role: i % 2 ? 'user' : 'assistant', content: `turn ${i}`, at: 10 + i });
    table.set(s.id, { ...row, data: { ...row.data, history: later } });

    // Back on this instance: all eight, not the two it remembered.
    expect((await getSession(s.id))!.history).toHaveLength(8);
  });
});

describe('a session in use does not expire under the owner', () => {
  it('expiry runs from the last thing done, not from when it began — seen: "expired" mid-dashboard', async () => {
    process.env.SUPABASE_URL = 'http://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
    const { createSession, persist } = await import('../packages/web/server/sessions.js');
    const s = createSession('live', 'text');
    s.createdAt = Date.now() - 2 * 60 * 60 * 1000; // started two hours ago
    await persist(s.id);
    expect(table.get(s.id)!.expiresAt.getTime()).toBeGreaterThan(Date.now() + 50 * 60 * 1000);
  });
});
