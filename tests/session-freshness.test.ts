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
    readSession: async (id: string) => structuredClone(table.get(id) ?? null),
    writeSession: async (row: { id: string; orgId: string; mode: 'live'; data: Record<string, unknown>; expiresAt: Date }) => {
      // A copy, as a database keeps: what is said later is not in it until saved.
      table.set(row.id, { ...row, data: structuredClone(row.data) });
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

describe('a request that changed nothing does not write the conversation back', () => {
  it('reading it again is not a write; changing it is', async () => {
    process.env.SUPABASE_URL = 'http://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
    const { createSession, getSession, persist } = await import('../packages/web/server/sessions.js');
    const s = createSession('live', 'text');
    await persist(s.id);
    const first = table.get(s.id)!;

    await getSession(s.id);
    await persist(s.id);
    expect(table.get(s.id)).toBe(first);

    (await getSession(s.id))!.history.push({ role: 'user', content: 'Hello', at: 1 });
    await persist(s.id);
    expect(table.get(s.id)).not.toBe(first);
    expect(table.get(s.id)!.data.history).toHaveLength(1);
  });

  it('a turn sent through the server is saved, so the next one carries on from it', async () => {
    process.env.SUPABASE_URL = 'http://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
    const { createSession, persist } = await import('../packages/web/server/sessions.js');
    const { handle } = await import('../packages/web/server/routes.js');
    const s = createSession('demo', 'text');
    await persist(s.id);
    await handle('POST', `/api/sessions/${s.id}/turn`, { message: 'My name is Anas.' });
    expect(JSON.stringify(table.get(s.id)!.data.history)).toContain('My name is Anas.');
  });

  it('asking for speech never writes it, so it cannot undo a turn sent meanwhile', async () => {
    process.env.SUPABASE_URL = 'http://db.test';
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test';
    const { createSession, persist } = await import('../packages/web/server/sessions.js');
    const { handle } = await import('../packages/web/server/routes.js');
    const s = createSession('live', 'text');
    await persist(s.id);
    const before = table.get(s.id)!;
    await handle('POST', `/api/sessions/${s.id}/speak`, { text: 'Hi.' });
    expect(table.get(s.id)).toBe(before);
  });
});
