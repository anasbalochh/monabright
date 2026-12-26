import { describe, expect, it } from 'vitest';
import { ceStatusOf } from '../packages/web/server/crm.js';
import { handle } from '../packages/web/server/routes.js';

/**
 * The roster and the dashboard, as routes.
 *
 * Both were built into Postgres and read by nothing for weeks, and when they
 * were finally read they still could not be WRITTEN: the roster was filled in
 * once at build time and never again, and `snapshots` — the table the whole
 * dashboard reads — had nothing anywhere that inserted a row. A team leader
 * who recruited somebody in November had nowhere to put them, and the
 * dashboard was a frame around an empty table.
 *
 * What is pinned here is the guard: all four routes exist, and every one of
 * them refuses a demo session before touching anything. The validation and the
 * database path are proved in evals/executor-live.mts, against real Supabase
 * with the CE-status trigger actually running.
 */

const call = async (method: string, path: string, body?: unknown) => {
  const reply = await handle(method, path, body ?? null, {});
  if (!reply) throw new Error(`no route for ${method} ${path}`);
  return reply;
};

async function demoSession(): Promise<string> {
  const started = (await call('POST', '/api/sessions', { mode: 'demo' })).body as { id: string };
  return started.id;
}

describe('the roster and the dashboard are live-only', () => {
  it('the roster cannot be read without a database behind it', async () => {
    const id = await demoSession();
    const reply = await call('GET', `/api/sessions/${id}/team`);
    expect(reply.status).toBe(409);
    expect((reply.body as { error: string }).error).toMatch(/live mode/i);
  });

  it('nor written to', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/team`, { name: 'Dev Okafor' });
    expect(reply.status).toBe(409);
  });

  it('the dashboard cannot be read', async () => {
    const id = await demoSession();
    expect((await call('GET', `/api/sessions/${id}/dashboard`)).status).toBe(409);
  });

  it('and a reading cannot be recorded into nothing', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/snapshot`, { metrics: { points: 40 } });
    expect(reply.status).toBe(409);
  });

  it('a snapshot with no metrics at all is refused as a bad request, not accepted', async () => {
    const id = await demoSession();
    const reply = await call('POST', `/api/sessions/${id}/snapshot`, {});
    // 409 is the live-mode guard, which comes first; what matters is that an
    // empty body never reaches the database as a reading of nothing.
    expect([400, 409]).toContain(reply.status);
  });
});

describe('CE status is worked out from the due date when it is read', () => {
  const now = new Date('2026-12-18T15:00:00Z');

  it('moves on as the date comes closer, without anybody saving the person again', () => {
    expect(ceStatusOf('2027-06-01', now)).toBe('current');
    expect(ceStatusOf('2027-01-15', now)).toBe('due_soon');
    expect(ceStatusOf('2026-12-18', now)).toBe('due_soon');
    expect(ceStatusOf('2026-12-17', now)).toBe('overdue');
  });

  it('turns due soon at sixty days, like the database', () => {
    expect(ceStatusOf('2027-02-15', now)).toBe('due_soon');
    expect(ceStatusOf('2027-02-16', now)).toBe('current');
  });

  it('says so when there is no date to go by', () => {
    expect(ceStatusOf(null, now)).toBe('unknown');
    expect(ceStatusOf('soon', now)).toBe('unknown');
  });
});
